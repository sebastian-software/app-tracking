import { versionPath, type Distribution } from "./catalog.ts";
import type { Release } from "./contract.ts";
import {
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
}

interface State {
  cached?: CheckedRelease;
  pending?: Promise<CheckedRelease | undefined>;
  retryAt: number;
  attemptedDocCheckedAt?: number;
}

interface DocumentState {
  cached?: MetricsDocument;
  pending?: Promise<MetricsDocument | undefined>;
  retryAt: number;
}

export function createResolver(options: ResolverOptions) {
  // Only catalog entries and upstream source URLs reach these maps: neither
  // hosts nor request fields grow them.
  const states = new Map<string, State>();
  const documents = new Map<string, DocumentState>();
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

  const refreshDocument = (
    sourceUrl: string,
    docState: DocumentState,
    isBackground: () => boolean,
  ) =>
    (async () => {
      try {
        const prior = usable(docState.cached, MAX_AGE_SECONDS);
        const fetched = await fetchMetricsDocument(
          { ...options, url: sourceUrl, onDiagnostic, isBackground },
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
        docState.pending = undefined;
      }
    })();

  const resolveDocument = async (
    sourceUrl: string,
    isBackground: () => boolean,
  ): Promise<MetricsDocument | undefined> => {
    const docState = getDocumentState(sourceUrl);
    const fresh = usable(docState.cached, FRESH_SECONDS);
    if (fresh) return fresh;
    if (docState.pending) return docState.pending;
    if (options.now() >= docState.retryAt) {
      docState.pending = refreshDocument(sourceUrl, docState, isBackground);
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

  const refresh = (
    entry: Distribution,
    current: State,
    sourceUrl: string,
    isBackground: () => boolean,
  ) =>
    (async () => {
      try {
        const doc = await resolveDocument(sourceUrl, isBackground);
        if (!doc) {
          current.retryAt = options.now() + FAILURE_BACKOFF_SECONDS * 1_000;
          return usable(current.cached, MAX_AGE_SECONDS);
        }
        return applyDocument(entry, current, doc);
      } catch {
        current.retryAt = options.now() + FAILURE_BACKOFF_SECONDS * 1_000;
        return usable(current.cached, MAX_AGE_SECONDS);
      } finally {
        current.pending = undefined;
      }
    })();

  return async function resolve(
    entry: Distribution,
    isBackground = () => false,
  ): Promise<CheckedRelease | undefined> {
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
    const stale = usable(state.cached, MAX_AGE_SECONDS);
    const joining = Boolean(state.pending || docState.pending);
    if (!state.pending && options.now() >= state.retryAt) {
      state.pending = refresh(entry, state, sourceUrl, stale ? () => true : isBackground);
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
    // A cold route may join another route's longer background refresh.
    // Stop waiting at the ordinary two-attempt budget without canceling it.
    if (stale || !joining || !state.pending) return stale ?? state.pending;
    const budget =
      2 * (options.timeoutMs ?? UPSTREAM_TIMEOUT_MS) +
      (options.retryDelayMs ?? UPSTREAM_RETRY_DELAY_MS);
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      return await Promise.race([
        state.pending,
        new Promise<undefined>((done) => {
          timer = setTimeout(() => {
            // The edge cache may have supplied a fallback since this call
            // joined. Its waitUntil task still needs the eventual result.
            if (!isBackground()) done(undefined);
          }, budget);
        }),
      ]);
    } finally {
      clearTimeout(timer);
    }
  };
}
