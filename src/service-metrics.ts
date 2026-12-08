import type { Distribution } from "./catalog.ts";
import { parsePalamedesAgent } from "./palamedes-version.ts";

export type VersionStatus = 200 | 304 | 503;
export interface VersionObservation {
  tool: string;
  distribution: string;
  channel: string;
  status: VersionStatus;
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
) {
  if (!observer || request.headers.get("dnt") === "1" || request.headers.get("sec-gpc") === "1")
    return;
  try {
    const client =
      entry.tool === "palamedes" ? parsePalamedesAgent(request.headers.get("user-agent")) : {};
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
      ...client,
      ...(repositoryDevice === undefined ? {} : { repositoryDevice }),
    });
  } catch {
    // Optional statistics must never change update availability.
  }
}

export function createServiceMetrics(
  storage: () => ServiceMetricsStorage | undefined,
  waitUntil: (work: Promise<unknown>) => void,
  writeFailed: () => void = () => {},
): VersionObserver {
  let pending = 0;
  let nextFailureNotice = 0;
  return (observation) => {
    // Bound optional work during an outage. There is no request-level queue or
    // retry: an unknown commit outcome must not be counted twice.
    if (pending >= 8) return;
    pending++;
    const work = Promise.resolve()
      .then(() => storage()?.countVersionRequest(observation, AbortSignal.timeout(1000)))
      .catch(() => {
        const now = Date.now();
        if (now < nextFailureNotice) return;
        nextFailureNotice = now + 60_000;
        try {
          writeFailed();
        } catch {
          // A diagnostic must not turn a background write into an unhandled rejection.
        }
      })
      .finally(() => {
        pending--;
      });
    waitUntil(work);
  };
}
