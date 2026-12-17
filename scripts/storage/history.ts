import { psql, quote, type PsqlOptions } from "./psql.ts";
import { booleanSessionScript, pagedTask, type Deadline } from "./paging.ts";

export type HistoryQuery = (url: string, sql: string, options?: PsqlOptions) => Promise<string>;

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

export const HISTORY_MAX_PAGES = 300;

// One page finalizes at most one private or one public period. A period whose
// finalization fails is recorded and retried later with backoff, so it never
// blocks later periods.
export function historyMaintenanceTask(
  url: string,
  maxPages = HISTORY_MAX_PAGES,
  query: HistoryQuery = psql,
) {
  if (!Number.isInteger(maxPages) || maxPages < 1 || maxPages > HISTORY_MAX_PAGES)
    throw new Error("Invalid history budget");
  return pagedTask(
    url,
    {
      procedure: "app_tracking.maintain_history_v1()",
      script: (pages) => booleanSessionScript("app_tracking.maintain_history_v1()", pages),
      more: (line) => {
        if (line === "f") return false;
        if (line !== "t") throw new Error("Invalid history maintenance result");
        return true;
      },
      maxPages,
      invalid: "Invalid history maintenance result",
      exhausted: "History budget exhausted; committed progress is resumable",
    },
    query,
  );
}

export async function runHistoryMaintenance(
  url: string,
  maxPages = HISTORY_MAX_PAGES,
  query: HistoryQuery = psql,
  deadline?: Deadline,
) {
  await historyMaintenanceTask(url, maxPages, query)(deadline);
}
