import { test } from "node:test";
import assert from "node:assert/strict";
import {
  MAINTENANCE_SESSION_PAGES,
  RetentionError,
  runMaintenance,
  runRetention,
  type Query,
} from "../../scripts/storage/maintenance.ts";
import { TimeSliceExhausted } from "../../scripts/storage/paging.ts";

// Scripted fake for batched psql maintenance scripts; no database involved.
type Subsystem = "history" | "events" | "service_statistics" | "legacy" | "profiles";
const functions: Record<Subsystem, string> = {
  history: "maintain_history_v1",
  events: "maintain_events_v1",
  service_statistics: "maintain_service_requests_v1",
  legacy: "maintain_v1",
  profiles: "maintain_profiles_v1",
};

interface SubsystemConfig {
  mode?: "done" | "fail" | "endless" | "pages";
  pages?: number;
  busyAtPages?: readonly number[];
  perPage?: {
    usage_deleted?: number;
    receipts_deleted?: number;
    quotas_deleted?: number;
    installations_expired?: number;
    tombstones_deleted?: number;
  };
}

function fakeDatabase(config: Partial<Record<Subsystem, SubsystemConfig>> = {}) {
  const calls: Record<Subsystem, number> = {
    history: 0,
    events: 0,
    service_statistics: 0,
    legacy: 0,
    profiles: 0,
  };
  const sessions: Record<Subsystem, number> = {
    history: 0,
    events: 0,
    service_statistics: 0,
    legacy: 0,
    profiles: 0,
  };
  const remaining: Record<Subsystem, number> = {
    history: config.history?.pages ?? 0,
    events: config.events?.pages ?? 0,
    service_statistics: config.service_statistics?.pages ?? 0,
    legacy: config.legacy?.pages ?? 0,
    profiles: config.profiles?.pages ?? 0,
  };
  const busyQueue: Record<Subsystem, Set<number>> = {
    history: new Set(config.history?.busyAtPages ?? []),
    events: new Set(config.events?.busyAtPages ?? []),
    service_statistics: new Set(config.service_statistics?.busyAtPages ?? []),
    legacy: new Set(config.legacy?.busyAtPages ?? []),
    profiles: new Set(config.profiles?.busyAtPages ?? []),
  };
  const attempts: Record<Subsystem, number> = {
    history: 0,
    events: 0,
    service_statistics: 0,
    legacy: 0,
    profiles: 0,
  };

  const query: Query = async (_url, sql) => {
    if (sql.includes("to_regprocedure")) return "t";
    const subsystem = (Object.keys(functions) as Subsystem[]).find((name) =>
      sql.includes(`app_tracking.${functions[name]}(`),
    );
    assert.ok(subsystem, "unexpected statement");
    sessions[subsystem]++;
    const fnCall = `app_tracking.${functions[subsystem]}(`;
    const batchPages = sql.split(fnCall).length - 1;
    assert.ok(batchPages >= 1 && batchPages <= MAINTENANCE_SESSION_PAGES);

    const spec = config[subsystem] ?? { mode: "done" };
    const mode = spec.mode ?? (spec.pages !== undefined ? "pages" : "done");
    if (mode === "fail") {
      calls[subsystem]++;
      throw new Error("Database operation failed (57014)");
    }

    const lines: string[] = [];
    for (let i = 0; i < batchPages; i++) {
      attempts[subsystem]++;
      if (subsystem === "legacy" && busyQueue.legacy.has(attempts.legacy)) {
        busyQueue.legacy.delete(attempts.legacy);
        lines.push("true,true,,,,,");
        break;
      }
      calls[subsystem]++;
      let more: boolean;
      if (mode === "endless") {
        more = true;
      } else if (mode === "pages") {
        if (subsystem === "legacy") {
          remaining.legacy--;
          more = remaining.legacy > 0;
        } else {
          more = remaining[subsystem] > 0;
          if (more) remaining[subsystem]--;
        }
      } else {
        more = false;
      }

      switch (subsystem) {
        case "history":
        case "profiles":
          lines.push(more ? "t" : "f");
          break;
        case "events":
        case "service_statistics":
          lines.push(more ? "1" : "0");
          break;
        case "legacy": {
          const perPage = spec.perPage ?? {};
          lines.push(
            [
              String(more),
              "false",
              String(perPage.usage_deleted ?? 0),
              String(perPage.receipts_deleted ?? 0),
              String(perPage.quotas_deleted ?? 0),
              String(perPage.installations_expired ?? 0),
              String(perPage.tombstones_deleted ?? 0),
            ].join(","),
          );
          break;
        }
      }
      if (!more) break;
    }
    return lines.join("\n");
  };
  return { query, calls, sessions };
}

const url = "postgresql://synthetic@localhost/synthetic";

test("retention runs every subsystem when all succeed", async () => {
  const { query, calls, sessions } = fakeDatabase();
  await runRetention(url, query, []);
  for (const count of Object.values(calls)) assert.equal(count, 1);
  for (const count of Object.values(sessions)) assert.equal(count, 1);
});

test("an event maintenance failure does not skip legacy or profile cleanup", async () => {
  const { query, calls } = fakeDatabase({ events: { mode: "fail" } });
  await assert.rejects(runRetention(url, query, []), (error) => {
    assert.ok(error instanceof RetentionError);
    assert.deepEqual(error.subsystems, ["events"]);
    return true;
  });
  assert.equal(calls.service_statistics, 1);
  assert.equal(calls.legacy, 1);
  assert.equal(calls.profiles, 1);
});

