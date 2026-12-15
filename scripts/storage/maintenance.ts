import { setTimeout as delay } from "node:timers/promises";
import { psql, type PsqlOptions } from "./psql.ts";
import { runHistoryMaintenance } from "./history.ts";
import { policy } from "../../src/telemetry/contract.ts";

export type Query = (url: string, sql: string, options?: PsqlOptions) => Promise<string>;

// Deletions and permission changes briefly share the history lock with legacy
// maintenance. A busy page is retried with bounded backoff so short-lived
// contention cannot abort the whole retention run.
const BUSY_RETRY_DELAYS_MS = [250, 500, 1000, 2000, 4000, 8000];
const PROFILE_MAX_PAGES = 100;
export const MAINTENANCE_SESSION_PAGES = 20;
const SESSION_TIMEOUT_MS = 60_000;
// p_limit * 64 counts + p_limit each for batches, tombstones, quotas, rate-limit
// cleanup, pre-registration tombstones, and tombstone quota rows.
const EVENT_PAGE_MAX_REMOVED = 7000;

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

function countSessionScript(call: string, pages: number): string {
  const step = [
    "\\if :more",
    "BEGIN;",
    "SET LOCAL statement_timeout='2500ms';",
    `WITH step AS MATERIALIZED (SELECT ${call} AS removed)`,
    "SELECT removed, (removed > 0) AS more FROM step \\gset",
    "COMMIT;",
    "\\echo :removed",
    "\\endif",
  ].join("\n");
  return ["\\set more t", ...Array.from({ length: pages }, () => step)].join("\n");
}

function booleanSessionScript(call: string, pages: number): string {
  const step = [
    "\\if :more",
    "BEGIN;",
    "SET LOCAL statement_timeout='2500ms';",
    `SELECT ${call} AS more \\gset`,
    "COMMIT;",
    "\\echo :more",
    "\\endif",
  ].join("\n");
  return ["\\set more t", ...Array.from({ length: pages }, () => step)].join("\n");
}

function legacySessionScript(batchSize: number, pages: number): string {
  const step = [
    "\\if :more",
    "BEGIN;",
    "SET LOCAL statement_timeout='2500ms';",
    `WITH step AS MATERIALIZED (SELECT app_tracking.maintain_v1(${batchSize}) AS v)`,
    "SELECT concat_ws(',',coalesce(v->>'more',''),coalesce(v->>'busy',''),coalesce(v->>'usage_deleted',''),coalesce(v->>'receipts_deleted',''),coalesce(v->>'quotas_deleted',''),coalesce(v->>'installations_expired',''),coalesce(v->>'tombstones_deleted','')) AS row,",
    "  (coalesce((v->>'more')::boolean,false) AND NOT coalesce((v->>'busy')::boolean,true)) AS more",
    "FROM step \\gset",
    "COMMIT;",
    "\\echo :row",
    "\\endif",
  ].join("\n");
  return ["\\set more t", ...Array.from({ length: pages }, () => step)].join("\n");
}

function parseNonNegativeInt(value: string, max: number, message: string): number {
  if (!/^(0|[1-9][0-9]*)$/.test(value)) throw new Error(message);
  const count = Number(value);
  if (!Number.isInteger(count) || count < 0 || count > max) throw new Error(message);
  return count;
}

function parseLegacyLine(line: string, batchSize: number) {
  const fields = line.split(",");
  if (fields.length !== 7) throw new Error("Maintenance could not make progress");
  const parseBool = (value: string) => {
    if (value === "true") return true;
    if (value === "false") return false;
    throw new Error("Maintenance could not make progress");
  };
  const more = parseBool(fields[0]!);
  const busy = parseBool(fields[1]!);
  if (busy) return { more, busy: true as const };
  return {
    more,
    busy: false as const,
    usage_deleted: parseNonNegativeInt(fields[2]!, batchSize, "Invalid maintenance result"),
    receipts_deleted: parseNonNegativeInt(fields[3]!, batchSize, "Invalid maintenance result"),
    quotas_deleted: parseNonNegativeInt(fields[4]!, batchSize, "Invalid maintenance result"),
    installations_expired: parseNonNegativeInt(fields[5]!, batchSize, "Invalid maintenance result"),
    tombstones_deleted: parseNonNegativeInt(fields[6]!, batchSize, "Invalid maintenance result"),
  };
}

