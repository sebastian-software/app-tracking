import { constants, type Stats } from "node:fs";
import { lstat, open, rm } from "node:fs/promises";
import { isAbsolute, join } from "node:path";
import { isIP } from "node:net";
import { directory, lock, random, renameWithRetry, type Lease } from "./state.ts";
import { endpoint, readBody, request } from "./transport.ts";
import { updatePlatform } from "./context.ts";
import { machineId, repositoryDevicePair } from "./repository-device.ts";
import { TrackingError } from "./types.ts";
import { strictJSON } from "../../../src/telemetry/json.ts";
import { canonicalProduct, isNodeMajor, isStableVersion } from "../../../src/update-agent.ts";
import {
  UPDATE_NETWORK_BUDGET_MS,
  HOUR,
  detectUpdateCI,
  UpdateError,
  cancelled,
  defer,
  empty,
  freshResponse,
  notice,
  release,
  releaseShape,
  releaseFields,
  validEtag,
  version,
  type Update,
  type UpdateClientOptions,
  type UpdateMode,
  type UpdateState,
} from "./update-contract.ts";

export { UPDATE_NETWORK_BUDGET_MS, UpdateError } from "./update-contract.ts";
export type {
  Update,
  UpdateClientOptions,
  UpdateMode,
  UpdateErrorCode,
} from "./update-contract.ts";
const MAX_CACHE = 65_536;
const integer = (n: unknown): n is number => Number.isSafeInteger(n) && Number(n) >= 0;
/** A regular, non-link cache entry; on Unix also owned by this user without group/other bits. */
function privateFile(meta: Stats): boolean {
  if (meta.isSymbolicLink() || !meta.isFile()) return false;
  if (process.platform === "win32") return true;
  return (meta.mode & 0o077) === 0 && (!process.geteuid || meta.uid === process.geteuid());
}

// Clients whose service statistics also depend on saved reporting state. The
// gate runs only for a due request, so a throttled check reads no reporting state.
const serviceStatisticsGates = new WeakMap<UpdateClient, () => Promise<boolean>>();

// A gate that cannot decide promptly fails closed, so update checks never wait
// on reporting state, and host callbacks that await the check cannot deadlock.
const GATE_BUDGET_MS = 500;
type OnlineGate = () => Promise<{
  updates: boolean;
  statistics: boolean;
  repositoryDevice: boolean;
}>;
const onlineGates = new WeakMap<UpdateClient, OnlineGate>();

/** @internal Check the saved choice before reading cached notices or making requests. */
export function gateOnlineServices(client: UpdateClient, gate: OnlineGate): void {
  onlineGates.set(client, gate);
}

async function boundedGate<T>(gate: () => Promise<T>, signal?: AbortSignal): Promise<T | false> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  let onAbort: (() => void) | undefined;
  try {
    return await Promise.race([
      gate().catch(() => false as const),
      new Promise<false>((resolve) => {
        timer = setTimeout(() => resolve(false), GATE_BUDGET_MS);
        onAbort = () => resolve(false);
        if (signal?.aborted) resolve(false);
        else signal?.addEventListener("abort", onAbort, { once: true });
      }),
    ]);
  } finally {
    clearTimeout(timer);
    if (onAbort) signal?.removeEventListener("abort", onAbort);
  }
}

/** @internal Decide service statistics lazily, right before a due update request. */
export function gateServiceStatistics(client: UpdateClient, gate: () => Promise<boolean>): void {
  serviceStatisticsGates.set(client, gate);
}

