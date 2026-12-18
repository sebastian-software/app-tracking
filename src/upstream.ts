import type { Distribution } from "./catalog.ts";
import { MAX_CLOCK_SKEW_MS, record, stableVersion, timestamp, type Release } from "./contract.ts";

export const UPSTREAM_TIMEOUT_MS = 1_500;
export const BACKGROUND_TIMEOUT_MS = 45_000;
export const FRESH_SECONDS = 3_600;
export const UPSTREAM_RETRY_DELAY_MS = 50;
export const MAX_UPSTREAM_BYTES = 2 * 1024 * 1024;
const USER_AGENT = "app-tracking (https://github.com/sebastian-software/app-tracking)";

type FailureCategory =
  | "timeout"
  | "network"
  | "http"
  | "content_type"
  | "size"
  | "parse"
  | "stale_upstream";
export interface UpstreamDiagnostic {
  category: FailureCategory;
  status?: number;
  generatedAt?: string;
  encoding: string;
  cache: string;
  latencyMs: number;
}

export interface UpstreamOptions {
  onDiagnostic?: (event: UpstreamDiagnostic) => void;
  isBackground?: () => boolean;
  backgroundTimeoutMs?: number;
  fetch: typeof fetch;
  now: () => number;
  url?: string;
  timeoutMs?: number;
  retryDelayMs?: number;
}

export interface UpstreamValidators {
  etag?: string;
  lastModified?: string;
}

export interface MetricsDocument {
  checkedAt: number;
  github: Record<string, unknown>;
  validators: UpstreamValidators;
}

class LookupFailure extends Error {
  readonly retryable: boolean;
  readonly category: FailureCategory;
  constructor(category: FailureCategory = "parse", retryable = false) {
    super("Release lookup failed");
    this.category = category;
    this.retryable = retryable;
  }
}

export const METRICS_URL = "https://metrics.sebastian-software.com/v1/metrics.json";
export const MIN_RELEASE_AGE_MS = 3_600_000;
const MAX_SNAPSHOT_AGE_MS = 86_400_000;

async function readJson(response: Response, signal: AbortSignal): Promise<unknown> {
  if (!response.body) throw new LookupFailure();
  const reader = response.body.getReader();
  const cancel = () => {
    void reader.cancel().catch(() => {});
  };
  signal.addEventListener("abort", cancel, { once: true });
  try {
    const length = response.headers.get("content-length");
    if (length !== null && Number(length) > MAX_UPSTREAM_BYTES) throw new LookupFailure("size");
    const type = response.headers.get("content-type")?.split(";", 1)[0].trim();
    if (type !== "application/json") throw new LookupFailure("content_type");
    const chunks: Uint8Array[] = [];
    let size = 0;
    while (true) {
      signal.throwIfAborted();
      const chunk = await reader.read();
      signal.throwIfAborted();
      if (chunk.done) break;
      size += chunk.value.byteLength;
      if (size > MAX_UPSTREAM_BYTES) throw new LookupFailure("size");
      chunks.push(chunk.value);
    }
    const bytes = new Uint8Array(size);
    let offset = 0;
    for (const chunk of chunks) {
      bytes.set(chunk, offset);
      offset += chunk.byteLength;
    }
    try {
      return JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
    } catch {
      throw new LookupFailure();
    }
  } finally {
    signal.removeEventListener("abort", cancel);
    cancel();
    reader.releaseLock();
  }
}

export function parseMetricsDocument(
  data: unknown,
  now: number,
  validators: UpstreamValidators = {},
): MetricsDocument {
  const document = record(data);
  const sources = record(document?.sources);
  const github = record(document?.github);
  const generated = timestamp(document?.generatedAt, now);
  const rawCheckedAt = generated ? Date.parse(generated) : NaN;
  if (
    document?.schema !== 1 ||
    sources?.github !== "ok" ||
    sources.releases !== "ok" ||
    !github ||
    !Number.isFinite(rawCheckedAt) ||
    rawCheckedAt > now + MAX_CLOCK_SKEW_MS ||
    now - rawCheckedAt >= MAX_SNAPSHOT_AGE_MS
  )
    throw new LookupFailure();
  // Clamp timestamps within the tolerated future clock-skew window to now so a
  // freshly regenerated snapshot is immediately valid with age 0, while older
  // snapshots keep their original collection time across cache layers.
  const checkedAt = Math.min(rawCheckedAt, now);
  return { checkedAt, github, validators };
}

export function deriveRelease(entry: Distribution, document: MetricsDocument, now: number) {
  const checkedAt = Math.min(document.checkedAt, now);
  if (
    !Number.isFinite(document.checkedAt) ||
    document.checkedAt > now + MAX_CLOCK_SKEW_MS ||
    now - checkedAt >= MAX_SNAPSHOT_AGE_MS
  )
    throw new LookupFailure();
  const source = entry.source;
  const release = record(record(document.github[source.repository])?.release);
  const version = release?.version;
  const tag = release?.tag;
  const published = timestamp(release?.publishedAt, now);
  if (
    !stableVersion(version) ||
    tag !== `${source.tagPrefix}${version}` ||
    !published ||
    Date.parse(published) > checkedAt ||
    now - Date.parse(published) < MIN_RELEASE_AGE_MS
  )
    throw new LookupFailure();
  const result: Release = {
    latest_version: version,
    published_at: published,
    release_url: `https://github.com/sebastian-software/${source.repository}/releases/tag/${encodeURIComponent(tag)}`,
  };
  // The metrics collection time survives every cache layer. Fetching an old
  // CDN snapshot must never renew its freshness or its 24-hour stale lifetime.
  return { release: result, checkedAt };
}

