import { versionPath, type Distribution } from "./catalog.ts";
import type { Release } from "./contract.ts";
import { fetchRelease, type UpstreamOptions } from "./upstream.ts";

export const FRESH_SECONDS = 3_600;
export const MAX_AGE_SECONDS = 86_400;
export const FAILURE_BACKOFF_SECONDS = 60;

export interface CheckedRelease {
  release: Release;
  checkedAt: number;
}

export interface ResolverOptions extends UpstreamOptions {
  // Keeps a refresh alive after the response that started it has been sent.
  waitUntil?: (work: Promise<unknown>) => void;
}

interface State {
  cached?: CheckedRelease;
  pending?: Promise<CheckedRelease | undefined>;
  retryAt: number;
}

export function createResolver(options: ResolverOptions) {
  // Only catalog entries reach this map: neither hosts nor request fields grow it.
  const states = new Map<string, State>();
  const usable = (cached: CheckedRelease | undefined, maxAge: number) => {
    if (!cached) return undefined;
    const age = options.now() - cached.checkedAt;
    return age >= 0 && age < maxAge * 1_000 ? cached : undefined;
  };

  const refresh = (entry: Distribution, current: State) =>
    (async () => {
      try {
        const checked = await fetchRelease(entry, options);
        if (!current.cached || checked.checkedAt >= current.cached.checkedAt)
          current.cached = checked;
        // A stale upstream CDN hit is still stale; avoid fetching it on every
        // invocation while its background refresh is in progress.
        current.retryAt = usable(current.cached, FRESH_SECONDS)
          ? 0
          : options.now() + FAILURE_BACKOFF_SECONDS * 1_000;
        return current.cached;
      } catch {
        current.retryAt = options.now() + FAILURE_BACKOFF_SECONDS * 1_000;
        return usable(current.cached, MAX_AGE_SECONDS);
      } finally {
        current.pending = undefined;
      }
    })();

  return async function resolve(entry: Distribution): Promise<CheckedRelease | undefined> {
    const key = versionPath(entry);
    let state = states.get(key);
    if (!state) {
      state = { retryAt: 0 };
      states.set(key, state);
    }
    const fresh = usable(state.cached, FRESH_SECONDS);
    if (fresh) return fresh;
    const stale = usable(state.cached, MAX_AGE_SECONDS);
    if (!state.pending && options.now() >= state.retryAt) {
      state.pending = refresh(entry, state);
      // Stale-while-revalidate: a usable snapshot answers now, so the upstream
      // lookup must outlive this response. Without a runtime hook, the pending
      // promise stays on the shared state and later requests observe its result.
      if (stale) {
        try {
          options.waitUntil?.(state.pending);
        } catch {
          // Background scheduling cannot change an update response.
        }
      }
    }
    // Only requests without a usable snapshot wait for the shared lookup.
    return stale ?? state.pending;
  };
}
