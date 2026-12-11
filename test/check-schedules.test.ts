import assert from "node:assert/strict";
import { test } from "node:test";
import { checkSchedules, type ReadApi } from "../scripts/ci/check-schedules.ts";

const NOW = Date.parse("2026-12-11T12:00:00Z");
const HOUR = 3_600_000;
const iso = (ms: number) => new Date(ms).toISOString();

function github(
  options: {
    state?: string;
    lastRun?: number | null;
    lastCommit?: number;
  } = {},
): ReadApi & { paths: string[] } {
  const paths: string[] = [];
  return {
    paths,
    async get<T>(path: string) {
      paths.push(path);
      if (path === "actions/workflows/retention.yml")
        return { state: options.state ?? "active" } as T;
      if (path === "actions/workflows/retention.yml/runs?event=schedule&per_page=1") {
        const run = options.lastRun === undefined ? NOW - HOUR : options.lastRun;
        return { workflow_runs: run === null ? [] : [{ created_at: iso(run) }] } as T;
      }
      if (path === "commits?sha=main&per_page=1")
        return [
          { commit: { committer: { date: iso(options.lastCommit ?? NOW - 5 * 24 * HOUR) } } },
        ] as T;
      assert.fail(`unexpected lookup for ${path}`);
    },
  };
}

test("passes when the watched schedule ran recently and main is active", async () => {
  const api = github();
  assert.deepEqual(await checkSchedules(api, ["retention.yml"], "main", NOW), []);
  assert.equal(api.paths.length, 3);
});

test("fails when GitHub stopped or dropped scheduled runs", async () => {
  const [stale] = await checkSchedules(
    github({ lastRun: NOW - 4 * HOUR }),
    ["retention.yml"],
    "main",
    NOW,
  );
  assert.match(stale!, /retention\.yml has no scheduled run/);
  const [missing] = await checkSchedules(github({ lastRun: null }), ["retention.yml"], "main", NOW);
  assert.match(missing!, /retention\.yml has no scheduled run/);
});

test("fails when the watched workflow is disabled", async () => {
  for (const state of ["disabled_inactivity", "disabled_manually"]) {
    const problems = await checkSchedules(github({ state }), ["retention.yml"], "main", NOW);
    assert.deepEqual(problems, [`retention.yml is not active (state: ${state}).`]);
  }
});

test("warns well before the 60-day inactivity rule disables schedules", async () => {
  const healthy = github({ lastCommit: NOW - 49 * 24 * HOUR });
  assert.deepEqual(await checkSchedules(healthy, ["retention.yml"], "main", NOW), []);
  const [problem] = await checkSchedules(
    github({ lastCommit: NOW - 51 * 24 * HOUR }),
    ["retention.yml"],
    "main",
    NOW,
  );
  assert.match(problem!, /main has no commit in 50 days/);
});

test("rejects workflow names that could alter the API path", async () => {
  await assert.rejects(checkSchedules(github(), ["../pulls"], "main", NOW), /Invalid workflow/);
});