// An older deployment has no event tables yet; other retention must keep running.
async function maintainEvents(url: string, maxPages: number, query: Query) {
  const present = await query(
    url,
    "SELECT to_regprocedure('app_tracking.maintain_events_v1(integer)') IS NOT NULL",
  );
  if (present !== "t") return;
  let pagesUsed = 0;
  while (pagesUsed < maxPages) {
    const batchPages = Math.min(MAINTENANCE_SESSION_PAGES, maxPages - pagesUsed);
    const output = await query(
      url,
      countSessionScript("app_tracking.maintain_events_v1(100)", batchPages),
      { timeoutMs: SESSION_TIMEOUT_MS },
    );
    const lines = output ? output.split("\n").filter(Boolean) : [];
    if (lines.length === 0 || lines.length > batchPages)
      throw new Error("Invalid event maintenance result");
    for (const line of lines) {
      const removed = parseNonNegativeInt(
        line,
        EVENT_PAGE_MAX_REMOVED,
        "Invalid event maintenance result",
      );
      if (removed === 0) return;
      pagesUsed++;
    }
    if (lines.length < batchPages) throw new Error("Invalid event maintenance result");
  }
  throw new Error("Event maintenance budget exhausted; committed progress is resumable");
}

async function maintainServiceStatistics(url: string, maxPages: number, query: Query) {
  const present = await query(
    url,
    "SELECT to_regprocedure('app_tracking.maintain_service_requests_v1(integer)') IS NOT NULL",
  );
  if (present !== "t") return;
  let pagesUsed = 0;
  while (pagesUsed < maxPages) {
    const batchPages = Math.min(MAINTENANCE_SESSION_PAGES, maxPages - pagesUsed);
    const output = await query(
      url,
      countSessionScript("app_tracking.maintain_service_requests_v1(1000)", batchPages),
      { timeoutMs: SESSION_TIMEOUT_MS },
    );
    const lines = output ? output.split("\n").filter(Boolean) : [];
    if (lines.length === 0 || lines.length > batchPages)
      throw new Error("Invalid service statistics maintenance result");
    for (const line of lines) {
      const removed = parseNonNegativeInt(
        line,
        1000,
        "Invalid service statistics maintenance result",
      );
      if (removed === 0) return;
      pagesUsed++;
    }
    if (lines.length < batchPages) throw new Error("Invalid service statistics maintenance result");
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
  while (totals.pages < maxPages) {
    const batchPages = Math.min(MAINTENANCE_SESSION_PAGES, maxPages - totals.pages);
    const output = await query(url, legacySessionScript(batchSize, batchPages), {
      timeoutMs: SESSION_TIMEOUT_MS,
    });
    const lines = output ? output.split("\n").filter(Boolean) : [];
    if (lines.length === 0 || lines.length > batchPages)
      throw new Error("Maintenance could not make progress");
    let sawBusy = false;
    for (const line of lines) {
      const value = parseLegacyLine(line, batchSize);
      if (value.busy) {
        const wait = busyRetryDelays[busyRetries++];
        if (wait === undefined) throw new Error("Maintenance could not make progress");
        await delay(wait);
        // A busy page did no work and does not consume the page budget.
        sawBusy = true;
        break;
      }
      busyRetries = 0;
      totals.usage_deleted += value.usage_deleted;
      totals.receipts_deleted += value.receipts_deleted;
      totals.quotas_deleted += value.quotas_deleted;
      totals.installations_expired += value.installations_expired;
      totals.tombstones_deleted += value.tombstones_deleted;
      totals.pages++;
      if (!value.more) {
        totals.complete = true;
        return totals;
      }
    }
    if (!sawBusy && lines.length < batchPages)
      throw new Error("Maintenance could not make progress");
  }
  throw new Error("Maintenance budget exhausted; committed progress is resumable");
}

export async function runProfileMaintenance(url: string, query: Query = psql) {
  const present = await query(
    url,
    "SELECT to_regprocedure('app_tracking.maintain_profiles_v1()') IS NOT NULL",
  );
  if (present !== "t") return;
  let pagesUsed = 0;
  while (pagesUsed < PROFILE_MAX_PAGES) {
    const batchPages = Math.min(MAINTENANCE_SESSION_PAGES, PROFILE_MAX_PAGES - pagesUsed);
    const output = await query(
      url,
      booleanSessionScript("app_tracking.maintain_profiles_v1()", batchPages),
      { timeoutMs: SESSION_TIMEOUT_MS },
    );
    const lines = output ? output.split("\n").filter(Boolean) : [];
    if (lines.length === 0 || lines.length > batchPages)
      throw new Error("Invalid profile maintenance result");
    for (const line of lines) {
      if (line === "f") return;
      if (line !== "t") throw new Error("Invalid profile maintenance result");
      pagesUsed++;
    }
    if (lines.length < batchPages) throw new Error("Invalid profile maintenance result");
  }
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
