// Read-only watchdog for the hourly scheduled workflows. Retention and
// operations each check the other, so a schedule that GitHub stops running,
// disables, or silently drops fails a job that still runs. A shared guard
// fails early before GitHub's 60-day inactivity rule disables both at once.

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
/** Matches the retention freshness threshold in check-operations.ts. */
export const MAX_RUN_AGE_MS = 3 * HOUR;
/** GitHub disables schedules in public repositories after 60 inactive days. */
export const MAX_INACTIVE_MS = 50 * DAY;
const workflowFile = /^[a-z0-9-]+\.yml$/;

export interface ReadApi {
  get<T>(path: string): Promise<T>;
}

interface Workflow {
  state: string;
}

interface WorkflowRuns {
  workflow_runs: { created_at: string }[];
}

interface Commit {
  commit: { committer: { date: string } | null };
}

function age(now: number, timestamp: string | undefined): number {
  const time = timestamp ? Date.parse(timestamp) : Number.NaN;
  return Number.isFinite(time) ? now - time : Number.POSITIVE_INFINITY;
}

/** Returns static, public-safe problem descriptions; empty means healthy. */
export async function checkSchedules(
  api: ReadApi,
  workflows: string[],
  branch: string,
  now: number,
): Promise<string[]> {
  const problems: string[] = [];
  for (const file of workflows) {
    if (!workflowFile.test(file)) throw new Error("Invalid workflow file name");
    const { state } = await api.get<Workflow>(`actions/workflows/${file}`);
    if (state !== "active") problems.push(`${file} is not active (state: ${state}).`);
    const { workflow_runs: runs } = await api.get<WorkflowRuns>(
      `actions/workflows/${file}/runs?event=schedule&per_page=1`,
    );
    if (age(now, runs[0]?.created_at) > MAX_RUN_AGE_MS)
      problems.push(`${file} has no scheduled run in the last three hours.`);
  }

  const [latest] = await api.get<Commit[]>(
    `commits?${new URLSearchParams({ sha: branch, per_page: "1" })}`,
  );
  if (age(now, latest?.commit.committer?.date) > MAX_INACTIVE_MS)
    problems.push(
      `${branch} has no commit in 50 days; GitHub disables scheduled workflows after 60 inactive days. Merge a change to ${branch} to keep the schedules running.`,
    );
  return problems;
}

async function main(): Promise<void> {
  const { GITHUB_API_URL, GITHUB_REPOSITORY, GITHUB_TOKEN, SCHEDULE_BRANCH } = process.env;
  if (
    !GITHUB_API_URL ||
    !GITHUB_REPOSITORY ||
    !/^[a-zA-Z0-9_.-]+\/[a-zA-Z0-9_.-]+$/.test(GITHUB_REPOSITORY) ||
    !GITHUB_TOKEN
  )
    throw new Error("Missing GitHub Actions environment");
  const workflows = process.argv.slice(2);
  if (!workflows.length) throw new Error("Name at least one workflow file to watch");

  const base = `${GITHUB_API_URL}/repos/${GITHUB_REPOSITORY}/`;
  const problems = await checkSchedules(
    {
      async get<T>(path: string): Promise<T> {
        const response = await fetch(base + path, {
          redirect: "error",
          signal: AbortSignal.timeout(10_000),
          headers: {
            Accept: "application/vnd.github+json",
            Authorization: `Bearer ${GITHUB_TOKEN}`,
          },
        });
        if (!response.ok) throw new Error(`GitHub lookup failed with HTTP ${response.status}`);
        return (await response.json()) as T;
      },
    },
    workflows,
    SCHEDULE_BRANCH || "main",
    Date.now(),
  );
  for (const problem of problems) console.error(problem);
  if (problems.length) {
    console.error("Scheduled maintenance is at risk. See docs/operations.md#schedule-health.");
    process.exitCode = 1;
  } else console.log(JSON.stringify({ schedules_healthy: true, watched: workflows }));
}

if (import.meta.main) await main();
