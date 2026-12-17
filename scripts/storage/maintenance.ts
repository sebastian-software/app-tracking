import { setTimeout as delay } from "node:timers/promises";
import { psql, type PsqlOptions } from "./psql.ts";
import { historyMaintenanceTask } from "./history.ts";
import {
  booleanSessionScript,
  countSessionScript,
  pagedTask,
  parseNonNegativeInt,
  planSession,
  TimeSliceExhausted,
  type Deadline,
} from "./paging.ts";
import { policy } from "../../src/telemetry/contract.ts";

export { MAINTENANCE_SESSION_PAGES } from "./paging.ts";
export type Query = (url: string, sql: string, options?: PsqlOptions) => Promise<string>;

// Deletions and permission changes briefly share the history lock with legacy
// maintenance. A busy page is retried with bounded backoff so short-lived
// contention cannot abort the whole retention run.
const BUSY_RETRY_DELAYS_MS = [250, 500, 1000, 2000, 4000, 8000];
const PROFILE_MAX_PAGES = 100;
// p_limit * 64 counts + p_limit each for batches, tombstones, quotas, rate-limit
// cleanup, pre-registration tombstones, and tombstone quota rows.
const EVENT_PAGE_MAX_REMOVED = 7000;
// The retention job has a 15-minute timeout that also covers checkout and
// install. Ending the database work well before it lets the run always report
// which subsystems finished.
export const RETENTION_BUDGET_MS = 11 * 60_000;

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

type Task = (deadline?: Deadline) => Promise<unknown>;

// Runs each step even when an earlier one fails, then fails with all errors.
// With a budget, each step gets a fair share of the time that is left. A step
// that runs out of its share yields to the others and resumes with whatever
// time remains after every step had its turn, so one backlog cannot starve
// the rest of the run.
async function runIndependently(
  steps: readonly (readonly [RetentionSubsystem, Task])[],
  budget?: { ms: number; now: () => number },
): Promise<void> {
  const failures = new Map<RetentionSubsystem, unknown>();
  const end = budget ? budget.now() + budget.ms : undefined;
  let pending = steps;
  for (let pass = 0; pass < 2 && pending.length > 0; pass++) {
    const yielded: (readonly [RetentionSubsystem, Task])[] = [];
    for (const [index, [subsystem, step]] of pending.entries()) {
      const deadline =
        budget && end !== undefined
          ? {
              at: budget.now() + Math.max(0, end - budget.now()) / (pending.length - index),
              now: budget.now,
            }
          : undefined;
      try {
        await step(deadline);
      } catch (error) {
        if (error instanceof TimeSliceExhausted) {
          yielded.push([subsystem, step]);
          failures.set(subsystem, error);
        } else failures.set(subsystem, error);
        continue;
      }
      failures.delete(subsystem);
    }
    pending = yielded;
  }
  if (failures.size)
    throw new RetentionError(
      steps
        .filter(([subsystem]) => failures.has(subsystem))
        .map(([subsystem]) => ({ subsystem, error: failures.get(subsystem) })),
    );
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
function eventsTask(url: string, maxPages: number, query: Query) {
  return pagedTask(
    url,
    {
      procedure: "app_tracking.maintain_events_v1(integer)",
      script: (pages) => countSessionScript("app_tracking.maintain_events_v1(100)", pages),
      more: (line) =>
        parseNonNegativeInt(line, EVENT_PAGE_MAX_REMOVED, "Invalid event maintenance result") > 0,
      maxPages,
      invalid: "Invalid event maintenance result",
      exhausted: "Event maintenance budget exhausted; committed progress is resumable",
    },
    query,
  );
}

function serviceStatisticsTask(url: string, maxPages: number, query: Query) {
  return pagedTask(
    url,
    {
      procedure: "app_tracking.maintain_service_requests_v1(integer)",
      script: (pages) =>
        countSessionScript("app_tracking.maintain_service_requests_v1(1000)", pages),
      more: (line) =>
        parseNonNegativeInt(line, 1000, "Invalid service statistics maintenance result") > 0,
      maxPages,
      invalid: "Invalid service statistics maintenance result",
      exhausted: "Service statistics maintenance budget exhausted",
    },
    query,
  );
}

function profilesTask(url: string, query: Query) {
  return pagedTask(
    url,
    {
      procedure: "app_tracking.maintain_profiles_v1()",
      script: (pages) => booleanSessionScript("app_tracking.maintain_profiles_v1()", pages),
      more: (line) => {
        if (line === "f") return false;
        if (line !== "t") throw new Error("Invalid profile maintenance result");
        return true;
      },
      maxPages: PROFILE_MAX_PAGES,
      invalid: "Invalid profile maintenance result",
      exhausted: "Profile maintenance budget exhausted",
    },
    query,
  );
}

function legacyTask(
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
  return async (deadline?: Deadline) => {
    if (totals.complete) return totals;
    while (totals.pages < maxPages) {
      const plan = planSession(deadline, maxPages - totals.pages);
      const output = await query(url, legacySessionScript(batchSize, plan.pages), {
        timeoutMs: plan.timeoutMs,
      });
      const lines = output ? output.split("\n").filter(Boolean) : [];
      if (lines.length === 0 || lines.length > plan.pages)
        throw new Error("Maintenance could not make progress");
      let sawBusy = false;
      for (const line of lines) {
        const value = parseLegacyLine(line, batchSize);
        if (value.busy) {
          const wait = busyRetryDelays[busyRetries++];
          if (wait === undefined) throw new Error("Maintenance could not make progress");
          if (deadline && deadline.now() + wait > deadline.at) {
            busyRetries--;
            throw new TimeSliceExhausted();
          }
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
      if (!sawBusy && lines.length < plan.pages)
        throw new Error("Maintenance could not make progress");
    }
    throw new Error("Maintenance budget exhausted; committed progress is resumable");
  };
}

export async function runProfileMaintenance(url: string, query: Query = psql) {
  await profilesTask(url, query)();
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
  const legacy = legacyTask(url, maxPages, batchSize, busyRetryDelays, query);
  let totals!: Awaited<ReturnType<typeof legacy>>;
  await runIndependently([
    ["events", eventsTask(url, maxPages, query)],
    ["service_statistics", serviceStatisticsTask(url, maxPages, query)],
    [
      "legacy",
      async (deadline) => {
        totals = await legacy(deadline);
      },
    ],
  ]);
  return totals;
}

export interface RetentionOptions {
  budgetMs?: number;
  now?: () => number;
}

// The scheduled retention run. History runs first, but neither its failure nor
// any other subsystem's failure extends detail-data retention elsewhere. The
// whole run ends within its time budget, so its summary is always printed.
export async function runRetention(
  url: string,
  query: Query = psql,
  busyRetryDelays: readonly number[] = BUSY_RETRY_DELAYS_MS,
  options: RetentionOptions = {},
) {
  const maxPages = policy.maintenance_max_pages,
    batchSize = policy.maintenance_page_rows;
  validateBudget(maxPages, batchSize);
  const budgetMs = options.budgetMs ?? RETENTION_BUDGET_MS;
  if (!Number.isInteger(budgetMs) || budgetMs < 1) throw new Error("Invalid retention budget");
  await runIndependently(
    [
      ["history", historyMaintenanceTask(url, 300, query)],
      ["events", eventsTask(url, maxPages, query)],
      ["service_statistics", serviceStatisticsTask(url, maxPages, query)],
      ["legacy", legacyTask(url, maxPages, batchSize, busyRetryDelays, query)],
      ["profiles", profilesTask(url, query)],
    ],
    { ms: budgetMs, now: options.now ?? Date.now },
  );
}
