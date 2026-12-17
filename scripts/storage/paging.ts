import type { PsqlOptions } from "./psql.ts";

export type PagedQuery = (url: string, sql: string, options?: PsqlOptions) => Promise<string>;

export const MAINTENANCE_SESSION_PAGES = 20;
// Every page sets statement_timeout='2500ms'; a session also pays for its connection.
export const PAGE_TIMEOUT_MS = 2_500;
export const SESSION_OVERHEAD_MS = 10_000;
export const SESSION_TIMEOUT_MS = MAINTENANCE_SESSION_PAGES * PAGE_TIMEOUT_MS + SESSION_OVERHEAD_MS;
const PROBE_TIMEOUT_MS = 30_000;

// A wall-clock limit for one subsystem's share of a retention run.
export interface Deadline {
  at: number;
  now: () => number;
}

// The subsystem stopped at its time slice with work left. Committed pages stay
// committed, so a later slice or the next scheduled run resumes the work.
export class TimeSliceExhausted extends Error {
  constructor() {
    super("Maintenance time slice exhausted; committed progress is resumable");
    this.name = "TimeSliceExhausted";
  }
}

// Sizes the next psql session so that it ends before the deadline even when
// every page runs into its statement timeout.
export function planSession(
  deadline: Deadline | undefined,
  pagesLeft: number,
): { pages: number; timeoutMs: number } {
  let pages = Math.min(MAINTENANCE_SESSION_PAGES, pagesLeft);
  if (deadline) {
    const fit = Math.floor((deadline.at - deadline.now() - SESSION_OVERHEAD_MS) / PAGE_TIMEOUT_MS);
    pages = Math.min(pages, fit);
  }
  if (pages < 1) throw new TimeSliceExhausted();
  return { pages, timeoutMs: pages * PAGE_TIMEOUT_MS + SESSION_OVERHEAD_MS };
}

export function probeTimeout(deadline: Deadline | undefined): number {
  if (!deadline) return PROBE_TIMEOUT_MS;
  const left = deadline.at - deadline.now();
  if (left < SESSION_OVERHEAD_MS) throw new TimeSliceExhausted();
  return Math.min(PROBE_TIMEOUT_MS, left);
}

export interface PagedTaskSpec {
  // Name of the maintenance function; older deployments without it skip the task.
  procedure: string;
  script: (pages: number) => string;
  // Returns true when the page did work and more may remain.
  more: (line: string) => boolean;
  maxPages: number;
  invalid: string;
  exhausted: string;
}

// A resumable paged maintenance loop. Calling it again after a TimeSliceExhausted
// continues with the pages that remain in its budget.
export function pagedTask(url: string, spec: PagedTaskSpec, query: PagedQuery) {
  let present: boolean | undefined;
  let pagesUsed = 0;
  let done = false;
  return async (deadline?: Deadline): Promise<void> => {
    if (done) return;
    if (present === undefined)
      present =
        (await query(url, `SELECT to_regprocedure('${spec.procedure}') IS NOT NULL`, {
          timeoutMs: probeTimeout(deadline),
        })) === "t";
    if (!present) {
      done = true;
      return;
    }
    while (pagesUsed < spec.maxPages) {
      const plan = planSession(deadline, spec.maxPages - pagesUsed);
      const output = await query(url, spec.script(plan.pages), { timeoutMs: plan.timeoutMs });
      const lines = output ? output.split("\n").filter(Boolean) : [];
      if (lines.length === 0 || lines.length > plan.pages) throw new Error(spec.invalid);
      for (const line of lines) {
        if (!spec.more(line)) {
          done = true;
          return;
        }
        pagesUsed++;
      }
      if (lines.length < plan.pages) throw new Error(spec.invalid);
    }
    throw new Error(spec.exhausted);
  };
}

export function countSessionScript(call: string, pages: number): string {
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

export function booleanSessionScript(call: string, pages: number): string {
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

export function parseNonNegativeInt(value: string, max: number, message: string): number {
  if (!/^(0|[1-9][0-9]*)$/.test(value)) throw new Error(message);
  const count = Number(value);
  if (!Number.isInteger(count) || count < 0 || count > max) throw new Error(message);
  return count;
}
