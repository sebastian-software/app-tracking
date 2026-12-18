import { catalog, type Distribution } from "./catalog.ts";
import { errorResponse, MAX_CLOCK_SKEW_MS, type VersionResponse } from "./contract.ts";
import {
  createResolver,
  FRESH_SECONDS,
  MAX_AGE_SECONDS,
  type CheckedRelease,
  type ResolverOptions,
} from "./resolver.ts";
import { observeVersion, type VersionObserver } from "./service-metrics.ts";
import type { VersionCache } from "./version-cache.ts";

const PENDING = Symbol("pending");

// Distinguishes an answer the resolver already holds in memory from one that
// waits for the upstream: in-memory results settle within microtasks.
async function settledNow<T>(work: Promise<T>): Promise<T | typeof PENDING> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      work,
      new Promise<typeof PENDING>((resolve) => {
        timer = setTimeout(() => resolve(PENDING), 0);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

const newer = (a: CheckedRelease | undefined, b: CheckedRelease | undefined) =>
  !a ? b : !b ? a : b.checkedAt > a.checkedAt ? b : a;

/**
 * `cache` reuses fresh results from the edge cache, so every request can run
 * this handler (service statistics). `fallback` only keeps the last eligible
 * result for instances without a usable in-memory result. Both may be the same
 * store; `cache` implies the fallback role.
 */
export function createHandler(
  options: Partial<ResolverOptions> = {},
  observer?: VersionObserver,
  cache?: () => VersionCache | undefined,
  fallback?: () => VersionCache | undefined,
) {
  const now = options.now ?? Date.now;
  const background = (work: Promise<unknown>) => {
    try {
      options.waitUntil?.(work);
    } catch {
      // Background scheduling cannot change an update response.
    }
  };
  // Stores a refreshed result once it arrives, so cold instances see it even
  // when this instance receives no further request.
  const persistAfter = (work: Promise<unknown>, persist?: (checked: CheckedRelease) => void) =>
    persist
      ? work
          .then((checked) => {
            if (checked && typeof checked === "object" && "checkedAt" in checked)
              persist(checked as CheckedRelease);
          })
          .catch(() => undefined)
      : work;
  // The resolver hands its background refresh to waitUntil synchronously while
  // `resolve(entry)` runs; this names the store for that route meanwhile.
  let refreshTarget: ((checked: CheckedRelease) => void) | undefined;
  const resolve = createResolver({
    ...options,
    fetch: options.fetch ?? fetch,
    now,
    // Without a runtime hook, lookups keep their foreground deadlines.
    waitUntil: options.waitUntil
      ? (work) => background(persistAfter(work, refreshTarget))
      : undefined,
  });
  const isFresh = (checked: CheckedRelease) => now() - checked.checkedAt < FRESH_SECONDS * 1_000;

  // Prefers the edge cache's fresh result, then the resolver's in-memory
  // result, then the newest result either source holds. A request with a
  // stored result never waits for the upstream; the refresh continues in the
  // background (stale-while-revalidate across instances).
  async function lookup(
    origin: string,
    entry: Distribution,
    edgeCache: VersionCache | undefined,
    store: VersionCache | undefined,
  ): Promise<{ checked?: CheckedRelease; stored?: CheckedRelease; hit: boolean }> {
    let stored = edgeCache ? await edgeCache.read(origin, entry, now()) : undefined;
    if (stored && isFresh(stored)) return { checked: stored, stored, hit: true };
    const persist = store
      ? (checked: CheckedRelease) => store.write(origin, entry, checked, now())
      : undefined;
    let pending: Promise<CheckedRelease | undefined>;
    refreshTarget = persist;
    try {
      pending = resolve(entry);
    } finally {
      refreshTarget = undefined;
    }
    if (!store) return { checked: await pending, hit: false };
    let memory = await settledNow(pending);
    if (memory !== PENDING && memory && isFresh(memory))
      return { checked: memory, stored, hit: false };
    if (!edgeCache) stored = await store.read(origin, entry, now());
    if (memory === PENDING) {
      if (!stored) return { checked: await pending, hit: false };
      memory = await settledNow(pending);
      if (memory === PENDING) {
        // With a runtime hook, the resolver keeps its lookup alive and stores
        // its result. Without one, store it once it arrives.
        if (!options.waitUntil) void persistAfter(pending, persist);
        return { checked: stored, stored, hit: true };
      }
    }
    const checked = newer(memory, stored);
    return { checked, stored, hit: checked !== undefined && checked === stored };
  }

  return async function handle(request: Request): Promise<Response> {
    if (request.method !== "GET") return errorResponse(405, "method_not_allowed");
    const url = new URL(request.url);
    if (
      url.search !== "" ||
      url.hash ||
      request.body !== null ||
      (request.headers.has("content-length") && request.headers.get("content-length") !== "0") ||
      request.headers.has("transfer-encoding")
    )
      return errorResponse(400, "invalid_request");
    if (url.pathname === "/health") {
      return Response.json({ status: "ok" }, { headers: { "Cache-Control": "no-store" } });
    }
    const route =
      /^\/v1\/versions\/([a-z][a-z0-9-]{0,63})\/([a-z][a-z0-9-]{0,31})\/([a-z][a-z0-9-]{0,31})$/.exec(
        url.pathname,
      );
    if (!route) return errorResponse(404, "not_found");
    const [, tool, distribution, channel] = route;
    const toolEntries = catalog.filter((entry) => entry.tool === tool);
    if (!toolEntries.length) return errorResponse(404, "unknown_tool");
    const distributions = toolEntries.filter((entry) => entry.distribution === distribution);
    if (!distributions.length) return errorResponse(404, "unsupported_distribution");
    const entry = distributions.find((entry) => entry.channel === channel);
    if (!entry) return errorResponse(404, "unsupported_channel");
    const edgeCache = cache?.();
    const store = edgeCache ?? fallback?.();
    const { checked, stored, hit } = await lookup(url.origin, entry, edgeCache, store);
    const currentNow = now();
    const rawAgeMs = checked ? currentNow - checked.checkedAt : Infinity;
    if (!checked || rawAgeMs < -MAX_CLOCK_SKEW_MS || rawAgeMs >= MAX_AGE_SECONDS * 1_000) {
      observeVersion(request, entry, 503, observer);
      return errorResponse(503, "release_unavailable");
    }
    const ageMs = Math.max(0, rawAgeMs);
    const checkedAt = Math.min(checked.checkedAt, currentNow);
    const stale = ageMs >= FRESH_SECONDS * 1_000;
    if (!hit && (!stored || checkedAt > stored.checkedAt))
      store?.write(url.origin, entry, { ...checked, checkedAt }, currentNow);
    const payload: VersionResponse = {
      schema_version: 1,
      tool_id: entry.tool,
      distribution: entry.distribution,
      channel: entry.channel,
      ...checked.release,
      checked_at: new Date(checkedAt).toISOString(),
      stale,
    };
    const body = JSON.stringify(payload);
    const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(body));
    const etag = `"${Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, "0")).join("")}"`;
    const remaining = Math.max(0, Math.floor((FRESH_SECONDS * 1_000 - ageMs) / 1_000));
    const headers = {
      "Content-Type": "application/json; charset=utf-8",
      "Cache-Control": stale
        ? "no-store"
        : edgeCache
          ? "no-cache"
          : `public, max-age=0, s-maxage=${remaining}, must-revalidate`,
      ETag: etag,
      ...(edgeCache ? { "X-App-Version-Cache": hit ? "HIT" : "MISS" } : {}),
    };
    const validators = request.headers
      .get("if-none-match")
      ?.split(",")
      .map((value) => value.trim());
    if (validators?.some((value) => value === "*" || value.replace(/^W\//, "") === etag)) {
      observeVersion(request, entry, 304, observer, stale);
      return new Response(null, { status: 304, headers });
    }
    observeVersion(request, entry, 200, observer, stale);
    return new Response(body, { headers });
  };
}