// Only fixed categories, recognized response metadata and normalized timestamps
// may reach the edge log. Never include request data or raw exception messages.
function diagnostic(
  options: UpstreamOptions,
  category: FailureCategory,
  started: number,
  response?: Response,
  generatedAt?: string,
) {
  if (!options.onDiagnostic) return;
  const encoding = response?.headers.get("content-encoding")?.toLowerCase() ?? "unknown";
  const cache = response?.headers.get("cdn-cache")?.toUpperCase() ?? "unknown";
  try {
    options.onDiagnostic({
      category,
      status: response?.status,
      generatedAt,
      encoding: ["br", "gzip", "identity", "zstd"].includes(encoding) ? encoding : "unknown",
      cache: ["HIT", "MISS", "STALE", "BYPASS", "REVALIDATED"].includes(cache) ? cache : "unknown",
      latencyMs: Math.max(0, options.now() - started),
    });
  } catch {
    // Logging cannot change release availability.
  }
}

export async function fetchMetricsDocument(
  options: UpstreamOptions,
  cached?: MetricsDocument,
): Promise<MetricsDocument> {
  const url = new URL(options.url ?? METRICS_URL);
  const headers: Record<string, string> = {
    Accept: "application/json",
    "User-Agent": USER_AGENT,
  };
  if (cached?.validators.etag) headers["If-None-Match"] = cached.validators.etag;
  if (cached?.validators.lastModified)
    headers["If-Modified-Since"] = cached.validators.lastModified;
  for (let attempt = 0; attempt < 2; attempt++) {
    const controller = new AbortController();
    const started = options.now();
    const timeout = options.timeoutMs ?? UPSTREAM_TIMEOUT_MS;
    // A cold lookup can move to waitUntil when the edge cache read completes.
    // Decide at the foreground deadline so this extends the original request.
    let timer = setTimeout(() => {
      const remaining = (options.backgroundTimeoutMs ?? BACKGROUND_TIMEOUT_MS) - timeout;
      if (remaining > 0 && options.isBackground?.()) {
        timer = setTimeout(() => controller.abort(), remaining);
      } else controller.abort();
    }, timeout);
    let response: Response | undefined;
    let generatedAt: string | undefined;
    try {
      response = await options.fetch(url, {
        method: "GET",
        redirect: "error",
        credentials: "omit",
        headers,
        signal: controller.signal,
      });
      if (response.status === 304) {
        void response.body?.cancel().catch(() => {});
        const now = options.now();
        if (!cached) throw new LookupFailure("http");
        generatedAt = new Date(cached.checkedAt).toISOString();
        if (now - cached.checkedAt >= MAX_SNAPSHOT_AGE_MS)
          throw new LookupFailure("stale_upstream");
        if (now - cached.checkedAt >= FRESH_SECONDS * 1000)
          diagnostic(options, "stale_upstream", started, response, generatedAt);
        return {
          ...cached,
          validators: {
            etag: response.headers.get("etag") ?? cached.validators.etag,
            lastModified: response.headers.get("last-modified") ?? cached.validators.lastModified,
          },
        };
      }
      if (!response.ok) {
        void response.body?.cancel().catch(() => {});
        throw new LookupFailure("http", response.status >= 500 && response.status <= 599);
      }
      const data = await readJson(response, controller.signal);
      const validators: UpstreamValidators = {
        etag: response.headers.get("etag") ?? undefined,
        lastModified: response.headers.get("last-modified") ?? undefined,
      };
      const now = options.now();
      generatedAt = timestamp(record(data)?.generatedAt, now);
      if (generatedAt && now - Date.parse(generatedAt) >= MAX_SNAPSHOT_AGE_MS)
        throw new LookupFailure("stale_upstream");
      const document = parseMetricsDocument(data, now, validators);
      if (now - document.checkedAt >= FRESH_SECONDS * 1000)
        diagnostic(options, "stale_upstream", started, response, generatedAt);
      return document;
    } catch (error) {
      const failure =
        error instanceof LookupFailure
          ? error
          : new LookupFailure(controller.signal.aborted ? "timeout" : "network", true);
      if (
        !failure.retryable ||
        attempt === 1 ||
        (controller.signal.aborted && options.isBackground?.())
      ) {
        diagnostic(options, failure.category, started, response, generatedAt);
        throw failure;
      }
    } finally {
      clearTimeout(timer);
    }
    await new Promise<void>((resolve) =>
      setTimeout(resolve, options.retryDelayMs ?? UPSTREAM_RETRY_DELAY_MS),
    );
  }
  throw new LookupFailure();
}

export async function fetchRelease(entry: Distribution, options: UpstreamOptions) {
  const document = await fetchMetricsDocument(options);
  return deriveRelease(entry, document, options.now());
}