test("retention reports every failed or exhausted subsystem", async () => {
  const { query, calls, sessions } = fakeDatabase({
    history: { mode: "fail" },
    events: { mode: "endless" },
    service_statistics: { mode: "fail" },
    legacy: { mode: "fail" },
    profiles: { mode: "endless" },
  });
  await assert.rejects(runRetention(url, query, []), (error) => {
    assert.ok(error instanceof RetentionError);
    assert.deepEqual(error.subsystems, [
      "history",
      "events",
      "service_statistics",
      "legacy",
      "profiles",
    ]);
    assert.equal(error.errors.length, 5);
    return true;
  });
  assert.equal(calls.profiles, 100);
  assert.equal(sessions.profiles, Math.ceil(100 / MAINTENANCE_SESSION_PAGES));
});

test("an exhausted event budget still lets legacy maintenance complete", async () => {
  const { query, calls, sessions } = fakeDatabase({ events: { mode: "endless" } });
  await assert.rejects(runMaintenance(url, 3, 1000, [], query), (error) => {
    assert.ok(error instanceof RetentionError);
    assert.deepEqual(error.subsystems, ["events"]);
    return true;
  });
  assert.equal(calls.events, 3);
  assert.equal(sessions.events, 1);
  assert.equal(calls.service_statistics, 1);
  assert.equal(calls.legacy, 1);
});

test("multi-page maintenance batches pages per psql session and aggregates legacy totals", async () => {
  const { query, calls, sessions } = fakeDatabase({
    events: { mode: "pages", pages: 45 },
    service_statistics: { mode: "pages", pages: 21 },
    legacy: {
      mode: "pages",
      pages: 45,
      perPage: { quotas_deleted: 10, usage_deleted: 2 },
    },
  });
  const totals = await runMaintenance(url, 100, 1000, [], query);
  assert.equal(totals.complete, true);
  assert.equal(totals.pages, 45);
  assert.equal(totals.quotas_deleted, 450);
  assert.equal(totals.usage_deleted, 90);
  // 45 non-empty pages + 1 terminating zero page = 46 pages -> 3 sessions at 20/session.
  assert.equal(calls.events, 46);
  assert.equal(sessions.events, 3);
  assert.equal(calls.service_statistics, 22);
  assert.equal(sessions.service_statistics, 2);
  assert.equal(calls.legacy, 45);
  assert.equal(sessions.legacy, 3);
});

test("busy legacy pages retry mid-session without consuming page budget", async () => {
  const { query, calls, sessions } = fakeDatabase({
    legacy: {
      mode: "pages",
      pages: 3,
      busyAtPages: [2],
      perPage: { quotas_deleted: 5 },
    },
  });
  const totals = await runMaintenance(url, 3, 1000, [1, 1], query);
  assert.equal(totals.complete, true);
  assert.equal(totals.pages, 3);
  assert.equal(totals.quotas_deleted, 15);
  assert.equal(calls.legacy, 3);
  assert.equal(sessions.legacy, 2);
});

test("an invalid budget is rejected before any subsystem runs", async () => {
  const { query, calls } = fakeDatabase();
  await assert.rejects(runMaintenance(url, 0, 1000, [], query), /Invalid maintenance budget/);
  assert.equal(
    Object.values(calls).reduce((sum, count) => sum + count, 0),
    0,
  );
});

// Simulates every page running into its 2.5 s statement timeout.
function slowClock(query: Query) {
  const clock = { now: 0 };
  const timed: Query = async (target, sql, options) => {
    const output = await query(target, sql, options);
    clock.now += 1_000 + output.split("\n").filter(Boolean).length * 2_500;
    if (options?.timeoutMs !== undefined) assert.ok(options.timeoutMs <= 60_000);
    return output;
  };
  return { clock, timed };
}

test("a slow subsystem yields its time slice so every other subsystem still runs", async () => {
  const { query, calls } = fakeDatabase({ events: { mode: "endless" } });
  const { clock, timed } = slowClock(query);
  const budgetMs = 300_000;
  await assert.rejects(
    runRetention(url, timed, [], { budgetMs, now: () => clock.now }),
    (error) => {
      assert.ok(error instanceof RetentionError);
      assert.deepEqual(error.subsystems, ["events"]);
      assert.ok(error.errors[0] instanceof TimeSliceExhausted);
      return true;
    },
  );
  assert.ok(calls.events > 1);
  assert.ok(calls.events < 1000);
  assert.equal(calls.service_statistics, 1);
  assert.equal(calls.legacy, 1);
  assert.equal(calls.profiles, 1);
  // The run ends inside its budget even though events never finished.
  assert.ok(clock.now <= budgetMs, `run took ${clock.now} ms`);
});

test("time left by fast subsystems lets a yielded subsystem finish its backlog", async () => {
  const { query, calls } = fakeDatabase({ events: { pages: 40 } });
  const { clock, timed } = slowClock(query);
  await runRetention(url, timed, [], { budgetMs: 300_000, now: () => clock.now });
  // The first fair share (60 s) covers fewer than 40 slow pages; the second pass finishes them.
  assert.equal(calls.events, 41);
  assert.equal(calls.profiles, 1);
});

test("a subsystem without any time left reports exhaustion instead of overrunning", async () => {
  const { query, calls } = fakeDatabase();
  let now = 0;
  const late: Query = async (target, sql, options) => {
    now += 400_000;
    return query(target, sql, options);
  };
  await assert.rejects(
    runRetention(url, late, [], { budgetMs: 300_000, now: () => now }),
    (error) => {
      assert.ok(error instanceof RetentionError);
      assert.deepEqual(error.subsystems, [
        "history",
        "events",
        "service_statistics",
        "legacy",
        "profiles",
      ]);
      return true;
    },
  );
  for (const count of Object.values(calls)) assert.equal(count, 0);
});