/** Independent advisory updates. Construction performs no I/O or collection. */
export class UpdateClient {
  #options: UpdateClientOptions;
  #resource: string;
  #directory: string;
  #path: string;
  /** Validate options and compute the private cache path without disk or network I/O. */
  constructor(options: UpdateClientOptions) {
    const slug = (s: unknown, limit: number) =>
      typeof s === "string" && s.length <= limit && /^[a-z]/.test(s) && !/[^a-z0-9-]/.test(s);
    try {
      if (
        !options ||
        typeof options.origin !== "string" ||
        /^https?:\/\/[^/?#\\\s]+\/?$/.exec(options.origin)?.[0] !== options.origin ||
        !isAbsolute(options.cacheRoot) ||
        !slug(options.tool, 64) ||
        !slug(options.distribution, 32) ||
        !slug(options.channel ?? "stable", 32) ||
        !version(options.version) ||
        (options.serviceMetrics !== undefined && typeof options.serviceMetrics !== "boolean")
      )
        throw new UpdateError("Configuration");
      const origin = endpoint(options.origin, true).origin;
      if (origin.startsWith("http:")) {
        const authority = options.origin.slice(7).replace(/\/$/, "");
        const host = authority.startsWith("[")
          ? authority.slice(1, authority.indexOf("]"))
          : authority.split(":")[0];
        // Check the original host too: WHATWG URL normalizes shortened/encoded IPv4.
        if (!isIP(host)) throw new UpdateError("Configuration");
      }
      const dnt = process.env.DO_NOT_TRACK?.toLowerCase();
      this.#options = {
        ...options,
        origin,
        channel: options.channel ?? "stable",
        serviceMetrics:
          options.serviceMetrics !== false && !(dnt && dnt !== "0" && dnt !== "false"),
      };
      this.#resource = `${origin}/v1/versions/${options.tool}/${options.distribution}/${this.#options.channel}`;
      // Separate from Rust's OS-locked update cache and all reporting state.
      this.#directory = join(options.cacheRoot, "node-updates-v1");
      this.#path = join(
        this.#directory,
        `${options.tool}.${options.distribution}.${this.#options.channel}.json`,
      );
    } catch {
      throw new UpdateError("Configuration");
    }
  }
  /**
   * Perform one eligible update check when due and return an unthrottled notice
   * if a newer release exists. Await completion or cancel and await rejection before exit.
   */
  async check(
    mode: UpdateMode,
    options: {
      /** Optional `AbortSignal` to cancel an in-flight update check. */
      signal?: AbortSignal;
      /** Supply a Git origin only when the host has explicit permission for the pair.
       * The callback runs only for a due network request from a stable version
       * while service statistics are allowed, for any catalog tool. */
      repositoryOrigin?: () => string | null | undefined | Promise<string | null | undefined>;
    } = {},
  ): Promise<Update | undefined> {
    if (!["enabled", "disabled", "offline"].includes(mode)) throw new UpdateError("Configuration");
    if (mode !== "enabled") return;
    const signal = options.signal;
    cancelled(signal);
    const online = onlineGates.get(this);
    const permissions = online ? await boundedGate(online, signal) : undefined;
    cancelled(signal);
    if (permissions === false || permissions?.updates === false) return;
    let lease: Lease | undefined;
    try {
      await directory(this.#directory, true);
      cancelled(signal);
      try {
        lease = await lock(this.#path, signal);
      } catch (e) {
        cancelled(signal);
        if (e instanceof TrackingError && e.code === "Busy") return;
        throw e;
      }
      cancelled(signal);
      const now = Math.floor(Date.now() / 1000);
      if (!integer(now)) throw new UpdateError("Configuration");
      const state = await this.#load(now);
      cancelled(signal);
      const due = now >= state.next_check;
      if (due) {
        defer(state, now);
        await this.#save(state, lease, signal);
        cancelled(signal);
        lease.check();
        const gate = serviceStatisticsGates.get(this);
        // Fail closed when the saved reporting state cannot be inspected in time.
        const serviceMetrics =
          this.#options.serviceMetrics === true &&
          (permissions?.statistics ?? true) &&
          (!gate || (await boundedGate(gate, signal)));
        cancelled(signal);
        const result = await this.#fetch(
          state,
          now,
          serviceMetrics,
          signal,
          permissions?.repositoryDevice === false ? undefined : options.repositoryOrigin,
        );
        cancelled(signal);
        state.release = result.release;
        state.etag = result.etag;
        if (!result.release.stale) {
          state.failures = 0;
          state.next_check = now + HOUR + 1;
        }
      }
      const update = notice(state, this.#options, now);
      if (due || update) await this.#save(state, lease, signal);
      cancelled(signal);
      return update;
    } catch (error) {
      cancelled(signal);
      if (error instanceof UpdateError) throw error;
      throw new UpdateError("Cache");
    } finally {
      if (lease) {
        try {
          await lease();
        } catch {
          throw new UpdateError("Cache");
        }
      }
    }
  }
  async #load(now: number): Promise<UpdateState> {
    let file;
    try {
      const meta = await lstat(this.#path);
      if (!privateFile(meta)) throw new UpdateError("Cache");
      if (meta.size > MAX_CACHE) return empty(this.#resource);
      // Never follow a link or wait for a writer if the entry was swapped after lstat.
      file = await open(
        this.#path,
        constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0),
      );
      const actual = await file.stat();
      if (!privateFile(actual) || actual.ino !== meta.ino || actual.dev !== meta.dev)
        throw new UpdateError("Cache");
      const buffer = Buffer.alloc(MAX_CACHE + 1);
      let bytesRead = 0;
      while (bytesRead < buffer.length) {
        const part = await file.read(buffer, bytesRead, buffer.length - bytesRead, bytesRead);
        if (!part.bytesRead) break;
        bytesRead += part.bytesRead;
      }
      if (bytesRead > MAX_CACHE) return empty(this.#resource);
      let s: UpdateState;
      try {
        s = strictJSON(buffer.toString("utf8", 0, bytesRead)) as UpdateState;
      } catch {
        return empty(this.#resource);
      }
      if (
        !s ||
        s.schema_version !== 1 ||
        s.resource !== this.#resource ||
        ![s.next_check, s.failures, s.noticed_at].every(integer) ||
        s.failures > 0xffff_ffff ||
        !(s.noticed_version === null || typeof s.noticed_version === "string") ||
        !(s.etag === null || typeof s.etag === "string") ||
        !(s.release === null || releaseShape(s.release))
      )
        return empty(this.#resource);
      if (s.next_check > now + HOUR + 1) s.next_check = 0;
      if (s.noticed_at > now) s.noticed_at = 0;
      if (!validEtag(s.etag)) s.etag = null;
      return {
        schema_version: 1,
        resource: s.resource,
        next_check: s.next_check,
        failures: s.failures,
        noticed_at: s.noticed_at,
        noticed_version: s.noticed_version,
        etag: s.etag,
        release: s.release ? releaseFields(s.release) : null,
      };
    } catch (e) {
      if (e instanceof SyntaxError || (e as NodeJS.ErrnoException).code === "ENOENT")
        return empty(this.#resource);
      throw e;
    } finally {
      await file?.close();
    }
  }
  async #save(state: UpdateState, lease: Lease, signal?: AbortSignal): Promise<void> {
    const temporary = `${this.#path}.${random()}.tmp`;
    let file;
    try {
      cancelled(signal);
      lease.check();
      file = await open(temporary, "wx", 0o600);
      cancelled(signal);
      lease.check();
      const bytes = JSON.stringify(state);
      if (Buffer.byteLength(bytes) > MAX_CACHE) throw new UpdateError("Cache");
      await file.writeFile(bytes);
      await file.sync();
      await file.close();
      file = undefined;
      cancelled(signal);
      lease.check();
      await renameWithRetry(temporary, this.#path);
      if (process.platform !== "win32") {
        const dir = await open(this.#directory, constants.O_RDONLY);
        try {
          await dir.sync();
        } finally {
          await dir.close();
        }
      }
    } finally {
      await file?.close();
      await rm(temporary, { force: true });
    }
  }
  async #fetch(
    state: UpdateState,
    now: number,
    serviceMetrics: boolean,
    signal?: AbortSignal,
    repositoryOrigin?: () => string | null | undefined | Promise<string | null | undefined>,
  ) {
    const startedAt = performance.now();
    const budgetController = new AbortController();
    const onAbort = () => budgetController.abort();
    signal?.addEventListener("abort", onAbort, { once: true });
    if (signal?.aborted) budgetController.abort();
    const budgetTimer = setTimeout(onAbort, UPDATE_NETWORK_BUDGET_MS);
    const raceWithBudget = <T>(promise: Promise<T>): Promise<T | undefined> => {
      if (budgetController.signal.aborted) return Promise.resolve(undefined);
      return new Promise<T | undefined>((resolve, reject) => {
        const stop = () => resolve(undefined);
        budgetController.signal.addEventListener("abort", stop, { once: true });
        promise.then(
          (value) => {
            budgetController.signal.removeEventListener("abort", stop);
            resolve(value);
          },
          (error) => {
            budgetController.signal.removeEventListener("abort", stop);
            reject(error);
          },
        );
      });
    };
    const headers: Record<string, string> = {
      Accept: "application/json",
      "Accept-Encoding": "identity",
      "User-Agent": "app-tracking-update-client",
    };
    try {
      if (serviceMetrics && isStableVersion(this.#options.version)) {
        const product = canonicalProduct(this.#options.tool);
        const platform = await updatePlatform(budgetController.signal);
        const ci = detectUpdateCI(process.env) ? 1 : 0;
        const major = process.versions.node?.split(".")[0];
        const nodejs =
          !process.versions.bun && !process.versions.deno && isNodeMajor(major)
            ? "; nodejs/" + major
            : "";
        headers["User-Agent"] =
          product + "/" + this.#options.version + " (" + platform + "; ci=" + ci + nodejs + ")";
        if (repositoryOrigin && !budgetController.signal.aborted) {
          try {
            const origin = await raceWithBudget(Promise.resolve().then(() => repositoryOrigin()));
            const pair = await repositoryDevicePair(this.#options.tool, origin, () =>
              machineId(budgetController.signal),
            );
            if (pair !== undefined) headers["App-Tracking-Repository-Device"] = pair;
          } catch {
            // Optional local metadata must not interfere with the update.
          }
        }
      }
      cancelled(signal);
      const remainingMs = Math.floor(UPDATE_NETWORK_BUDGET_MS - (performance.now() - startedAt));
      if (remainingMs <= 0) throw new UpdateError("Network");
      if (!serviceMetrics) headers.DNT = "1";
      let cached;
      try {
        cached = release(state.release, this.#options, now);
      } catch {
        /* No usable conditional representation. */
      }
      if (cached && state.etag) headers["If-None-Match"] = state.etag;
      const connection = await request(
        new URL(this.#resource),
        "GET",
        headers,
        undefined,
        remainingMs,
        signal,
      );
      try {
        const response = connection.response;
        const status = response.statusCode;
        let result;
        if (status === 200) {
          if (
            response.headers["content-type"]?.split(";")[0].trim() !== "application/json" ||
            (response.headers["content-encoding"] &&
              response.headers["content-encoding"] !== "identity")
          )
            throw new UpdateError("InvalidResponse");
          const body = await readBody(response, 16_384);
          try {
            result = release(strictJSON(body), this.#options, now);
          } catch {
            throw new UpdateError("InvalidResponse");
          }
        } else if (status === 304) {
          if (!cached) throw new UpdateError("InvalidResponse");
          result = cached;
        } else throw new UpdateError("HttpStatus", status);
        cancelled(signal);
        freshResponse(result, now);
        const etag = response.headers.etag;
        return {
          release: result,
          etag: validEtag(etag) ? etag : status === 304 ? state.etag : null,
        };
      } finally {
        connection.close();
      }
    } catch (e) {
      cancelled(signal);
      if (e instanceof UpdateError) throw e;
      throw new UpdateError("Network");
    } finally {
      clearTimeout(budgetTimer);
      signal?.removeEventListener("abort", onAbort);
    }
  }
}
