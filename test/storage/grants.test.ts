import { test } from "node:test";
import assert from "node:assert/strict";
import {
  grantProof,
  grantRuntime,
  LEGACY_PROOF_FUNCTIONS,
  revokeProof,
  RUNTIME_FUNCTIONS,
} from "../../scripts/storage/grant-runtime.ts";
import {
  grantMaintenance,
  MAINTENANCE_FUNCTIONS,
} from "../../scripts/storage/grant-maintenance.ts";

const url = "postgresql://synthetic@localhost/synthetic";

test("grantRuntime revokes v0 functions, enforces table and function allowlists, and grants only v1 runtime functions", async () => {
  const statements: string[] = [];
  await grantRuntime(url, "app_tracking_runtime", async (_url, sql) => {
    statements.push(sql);
    return "";
  });
  assert.equal(statements.length, 1);
  const sql = statements[0]!;
  assert.match(sql, /has_table_privilege/);
  assert.match(sql, /pg_proc p JOIN pg_namespace n/);
  assert.match(sql, /AND p\.oid NOT IN \(/);
  assert.match(sql, /REVOKE EXECUTE ON FUNCTION[\s\S]*app_tracking\.register_installation\(/);
  assert.match(sql, /REVOKE EXECUTE ON FUNCTION[\s\S]*app_tracking\.accept_batch\(/);
  assert.match(sql, /REVOKE EXECUTE ON FUNCTION[\s\S]*app_tracking\.revoke_installation\(/);
  const grantClause = sql.slice(sql.indexOf("GRANT EXECUTE ON FUNCTION"));
  for (const fn of LEGACY_PROOF_FUNCTIONS) {
    assert.ok(!grantClause.includes(fn), `runtime must not be granted ${fn}`);
  }
  for (const fn of RUNTIME_FUNCTIONS) {
    assert.ok(grantClause.includes(fn), `runtime must be granted ${fn}`);
  }
  for (const forbidden of [
    "maintain_v1",
    "maintain_events_v1",
    "maintain_service_requests_v1",
    "maintain_history_v1",
    "maintain_profiles_v1",
    "operations_health_v1",
    "configure_history_v1",
    "configure_profiles_v1",
    "admin_usage_v1",
  ]) {
    assert.ok(!grantClause.includes(forbidden), `runtime must not include ${forbidden}`);
  }
});

test("grantProof temporarily adds v0 proof functions and revokeProof removes them", async () => {
  const calls: string[] = [];
  const query = async (_url: string, sql: string) => {
    calls.push(sql);
    return "";
  };
  await grantProof(url, "app_tracking_proof", query);
  assert.equal(calls.length, 2);
  assert.match(calls[1]!, /^GRANT EXECUTE ON FUNCTION .*register_installation\(/);
  await revokeProof(url, "app_tracking_proof", query);
  assert.equal(calls.length, 3);
  assert.match(calls[2]!, /REVOKE EXECUTE ON FUNCTION[\s\S]*register_installation\(/);
});

test("grantMaintenance grants only bounded maintenance and operations functions with strict role checks", async () => {
  const statements: string[] = [];
  await grantMaintenance(url, "app_tracking_maintenance", async (_url, sql) => {
    statements.push(sql);
    return "";
  });
  assert.equal(statements.length, 1);
  const sql = statements[0]!;
  assert.match(sql, /maintenance_role_must_be_unprivileged/);
  assert.match(sql, /has_table_privilege/);
  assert.match(sql, /AND p\.oid NOT IN \(/);
  const grantClause = sql.slice(sql.indexOf("GRANT EXECUTE ON FUNCTION"));
  for (const fn of MAINTENANCE_FUNCTIONS) {
    assert.ok(grantClause.includes(fn), `maintenance must be granted ${fn}`);
  }
  for (const forbidden of [
    "accept_batch_v1",
    "accept_events_v1",
    "configure_history_v1",
    "configure_profiles_v1",
    "admin_usage_v1",
    "admin_events_v1",
  ]) {
    assert.ok(!grantClause.includes(forbidden), `maintenance must not include ${forbidden}`);
  }
});

test("grant helpers reject invalid role identifiers before issuing SQL", async () => {
  let called = false;
  const query = async () => {
    called = true;
    return "";
  };
  await assert.rejects(grantRuntime(url, "Bad-Role!", query), /Invalid runtime role/);
  await assert.rejects(grantMaintenance(url, "Bad-Role!", query), /Invalid maintenance role/);
  assert.equal(called, false);
});
