import { psql, quote, type PsqlOptions } from "./psql.ts";

export type HistoryQuery = (url: string, sql: string, options?: PsqlOptions) => Promise<string>;

const HISTORY_SESSION_PAGES = 20;
const SESSION_TIMEOUT_MS = 60_000;

function historySessionScript(pages: number): string {
  const step = [
    "\\if :more",
    "BEGIN;",
    "SET LOCAL statement_timeout='2500ms';",
    "SELECT app_tracking.maintain_history_v1() AS more \\gset",
    "COMMIT;",
    "\\echo :more",
    "\\endif",
  ].join("\n");
  return ["\\set more t", ...Array.from({ length: pages }, () => step)].join("\n");
}

export async function configureHistory(
  url: string,
  enabled: boolean,
  publicEnabled: boolean,
  reviewReference: string,
) {
  if (publicEnabled && !enabled) throw new Error("Public history requires enabled history");
  if (
    enabled &&
    (!reviewReference.trim() ||
      reviewReference.length > 256 ||
      /[\u0000-\u001f\u007f]/.test(reviewReference))
  )
    throw new Error("History activation needs its disclosed policy and risk-review reference");
  await psql(
    url,
    `SELECT app_tracking.configure_history_v1(${enabled},${publicEnabled},${quote(reviewReference)})`,
  );
}

export async function runHistoryMaintenance(
  url: string,
  maxPages = 300,
  query: HistoryQuery = psql,
) {
  if (!Number.isInteger(maxPages) || maxPages < 1 || maxPages > 300)
    throw new Error("Invalid history budget");
  if (
    (await query(
      url,
      "SELECT to_regprocedure('app_tracking.maintain_history_v1()') IS NOT NULL",
    )) !== "t"
  )
    return;
  let pagesUsed = 0;
  while (pagesUsed < maxPages) {
    const batchPages = Math.min(HISTORY_SESSION_PAGES, maxPages - pagesUsed);
    const output = await query(url, historySessionScript(batchPages), {
      timeoutMs: SESSION_TIMEOUT_MS,
    });
    const lines = output ? output.split("\n").filter(Boolean) : [];
    if (lines.length === 0 || lines.length > batchPages)
      throw new Error("Invalid history maintenance result");
    for (const result of lines) {
      if (result === "f") return;
      if (result !== "t") throw new Error("Invalid history maintenance result");
      pagesUsed++;
    }
    if (lines.length < batchPages) throw new Error("Invalid history maintenance result");
  }
  throw new Error("History budget exhausted; committed progress is resumable");
}
