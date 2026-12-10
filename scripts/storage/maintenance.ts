import { setTimeout as delay } from "node:timers/promises";
import { psql } from "./psql.ts";
import { record, policy } from "../../src/telemetry/contract.ts";

// Deletions and permission changes briefly share the history lock with legacy
// maintenance. A busy page is retried with bounded backoff so short-lived
// contention cannot abort the whole retention run.
const BUSY_RETRY_DELAYS_MS = [250, 500, 1000, 2000, 4000, 8000];

export async function runMaintenance(
  url: string,
  maxPages = policy.maintenance_max_pages,
  batchSize = policy.maintenance_page_rows,
  busyRetryDelays: readonly number[] = BUSY_RETRY_DELAYS_MS,
) {
  if (
    !Number.isInteger(maxPages) ||
    maxPages < 1 ||
    maxPages > policy.maintenance_max_pages ||
    !Number.isInteger(batchSize) ||
    batchSize < 1 ||
    batchSize > policy.maintenance_page_rows
  )
    throw new Error("Invalid maintenance budget");
  // Drain bounded generic-event pages before marking the legacy pass complete.
  // An older deployment has no event tables yet; legacy retention must keep running.
  const eventsPresent = await psql(
    url,
    "SELECT to_regprocedure('app_tracking.maintain_events_v1(integer)') IS NOT NULL",
  );
  let eventsComplete = eventsPresent !== "t";
  for (let page = 0; page < maxPages && !eventsComplete; page++) {
    const removed = Number(
      await psql(
        url,
        "BEGIN; SET LOCAL statement_timeout='2500ms'; SELECT app_tracking.maintain_events_v1(100); COMMIT;",
      ),
    );
    if (!Number.isInteger(removed) || removed < 0 || removed > 6700)
      throw new Error("Invalid event maintenance result");
    if (removed === 0) {
      eventsComplete = true;
      break;
    }
  }
  if (!eventsComplete)
    throw new Error("Event maintenance budget exhausted; committed progress is resumable");
  const servicesPresent = await psql(
    url,
    "SELECT to_regprocedure('app_tracking.maintain_service_requests_v1(integer)') IS NOT NULL",
  );
  let servicesComplete = servicesPresent !== "t";
  for (let page = 0; page < maxPages && !servicesComplete; page++) {
    const removed = Number(
      await psql(
        url,
        "BEGIN; SET LOCAL statement_timeout='2500ms'; SELECT app_tracking.maintain_service_requests_v1(1000); COMMIT;",
      ),
    );
    if (!Number.isInteger(removed) || removed < 0 || removed > 1000)
      throw new Error("Invalid service statistics maintenance result");
    servicesComplete = removed === 0;
  }
  if (!servicesComplete) throw new Error("Service statistics maintenance budget exhausted");
  const totals = {
    pages: 0,
    usage_deleted: 0,
    receipts_deleted: 0,
    quotas_deleted: 0,
    installations_expired: 0,
    tombstones_deleted: 0,
    complete: false,
  };
  let busyRetries = 0;
  for (let page = 0; page < maxPages; page++) {
    const value: unknown = JSON.parse(
      await psql(
        url,
        `BEGIN; SET LOCAL statement_timeout='2500ms'; SELECT app_tracking.maintain_v1(${batchSize}); COMMIT;`,
      ),
    );
    if (!record(value) || typeof value.more !== "boolean" || typeof value.busy !== "boolean")
      throw new Error("Maintenance could not make progress");
    if (value.busy) {
      const wait = busyRetryDelays[busyRetries++];
      if (wait === undefined) throw new Error("Maintenance could not make progress");
      await delay(wait);
      page--; // A busy page did no work and does not consume the page budget.
      continue;
    }
    busyRetries = 0;
    for (const key of [
      "usage_deleted",
      "receipts_deleted",
      "quotas_deleted",
      "installations_expired",
      "tombstones_deleted",
    ] as const) {
      const count = value[key];
      if (typeof count !== "number" || !Number.isInteger(count) || count < 0 || count > batchSize)
        throw new Error("Invalid maintenance result");
      totals[key] += count;
    }
    totals.pages++;
    if (!value.more) {
      totals.complete = true;
      return totals;
    }
  }
  throw new Error("Maintenance budget exhausted; committed progress is resumable");
}
