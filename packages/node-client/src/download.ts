/// <reference lib="esnext.disposable" preserve="true" />
import { createHash } from "node:crypto";
import { mkdtemp, open, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { setTimeout as sleep } from "node:timers/promises";
import { endpoint, readBody, request, transientNetworkError } from "./transport.ts";
import {
  fail,
  TrackingError,
  type DownloadOptions,
  type Resource,
  type SignedResource,
} from "./types.ts";

/**
 * Temporary file handle for a downloaded artifact whose byte length and SHA-256
 * digest have been verified. Call `close()` (or use `await using`) after copying
 * the file into host storage.
 */
export class VerifiedDownload implements AsyncDisposable {
  /** Caller-supplied resource identifier. */
  readonly id: string;
  /** Absolute path to the verified temporary artifact file until `close()` is called. */
  readonly path: string;
  /** Exact verified byte length of the downloaded artifact. */
  readonly bytes: number;
  /** Verified lowercase 64-character hexadecimal SHA-256 digest. */
  readonly sha256: string;
  #directory: string;
  #closing?: Promise<void>;
  /** Wrap a verified temporary artifact file and its temporary parent directory. */
  constructor(resource: Resource, directory: string, path: string) {
    this.id = resource.id;
    this.bytes = resource.bytes;
    this.sha256 = resource.sha256;
    this.path = path;
    this.#directory = directory;
  }
  /** Copy the artifact into the host's cache before removing this temporary directory. */
  close(): Promise<void> {
    return (this.#closing ??= rm(this.#directory, { recursive: true, force: true }));
  }
  /** Remove the temporary download directory by delegating to `close()`. */
  [Symbol.asyncDispose](): Promise<void> {
    return this.close();
  }
}

const digestPattern = /^[a-f0-9]{64}$/;

function validateResourceFields(resource: Pick<SignedResource, "id" | "bytes" | "sha256">) {
  if (
    !resource ||
    typeof resource.id !== "string" ||
    !/^[a-z0-9][a-z0-9._-]{0,127}$/.test(resource.id) ||
    typeof resource.sha256 !== "string" ||
    !digestPattern.test(resource.sha256) ||
    (resource.bytes !== undefined && (!Number.isSafeInteger(resource.bytes) || resource.bytes < 0))
  )
    fail("Configuration");
}

function downloadOptions(
  bytes: number | undefined,
  options: DownloadOptions,
): { maxBytes: number; timeoutMs: number } {
  if (options.signal?.aborted) fail("Cancelled");
  const maxBytes = options.maxBytes ?? 128 * 1024 * 1024;
  const timeoutMs = options.timeoutMs ?? 60_000;
  if (
    ![maxBytes, timeoutMs].every((value) => Number.isSafeInteger(value) && value >= 0) ||
    timeoutMs === 0 ||
    timeoutMs > 600_000 ||
    (bytes !== undefined && bytes > maxBytes)
  )
    fail("Configuration");
  return { maxBytes, timeoutMs };
}

/** Download and verify a direct resource descriptor against its expected byte length and SHA-256 digest. */
export async function download(resource: Resource, options: DownloadOptions = {}) {
  return downloadWithOffline(resource, options, false);
}

/** @internal */
export function downloadWithOffline(input: Resource, options: DownloadOptions, offline: boolean) {
  if (!input) fail("Configuration");
  // Snapshot once so all attempts use the values that passed validation.
  const { id, url: address, bytes, sha256, retry, userAgent } = input;
  const resource = { id, url: address, bytes, sha256, retry, userAgent };
  const url = endpoint(resource.url, false);
  if (resource.bytes === undefined) fail("Configuration");
  validateResourceFields(resource);
  if (offline) fail("Offline");
  const { maxBytes, timeoutMs } = downloadOptions(resource.bytes, options);
  if (resource.userAgent !== undefined && !validUserAgent(resource.userAgent))
    fail("Configuration");
  if (resource.retry !== undefined && typeof resource.retry !== "boolean") fail("Configuration");
  return directTransfer(resource, url, maxBytes, timeoutMs, options.signal);
}

/** @internal */
export function isValidSignedUrl(url: string, prefix: string): boolean {
  if (typeof url !== "string" || !url.startsWith(prefix)) return false;
  const parameters = url.slice(prefix.length).split("&");
  return (
    parameters.length === 2 &&
    parameters.some((parameter) => /^token=HS256-[A-Za-z0-9_-]{43}$/.test(parameter)) &&
    parameters.some((parameter) => /^expires=[1-9][0-9]{0,12}$/.test(parameter))
  );
}

/** @internal */
export async function downloadSignedWithOffline(
  resource: SignedResource,
  buildToken: string,
  options: DownloadOptions = {},
  offline = false,
) {
  if (!resource) fail("Configuration");
  const issuer = endpoint(resource.issuerUrl, false);
  const cdn = endpoint(resource.cdnOrigin, true);
  const path = resource.path;
  validateResourceFields(resource);
  if (
    issuer.pathname !== "/v1/downloads" ||
    typeof path !== "string" ||
    path.length > 240 ||
    !path.startsWith("/") ||
    !path
      .slice(1)
      .split("/")
      .every((part) => /^[A-Za-z0-9._-]+$/.test(part) && part !== "." && part !== "..")
  )
    fail("Configuration");
  if (offline) fail("Offline");
  if (typeof buildToken !== "string" || !digestPattern.test(buildToken)) fail("Configuration");
  const { maxBytes, timeoutMs } = downloadOptions(resource.bytes, options);
  const started = performance.now();
  const body = JSON.stringify({ path, sha256: resource.sha256 });
  const connection = await request(
    issuer,
    "POST",
    {
      Authorization: `Bearer ${buildToken}`,
      "Content-Type": "application/json",
      "Content-Length": String(Buffer.byteLength(body)),
      "Accept-Encoding": "identity",
    },
    body,
    timeoutMs,
    options.signal,
  );

  let grant: Partial<Resource>;
  try {
    const { response } = connection;
    if (response.statusCode !== 200) fail("HttpStatus", response.statusCode);
    if (response.headers["content-encoding"] && response.headers["content-encoding"] !== "identity")
      fail("Integrity");
    let candidate: unknown;
    try {
      candidate = JSON.parse(await readBody(response, 8_192));
    } catch (error) {
      if (error instanceof TrackingError) throw error;
      fail("Integrity");
    }
    if (!candidate || typeof candidate !== "object" || Array.isArray(candidate)) fail("Integrity");
    grant = candidate as Partial<Resource>;
  } catch (error) {
    if (options.signal?.aborted) fail("Cancelled");
    throw error;
  } finally {
    connection.close();
  }
  const { url: signed, bytes, sha256 } = grant;
  const prefix = resource.cdnOrigin.replace(/\/$/, "") + path + "?";
  if (
    typeof bytes !== "number" ||
    !Number.isSafeInteger(bytes) ||
    bytes < 1 ||
    bytes > maxBytes ||
    (resource.bytes !== undefined && resource.bytes !== bytes) ||
    sha256 !== resource.sha256 ||
    typeof signed !== "string" ||
    !isValidSignedUrl(signed, prefix)
  )
    fail("Integrity");
  const parameters = signed.slice(prefix.length).split("&");
  const timeout = Math.floor(timeoutMs - (performance.now() - started));
  if (options.signal?.aborted) fail("Cancelled");
  if (timeout <= 0) fail("Network");
  return transfer(
    { id: resource.id, url: signed, bytes, sha256 },
    new URL(path + "?" + parameters.join("&"), cdn),
    maxBytes,
    timeout,
    options.signal,
  );
}

/**
 * Request a short-lived signed URL from `resource.issuerUrl` using `buildToken`,
 * then download and verify the artifact's byte length and SHA-256 digest.
 */
export function downloadSigned(
  resource: SignedResource,
  buildToken: string,
  options: DownloadOptions = {},
) {
  return downloadSignedWithOffline(resource, buildToken, options, false);
}

function validUserAgent(value: string) {
  if (typeof value !== "string" || value.length > 96) return false;
  const match =
    /^[a-zA-Z][a-zA-Z0-9-]{0,31}\/(?:0|[1-9]\d{0,5})\.(?:0|[1-9]\d{0,5})\.(?:0|[1-9]\d{0,5})(?:-([a-zA-Z0-9-]+(?:\.[a-zA-Z0-9-]+)*))?(?: \(node\))?$/.exec(
      value,
    );
  return !!match && !match[1]?.split(".").some((id) => /^0\d+$/.test(id));
}

function retryAfter(values: string[] | undefined) {
  if (!values) return 0;
  if (values.length !== 1) return undefined;
  const value = values[0].trim();
  if (/^\d+$/.test(value)) return Number(value) * 1000;
  // Normalize both obsolete HTTP date forms to IMF-fixdate. Match Rust's
  // httpdate year window (1970–2069) instead of Date.parse's 1950 cutoff.
  const rfc850 =
    /^(Monday|Tuesday|Wednesday|Thursday|Friday|Saturday|Sunday), (\d{2})-([A-Za-z]{3})-(\d{2}) (\d\d:\d\d:\d\d) GMT$/.exec(
      value,
    );
  const asctime = /^([A-Za-z]{3}) ([A-Za-z]{3}) ([ \d]\d) (\d\d:\d\d:\d\d) (\d{4})$/.exec(value);
  let canonical = value;
  if (rfc850) {
    const [, weekday, day, month, year, time] = rfc850;
    const century = Number(year) < 70 ? "20" : "19";
    canonical = `${weekday.slice(0, 3)}, ${day} ${month} ${century}${year} ${time} GMT`;
  } else if (asctime) {
    const [, weekday, month, day, time, year] = asctime;
    canonical = `${weekday}, ${day.trim().padStart(2, "0")} ${month} ${year} ${time} GMT`;
  }
  // Reject invalid weekdays and dates that JavaScript would silently roll over.
  const date = Date.parse(canonical);
  if (!Number.isFinite(date) || date < 0 || new Date(date).toUTCString() !== canonical)
    return undefined;
  return Math.max(0, date - Date.now());
}

interface AssetAttempt {
  minimum?: number;
}

async function directTransfer(
  resource: Resource,
  url: URL,
  maxBytes: number,
  timeoutMs: number,
  signal?: AbortSignal,
) {
  const deadline = performance.now() + timeoutMs;
  for (let attempt = 0; ; attempt++) {
    if (signal?.aborted) fail("Cancelled");
    const remaining = Math.ceil(deadline - performance.now());
    if (remaining <= 0) fail("Network");
    const state: AssetAttempt = {};
    try {
      const result = await transfer(resource, url, maxBytes, remaining, signal, state);
      if (signal?.aborted || performance.now() >= deadline) {
        await result.close().catch(() => fail("DownloadStorage"));
        fail(signal?.aborted ? "Cancelled" : "Network");
      }
      return result;
    } catch (error) {
      if (signal?.aborted) fail("Cancelled");
      if (
        !resource.retry ||
        attempt >= 2 ||
        state.minimum === undefined ||
        !(error instanceof TrackingError) ||
        !["Network", "HttpStatus"].includes(error.code)
      )
        throw error;
      const wait = Math.max(250 * 2 ** attempt, state.minimum);
      if (wait > 5000 || wait >= deadline - performance.now()) throw error;
      await sleep(wait, undefined, { signal }).catch(() => fail("Cancelled"));
    }
  }
}

async function transfer(
  resource: Resource,
  url: URL,
  maxBytes: number,
  timeoutMs: number,
  signal?: AbortSignal,
  attempt?: AssetAttempt,
) {
  const connection = await request(
    url,
    "GET",
    { "Accept-Encoding": "identity", "User-Agent": resource.userAgent ?? "app-tracking-node" },
    undefined,
    timeoutMs,
    signal,
    attempt
      ? (error) => {
          if (transientNetworkError(error)) attempt.minimum = 0;
        }
      : undefined,
  );
  let directory: string | undefined;
  let file;
  try {
    const { response } = connection;
    const status = response.statusCode;
    if (status !== 200) {
      if (
        attempt &&
        status &&
        (status === 408 || status === 429 || (status >= 500 && status <= 599))
      ) {
        attempt.minimum = retryAfter(response.headersDistinct["retry-after"]);
      }
      fail("HttpStatus", status);
    }
    if (response.headers["content-encoding"] && response.headers["content-encoding"] !== "identity")
      fail("Integrity");
    if (
      response.headers["content-length"] !== undefined &&
      response.headers["content-length"] !== String(resource.bytes)
    )
      fail("Integrity");
    try {
      directory = await mkdtemp(join(tmpdir(), "app-tracking-resource-"));
      file = await open(join(directory, "artifact"), "wx", 0o600);
    } catch {
      fail("DownloadStorage");
    }
    const digest = createHash("sha256");
    let bytes = 0;
    for await (const chunk of response) {
      if (signal?.aborted) fail("Cancelled");
      const buffer = Buffer.from(chunk);
      bytes += buffer.length;
      if (bytes > resource.bytes || bytes > maxBytes) fail("Integrity");
      digest.update(buffer);
      try {
        await file.writeFile(buffer);
      } catch {
        fail("DownloadStorage");
      }
    }
    if (signal?.aborted) fail("Cancelled");
    if (bytes !== resource.bytes || digest.digest("hex") !== resource.sha256) fail("Integrity");
    try {
      await file.sync();
      await file.close();
      file = undefined;
    } catch {
      fail("DownloadStorage");
    }
    const result = new VerifiedDownload(resource, directory, join(directory, "artifact"));
    directory = undefined;
    return result;
  } catch (error) {
    if (signal?.aborted) fail("Cancelled");
    if (error instanceof TrackingError) throw error;
    if (attempt && transientNetworkError(error)) attempt.minimum = 0;
    return fail("Network");
  } finally {
    connection.close();
    try {
      await file?.close();
    } catch {
      fail("DownloadStorage");
    } finally {
      if (directory)
        await rm(directory, { recursive: true, force: true }).catch(() => fail("DownloadStorage"));
    }
  }
}
