import { test } from "node:test";
import assert from "node:assert/strict";
import {
  RetentionError,
  runMaintenance,
  runRetention,
  type Query,
} from "../../scripts/storage/maintenance.ts";

// Scripted fake for the fixed maintenance statements; no database involved.
type Subsystem = "history" | "events" | "service_statistics" | "legacy" | "profiles";
const functions: Record<Subsystem, string> = {
  history: "maintain_history_v1",
  events: "maintain_events_v1",
  service_statistics: "maintain_service_requests_v1",
  legacy: "maintain_v1",
  profiles: "maintain_profiles_v1",
};
type Behavior = "done" | "fail" | "endless";

function fakeDatabase(behavior: Partial<Record<Subsystem, Behavior>> = {}) {
  const calls: Record<Subsystem, number> = {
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
    calls[subsystem]++;
    const mode = behavior[subsystem] ?? "done";
    if (mode === "fail") throw new Error("Database operation failed (57014)");
    const more = mode === "endless";
    switch (subsystem) {
      case "history":
      case "profiles":
        return more ? "t" : "f";
      case "events":
      case "service_statistics":
        return more ? "1" : "0";
      case "legacy":
        return JSON.stringify({
          more,
          busy: false,
          usage_deleted: 0,
          receipts_deleted: 0,
          quotas_deleted: 0,
          installations_expired: 0,
          tombstones_deleted: 0,
        });
    }
  };
  return { query, calls };
}

const url = "postgresql://synthetic@localhost/synthetic";

test("retention runs every subsystem when all succeed", async () => {
  const { query, calls } = fakeDatabase();
  await runRetention(url, query, []);
  for (const count of Object.values(calls)) assert.equal(count, 1);
});

test("an event maintenance failure does not skip legacy or profile cleanup", async () => {
  const { query, calls } = fakeDatabase({ events: "fail" });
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
  const { query, calls } = fakeDatabase({
    history: "fail",
    events: "endless",
    service_statistics: "fail",
    legacy: "fail",
    profiles: "endless",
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
});

test("an exhausted event budget still lets legacy maintenance complete", async () => {
  const { query, calls } = fakeDatabase({ events: "endless" });
  await assert.rejects(runMaintenance(url, 3, 1000, [], query), (error) => {
    assert.ok(error instanceof RetentionError);
    assert.deepEqual(error.subsystems, ["events"]);
    return true;
  });
  assert.equal(calls.events, 3);
  assert.equal(calls.service_statistics, 1);
  assert.equal(calls.legacy, 1);
});

test("legacy maintenance returns its totals when every subsystem completes", async () => {
  const { query } = fakeDatabase();
  const totals = await runMaintenance(url, 3, 1000, [], query);
  assert.equal(totals.complete, true);
  assert.equal(totals.pages, 1);
});

test("an invalid budget is rejected before any subsystem runs", async () => {
  const { query, calls } = fakeDatabase();
  await assert.rejects(runMaintenance(url, 0, 1000, [], query), /Invalid maintenance budget/);
  assert.equal(
    Object.values(calls).reduce((sum, count) => sum + count, 0),
    0,
  );
});
