import { versionPath, type Distribution } from "./catalog.ts";
import type { Release } from "./contract.ts";
import {
  BACKGROUND_TIMEOUT_MS,
  deriveRelease,
  fetchMetricsDocument,
  FRESH_SECONDS,
  METRICS_URL,
  UPSTREAM_TIMEOUT_MS,
  UPSTREAM_RETRY_DELAY_MS,
  type MetricsDocument,
  type UpstreamOptions,
} from "./upstream.ts";

export { FRESH_SECONDS };
export const MAX_AGE_SECONDS = 86_400;
export const FAILURE_BACKOFF_SECONDS = 60;

export interface CheckedRelease {
  release: Release;
  checkedAt: number;
}

export interface ResolverOptions extends UpstreamOptions {
  // Keeps a refresh alive after the response that started it has been sent.
  waitUntil?: (work: Promise<unknown>) => void;
  // Whether `waitUntil` keeps work alive after the response. Defaults to
  // whether `waitUntil` is set; a caller may pass it only to observe results.
  keepsAlive?: boolean;
}

interface State {
  cached?: CheckedRelease;
  pending?: Promise<CheckedRelease | undefined>;
  // When `pending` started; a lookup past its deadline counts as abandoned.
  pendingSince?: number;
  retryAt: number;
  attemptedDocCheckedAt?: number;
}

interface DocumentState {
  cached?: MetricsDocument;
  pending?: Promise<MetricsDocument | undefined>;
  pendingSince?: number;
  retryAt: number;
}

