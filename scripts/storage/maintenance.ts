import { setTimeout as delay } from "node:timers/promises";
import { psql } from "./psql.ts";
import { runHistoryMaintenance } from "./history.ts";
import { record, policy } from "../../src/telemetry/contract.ts";

export type Query = (url: string, sql: string) => Promise<string>;

// Deletions and permission changes briefly share the history lock with legacy
// maintenance. A busy page is retried with bounded backoff so short-lived
// contention cannot abort the whole retention run.
const BUSY_RETRY_DELAYS_MS = [250, 500, 1000, 2000, 4000, 8000];
const PROFILE_MAX_PAGES = 100;

export type RetentionSubsystem =
  | "history"
  | "events"
  | "service_statistics"
  | "legacy"
  | "profiles";

// Carries every failed subsystem so one failure or exhausted budget never hides
// another. Names are static; error messages stay redacted by psql().
export class RetentionError extends AggregateError {
  readonly subsystems: readonly RetentionSubsystem[];
  constructor(failures: readonly { subsystem: RetentionSubsystem; error: unknown }[]) {
    const subsystems = failures.map((failure) => failure.subsystem);
    super(
      failures.map((failure) => failure.error),
      `Retention maintenance failed: ${subsystems.join(", ")}`,
    );
    this.name = "RetentionError";
    this.subsystems = subsystems;
  }
}

// Runs each step even when an earlier one fails, then fails with all errors.
async function runIndependently(
  steps: Partial<Record<RetentionSubsystem, () => Promise<unknown>>>,
): Promise<void> {
  const failures: { subsystem: RetentionSubsystem; error: unknown }[] = [];
  for (const [subsystem, step] of Object.entries(steps) as [
    RetentionSubsystem,
    () => Promise<unknown>,
  ][]) {
    try {
      await step();
    } catch (error) {
      failures.push({ subsystem, error });
    }
  }
  if (failures.length) throw new RetentionError(failures);
}

function validateBudget(maxPages: number, batchSize: number) {
  if (
    !Number.isInteger(maxPages) ||
    maxPages < 1 ||
    maxPages > policy.maintenance_max_pages ||
    !Number.isInteger(batchSize) ||
    batchSize < 1 ||
    batchSize > policy.maintenance_page_rows
  )
    throw new Error("Invalid maintenance budget");
}

// An older deployment has no event tables yet; other retention must keep running.
async function maintainEvents(url: string, maxPages: number, query: Query) {
  const present = await query(
    url,
    "SELECT to_regprocedure('app_tracking.maintain_events_v1(integer)') IS NOT NULL",
  );
  if (present !== "t") return;
  for (let page = 0; page < maxPages; page++) {
    const removed = Number(
      await query(
        url,
        "BEGIN; SET LOCAL statement_timeout='2500ms'; SELECT app_tracking.maintain_events_v1(100); COMMIT;",
      ),
    );
    if (!Number.isInteger(removed) || removed < 0 || removed > 6700)
      throw new Error("Invalid event maintenance result");
    if (removed === 0) return;
  }
  throw new Error("Event maintenance budget exhausted; committed progress is resumable");
}

async function maintainServiceStatistics(url: string, maxPages: number, query: Query) {
  const present = await query(
    url,
    "SELECT to_regprocedure('app_tracking.maintain_service_requests_v1(integer)') IS NOT NULL",
  );
  if (present !== "t") return;
  for (let page = 0; page < maxPages; page++) {
    const removed = Number(
      await query(
        url,
        "BEGIN; SET LOCAL statement_timeout='2500ms'; SELECT app_tracking.maintain_service_requests_v1(1000); COMMIT;",
      ),
    );
    if (!Number.isInteger(removed) || removed < 0 || removed > 1000)
      throw new Error("Invalid service statistics maintenance result");
    if (removed === 0) return;
  }
  throw new Error("Service statistics maintenance budget exhausted");
}

async function maintainLegacy(
  url: string,
  maxPages: number,
  batchSize: number,
  busyRetryDelays: readonly number[],
  query: Query,
) {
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
      await query(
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

export async function runProfileMaintenance(url: string, query: Query = psql) {
  const present = await query(
    url,
    "SELECT to_regprocedure('app_tracking.maintain_profiles_v1()') IS NOT NULL",
  );
  if (present !== "t") return;
  for (let page = 0; page < PROFILE_MAX_PAGES; page++)
    if ((await query(url, "SELECT app_tracking.maintain_profiles_v1()")) === "f") return;
  throw new Error("Profile maintenance budget exhausted");
}

// Event, service-statistics, and legacy maintenance run independently: a
// timeout or exhausted budget in one never holds back the others. Any failure
// still rejects with a RetentionError naming every failed subsystem.
export async function runMaintenance(
  url: string,
  maxPages = policy.maintenance_max_pages,
  batchSize = policy.maintenance_page_rows,
  busyRetryDelays: readonly number[] = BUSY_RETRY_DELAYS_MS,
  query: Query = psql,
) {
  validateBudget(maxPages, batchSize);
  let totals!: Awaited<ReturnType<typeof maintainLegacy>>;
  await runIndependently({
    events: () => maintainEvents(url, maxPages, query),
    service_statistics: () => maintainServiceStatistics(url, maxPages, query),
    legacy: async () => {
      totals = await maintainLegacy(url, maxPages, batchSize, busyRetryDelays, query);
    },
  });
  return totals;
}

// The scheduled retention run. History runs first, but neither its failure nor
// any other subsystem's failure extends detail-data retention elsewhere.
export async function runRetention(
  url: string,
  query: Query = psql,
  busyRetryDelays: readonly number[] = BUSY_RETRY_DELAYS_MS,
) {
  const maxPages = policy.maintenance_max_pages,
    batchSize = policy.maintenance_page_rows;
  validateBudget(maxPages, batchSize);
  await runIndependently({
    history: () => runHistoryMaintenance(url, 300, query),
    events: () => maintainEvents(url, maxPages, query),
    service_statistics: () => maintainServiceStatistics(url, maxPages, query),
    legacy: () => maintainLegacy(url, maxPages, batchSize, busyRetryDelays, query),
    profiles: () => runProfileMaintenance(url, query),
  });
}
