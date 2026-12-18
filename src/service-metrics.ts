import type { Distribution } from "./catalog.ts";
import { parseUpdateAgent } from "./update-agent.ts";

export type VersionStatus = 200 | 304 | 503;
export interface VersionObservation {
  tool: string;
  distribution: string;
  channel: string;
  status: VersionStatus;
  stale?: true;
  clientVersion?: string;
  platform?: string;
  ci?: boolean;
  nodeMajor?: number;
  repositoryDevice?: string;
}
export type VersionObserver = (observation: VersionObservation) => void;
export interface ServiceMetricsStorage {
  countVersionRequest(observation: VersionObservation, signal: AbortSignal): Promise<unknown>;
}

// Only reviewed categories cross this boundary. Never pass a request, URL,
// address, raw header, or reporting identity to storage.
export function observeVersion(
  request: Request,
  entry: Distribution,
  status: VersionStatus,
  observer?: VersionObserver,
  stale = false,
) {
  if (!observer || request.headers.get("dnt") === "1" || request.headers.get("sec-gpc") === "1")
    return;
  try {
    const client = parseUpdateAgent(entry.product, request.headers.get("user-agent"));
    const pair = request.headers.get("app-tracking-repository-device");
    const repositoryDevice =
      "ci" in client && pair !== null && pair.length === 64 && /^[0-9a-f]+$/.test(pair)
        ? pair
        : undefined;
    observer({
      tool: entry.tool,
      distribution: entry.distribution,
      channel: entry.channel,
      status,
      ...(stale ? { stale: true } : {}),
      ...client,
      ...(repositoryDevice === undefined ? {} : { repositoryDevice }),
    });
  } catch {
    // Optional statistics must never change update availability.
  }
}

export const MAX_PENDING_SERVICE_METRICS = 8;
const NOTICE_INTERVAL_MS = 60_000;

export function createServiceMetrics(
  storage: () => ServiceMetricsStorage | undefined | Promise<ServiceMetricsStorage | undefined>,
  waitUntil: (work: Promise<unknown>) => void,
  writeFailed: () => void = () => {},
  // Receives the number of observations dropped since the last notice, at most
  // once a minute, so bursts or a slow database show up as undercounting.
  observationsDropped: (count: number) => void = () => {},
  now: () => number = Date.now,
): VersionObserver {
  let pending = 0;
  let nextFailureNotice = 0;
  let dropped = 0;
  let nextDropNotice = 0;
  const reportDropped = () => {
    const current = now();
    if (dropped === 0 || current < nextDropNotice) return;
    nextDropNotice = current + NOTICE_INTERVAL_MS;
    const count = dropped;
    dropped = 0;
    try {
      observationsDropped(count);
    } catch {
      // A diagnostic must not change update availability.
    }
  };
  return (observation) => {
    // Bound optional work during an outage. There is no request-level queue or
    // retry: an unknown commit outcome must not be counted twice.
    if (pending >= MAX_PENDING_SERVICE_METRICS) {
      dropped++;
      reportDropped();
      return;
    }
    pending++;
    const work = Promise.resolve()
      .then(() => storage())
      .then((target) => target?.countVersionRequest(observation, AbortSignal.timeout(1000)))
      .catch(() => {
        const current = now();
        if (current < nextFailureNotice) return;
        nextFailureNotice = current + NOTICE_INTERVAL_MS;
        try {
          writeFailed();
        } catch {
          // A diagnostic must not turn a background write into an unhandled rejection.
        }
      })
      .finally(() => {
        pending--;
        // Report drops that accumulated during a quiet notice window once the
        // window has passed, without waiting for the next overflow.
        reportDropped();
      });
    waitUntil(work);
  };
}