export function createResolver(options: ResolverOptions) {
  // Only catalog entries and upstream source URLs reach these maps: neither
  // hosts nor request fields grow them.
  const states = new Map<string, State>();
  const documents = new Map<string, DocumentState>();
  const hook = options.keepsAlive ?? options.waitUntil !== undefined;
  const foregroundBudget =
    2 * (options.timeoutMs ?? UPSTREAM_TIMEOUT_MS) +
    (options.retryDelayMs ?? UPSTREAM_RETRY_DELAY_MS);
  // Every lookup settles by its background deadline unless the runtime ended
  // it without settling it. Past this bound a new lookup replaces it, so one
  // lost promise cannot block an instance until it restarts.
  const abandonAfter =
    2 * Math.max(options.backgroundTimeoutMs ?? BACKGROUND_TIMEOUT_MS, foregroundBudget) +
    FAILURE_BACKOFF_SECONDS * 1_000;
  const inFlight = (pending: { pending?: unknown; pendingSince?: number }) =>
    pending.pending !== undefined && options.now() - (pending.pendingSince ?? 0) < abandonAfter;
  const usable = <T extends { checkedAt: number }>(cached: T | undefined, maxAge: number) => {
    if (!cached) return undefined;
    const age = options.now() - cached.checkedAt;
    return age >= 0 && age < maxAge * 1_000 ? cached : undefined;
  };

  const getDocumentState = (sourceUrl: string) => {
    let docState = documents.get(sourceUrl);
    if (!docState) {
      docState = { retryAt: 0 };
      documents.set(sourceUrl, docState);
    }
    return docState;
  };

  let nextNotice = 0;
  const onDiagnostic: UpstreamOptions["onDiagnostic"] = (event) => {
    const now = options.now();
    if (now < nextNotice) return;
    nextNotice = now + FAILURE_BACKOFF_SECONDS * 1000;
    options.onDiagnostic?.(event);
  };

  const refreshDocument = (sourceUrl: string, docState: DocumentState, keepAlive: boolean) => {
    // Assigned before the lookup can settle: the body awaits the fetch first.
    let work!: Promise<MetricsDocument | undefined>;
    work = (async () => {
      try {
        const prior = usable(docState.cached, MAX_AGE_SECONDS);
        const fetched = await fetchMetricsDocument(
          { ...options, url: sourceUrl, onDiagnostic, isBackground: () => keepAlive },
          prior,
        );
        if (!docState.cached || fetched.checkedAt >= docState.cached.checkedAt)
          docState.cached = fetched;
        // A stale upstream CDN hit is still stale; avoid fetching it on every
        // invocation while its background refresh is in progress.
        docState.retryAt = usable(docState.cached, FRESH_SECONDS)
          ? 0
          : options.now() + FAILURE_BACKOFF_SECONDS * 1_000;
        return usable(docState.cached, MAX_AGE_SECONDS);
      } catch {
        docState.retryAt = options.now() + FAILURE_BACKOFF_SECONDS * 1_000;
        return usable(docState.cached, MAX_AGE_SECONDS);
      } finally {
        // An abandoned lookup that settles late must not end its replacement.
        if (docState.pending === work) docState.pending = undefined;
      }
    })();
    return work;
  };

  const resolveDocument = async (
    sourceUrl: string,
    keepAlive: boolean,
  ): Promise<MetricsDocument | undefined> => {
    const docState = getDocumentState(sourceUrl);
    const fresh = usable(docState.cached, FRESH_SECONDS);
    if (fresh) return fresh;
    if (docState.pending && inFlight(docState)) return docState.pending;
    if (options.now() >= docState.retryAt) {
      docState.pendingSince = options.now();
      docState.pending = refreshDocument(sourceUrl, docState, keepAlive);
      return docState.pending;
    }
    return usable(docState.cached, MAX_AGE_SECONDS);
  };

  const applyDocument = (
    entry: Distribution,
    current: State,
    doc: MetricsDocument,
  ): CheckedRelease | undefined => {
    current.attemptedDocCheckedAt = doc.checkedAt;
    const checked = deriveRelease(entry, doc, options.now());
    if (!current.cached || checked.checkedAt >= current.cached.checkedAt) current.cached = checked;
    // A stale upstream CDN hit is still stale; avoid retrying it on every
    // invocation while its background refresh is in progress.
    current.retryAt = usable(current.cached, FRESH_SECONDS)
      ? 0
      : options.now() + FAILURE_BACKOFF_SECONDS * 1_000;
    return usable(current.cached, MAX_AGE_SECONDS);
  };

  const refresh = (entry: Distribution, current: State, sourceUrl: string, keepAlive: boolean) => {
    let work!: Promise<CheckedRelease | undefined>;
    work = (async () => {
      try {
        const doc = await resolveDocument(sourceUrl, keepAlive);
        if (!doc) {
          current.retryAt = options.now() + FAILURE_BACKOFF_SECONDS * 1_000;
          return usable(current.cached, MAX_AGE_SECONDS);
        }
        return applyDocument(entry, current, doc);
      } catch {
        current.retryAt = options.now() + FAILURE_BACKOFF_SECONDS * 1_000;
        return usable(current.cached, MAX_AGE_SECONDS);
      } finally {
        if (current.pending === work) current.pending = undefined;
      }
    })();
    return work;
  };

  return async function resolve(entry: Distribution): Promise<CheckedRelease | undefined> {
    const sourceUrl = options.url ?? METRICS_URL;
    const key = `${sourceUrl}\0${versionPath(entry)}`;
    let state = states.get(key);
    if (!state) {
      state = { retryAt: 0 };
      states.set(key, state);
    }
    const fresh = usable(state.cached, FRESH_SECONDS);
    if (fresh) return fresh;
    const docState = getDocumentState(sourceUrl);
    const freshDoc = usable(docState.cached, FRESH_SECONDS);
    if (
      freshDoc &&
      (state.attemptedDocCheckedAt === undefined ||
        freshDoc.checkedAt > state.attemptedDocCheckedAt)
    ) {
      try {
        return applyDocument(entry, state, freshDoc);
      } catch {
        state.retryAt = options.now() + FAILURE_BACKOFF_SECONDS * 1_000;
        return usable(state.cached, MAX_AGE_SECONDS);
      }
    }
    let stale = usable(state.cached, MAX_AGE_SECONDS);
    // A route this instance has not answered yet uses the instance's usable
    // document, like every other route, instead of waiting for its refresh.
    const staleDoc = stale ? undefined : usable(docState.cached, MAX_AGE_SECONDS);
    if (staleDoc) {
      try {
        state.cached = deriveRelease(entry, staleDoc, options.now());
        stale = usable(state.cached, MAX_AGE_SECONDS);
      } catch {
        // An ineligible release keeps the route waiting for a newer document.
      }
    }
    const joining = inFlight(state) || inFlight(docState);
    // With a runtime hook, every lookup may outlive the request that started
    // it. A metrics CDN miss can take about half a minute; aborting it at the
    // foreground deadline would leave a cold instance unable to recover.
    const keepAlive = stale !== undefined || hook;
    if (!inFlight(state) && options.now() >= state.retryAt) {
      // A route joining the document lookup shares its deadline.
      state.pendingSince = inFlight(docState) ? docState.pendingSince : options.now();
      state.pending = refresh(entry, state, sourceUrl, keepAlive);
      // Stale-while-revalidate: the lookup continues after this response.
      // Without a runtime hook, the pending promise stays on the shared state
      // and later requests observe its result.
      try {
        options.waitUntil?.(state.pending);
      } catch {
        // Background scheduling cannot change an update response.
      }
    }
    if (stale || !state.pending) return stale;
    // Without a runtime hook, an own lookup ends at the foreground deadline.
    if (!hook && !joining) return state.pending;
    // Stop waiting at the ordinary two-attempt budget without canceling the
    // lookup; it still updates this instance and the edge cache.
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      return await Promise.race([
        state.pending,
        new Promise<undefined>((done) => {
          timer = setTimeout(() => done(undefined), foregroundBudget);
        }),
      ]);
    } finally {
      clearTimeout(timer);
    }
  };
}
