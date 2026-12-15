import assert from "node:assert/strict";
import { psql } from "../../scripts/storage/psql.ts";
import {
  checkedServiceRequests,
  type ServiceRequestResult,
} from "../../src/reporting/service-requests.ts";
import { withServicePairLock } from "./lock.ts";

// Every counter mutation is rolled back, including when the test fails. No
// synthetic request is added to a real service-demand series by running this.
export async function serviceMetricsIntegration(admin: string, runtime: string, reporter: string) {
  const owner = process.env.MIGRATION_OWNER_ROLE ?? "postgres";
  if (!/^[a-z][a-z0-9_]{0,62}$/.test(owner)) throw new Error("Invalid owner");
  const lines = (
    await psql(
      admin,
      `BEGIN; SET LOCAL ROLE "${owner}";
    SELECT app_tracking.admin_service_requests_v1(CURRENT_DATE,CURRENT_DATE+1,'dalo');
    SELECT app_tracking.count_version_request_v1('dalo','npm','stable',200);
    SELECT app_tracking.count_version_request_v1('dalo','npm','stable',200);
    SELECT app_tracking.count_version_request_v1('private','private-path','stable',200);
    SELECT app_tracking.admin_service_requests_v1(CURRENT_DATE,CURRENT_DATE+1,'dalo');
    INSERT INTO app_tracking.service_requests_v1 VALUES('1900-01-01','dalo','npm','stable',200,1);
    SELECT app_tracking.maintain_service_requests_v1(1000);
    SELECT app_tracking.admin_service_requests_v1('1900-01-01','1900-01-02','all');
    ROLLBACK;`,
    )
  ).split("\n");
  const before = JSON.parse(lines[0]!) as ServiceRequestResult;
  const after = JSON.parse(lines[4]!) as ServiceRequestResult;
  const sum = (value: ServiceRequestResult) =>
    value.rows.reduce((n, row) => n + BigInt(row.count), 0n);
  assert.equal(sum(after) - sum(before), 2n);
  assert.equal(JSON.parse(lines[1]!).status, "counted");
  assert.equal(JSON.parse(lines[2]!).status, "counted");
  assert.equal(JSON.parse(lines[3]!).error, "invalid_request");
  assert.ok(Number(lines[5]) >= 1);
  assert.equal(JSON.parse(lines[6]!).error, "outside_retention");
  checkedServiceRequests(after, { ...after.period, tool: "dalo" });
  assert.equal(
    JSON.parse(
      await psql(
        runtime,
        `BEGIN;
    SELECT app_tracking.count_tool_service_request_v1('dalo','npm','stable',200,'1.4.2','macos/15.5',false,24,repeat('ab',32));
    ROLLBACK;`,
      ),
    ).status,
    "counted",
  );
  // Legacy Palamedes write function stays functional during rollout/rollback.
  assert.equal(
    JSON.parse(
      await psql(
        runtime,
        `BEGIN;
    SELECT app_tracking.count_palamedes_version_request_v1('npm','stable',304,'2.1.1'); ROLLBACK;`,
      ),
    ).status,
    "counted",
  );
  await assert.rejects(
    psql(
      runtime,
      "SELECT app_tracking.admin_service_requests_v1(CURRENT_DATE,CURRENT_DATE+1,'all')",
    ),
  );
  await assert.rejects(
    psql(
      reporter,
      "SELECT app_tracking.count_tool_service_request_v1('dalo','npm','stable',200,'1.4.2','macos/15.5',false,NULL,NULL)",
    ),
  );
  for (const url of [runtime, reporter]) {
    for (const table of [
      "service_requests_v1",
      "tool_version_requests_v1",
      "tool_platform_requests_v1",
      "tool_context_requests_v1",
      "tool_repository_devices_v1",
    ]) {
      await assert.rejects(psql(url, `SELECT * FROM app_tracking.${table} LIMIT 1`));
    }
  }

  // Exercise generalized per-tool breakdowns, caps, isolation between tools, and cleanup.
  const generalized = (
    await psql(
      admin,
      `BEGIN; SET LOCAL ROLE "${owner}";
    SELECT app_tracking.admin_service_requests_v1(CURRENT_DATE,CURRENT_DATE+1,'dalo');
    SELECT app_tracking.count_tool_service_request_v1('dalo','npm','stable',200,'1.4.2','macos/15.5',false,24,repeat('ab',32));
    SELECT app_tracking.count_tool_service_request_v1('dalo','github','stable',304,'1.4.2','macos/15.5',true,NULL,repeat('bc',32));
    SELECT app_tracking.count_tool_service_request_v1('palamedes','github','stable',200,'2.1.1','linux-ubuntu/24.4',false,24,repeat('ab',32));
    SELECT app_tracking.count_tool_service_request_v1('private','npm','stable',200,'1.0.0','macos/15.5',false,NULL,NULL);
    SELECT app_tracking.count_tool_service_request_v1('dalo','npm','stable',200,'1.4.2+private','macos/15.5',false,NULL,NULL);
    SELECT app_tracking.count_tool_service_request_v1('dalo','npm','stable',200,'1.4.2','linux-private/24.4',false,NULL,NULL);
    SELECT app_tracking.count_tool_service_request_v1('dalo','npm','stable',200,'1.4.2','macos/15.5',true,1000,NULL);
    SELECT app_tracking.admin_service_requests_v1(CURRENT_DATE,CURRENT_DATE+1,'dalo');
    SELECT app_tracking.admin_service_requests_v1(CURRENT_DATE,CURRENT_DATE+1,'all');
    INSERT INTO app_tracking.tool_version_requests_v1 VALUES('dalo','1900-01-01','1.0.0',1);
    INSERT INTO app_tracking.tool_platform_requests_v1 VALUES('dalo','1900-01-01','macos/15.5',1);
    INSERT INTO app_tracking.tool_context_requests_v1 VALUES('dalo','1900-01-01','ci/yes',1);
    INSERT INTO app_tracking.tool_repository_devices_v1 VALUES('dalo',CURRENT_DATE-30,decode(repeat('ff',32),'hex'));
    SELECT app_tracking.maintain_service_requests_v1(1000);
    SELECT count(*) FROM app_tracking.tool_version_requests_v1 WHERE day='1900-01-01';
    SELECT count(*) FROM app_tracking.tool_platform_requests_v1 WHERE day='1900-01-01';
    SELECT count(*) FROM app_tracking.tool_context_requests_v1 WHERE day='1900-01-01';
    SELECT count(*) FROM app_tracking.tool_repository_devices_v1 WHERE day=CURRENT_DATE-30;
    SELECT count(app_tracking.count_tool_service_request_v1('ardo','github','stable',200,'99.0.'||n,'macos/1234.'||n,false,NULL,NULL))
      FROM generate_series(1,130) n;
    SELECT count(*) FROM app_tracking.tool_version_requests_v1 WHERE tool_id='ardo' AND day=CURRENT_DATE;
    SELECT count(*) FROM app_tracking.tool_platform_requests_v1 WHERE tool_id='ardo' AND day=CURRENT_DATE;
    INSERT INTO app_tracking.tool_repository_devices_v1
      SELECT 'ardo',CURRENT_DATE,decode(lpad(to_hex(n),64,'0'),'hex') FROM generate_series(1,4096) AS n;
    SELECT app_tracking.count_tool_service_request_v1('ardo','github','stable',200,'1.0.0','macos/15.5',false,NULL,repeat('cd',32));
    SELECT count(*) FROM app_tracking.tool_repository_devices_v1 WHERE tool_id='ardo' AND day=CURRENT_DATE;
    ROLLBACK;`,
    )
  ).split("\n");

  const daloBefore = JSON.parse(generalized[0]!) as ServiceRequestResult;
  const daloAfter = JSON.parse(generalized[8]!) as ServiceRequestResult;
  const allAfter = JSON.parse(generalized[9]!) as ServiceRequestResult;
  assert.equal(sum(daloAfter) - sum(daloBefore), 2n);
  const versionCount = (data: ServiceRequestResult, tool: string, version: string) =>
    BigInt(
      data.versions?.find((row) => row.tool_id === tool && row.version === version)?.count ?? 0,
    );
  const platformCount = (data: ServiceRequestResult, label: string) =>
    BigInt(data.platforms?.find((row) => row.platform === label)?.count ?? 0);
  const contextCount = (data: ServiceRequestResult, label: string) =>
    BigInt(data.context?.find((row) => row.context === label)?.count ?? 0);
  const pairCount = (data: ServiceRequestResult, tool: string) =>
    BigInt(data.repository_devices?.find((row) => row.tool_id === tool)?.count ?? 0);

  assert.equal(
    versionCount(daloAfter, "dalo", "1.4.2") - versionCount(daloBefore, "dalo", "1.4.2"),
    2n,
  );
  assert.equal(
    platformCount(daloAfter, "macos/15.5") - platformCount(daloBefore, "macos/15.5"),
    2n,
  );
  assert.equal(contextCount(daloAfter, "ci/no") - contextCount(daloBefore, "ci/no"), 1n);
  assert.equal(contextCount(daloAfter, "ci/yes") - contextCount(daloBefore, "ci/yes"), 1n);
  assert.equal(contextCount(daloAfter, "nodejs/24") - contextCount(daloBefore, "nodejs/24"), 1n);
  assert.equal(pairCount(daloAfter, "dalo") - pairCount(daloBefore, "dalo"), 2n);
  assert.equal(versionCount(daloAfter, "palamedes", "2.1.1"), 0n);
  assert.ok(versionCount(allAfter, "palamedes", "2.1.1") >= 1n);
  assert.ok(pairCount(allAfter, "palamedes") >= 1n);
  for (let i = 4; i <= 7; i++) assert.equal(JSON.parse(generalized[i]!).error, "invalid_request");
  checkedServiceRequests(daloAfter, { ...daloAfter.period, tool: "dalo" });
  checkedServiceRequests(allAfter, { ...allAfter.period, tool: "all" });
  assert.equal(generalized[11], "0");
  assert.equal(generalized[12], "0");
  assert.equal(generalized[13], "0");
  assert.equal(generalized[14], "0");
  assert.equal(generalized[16], "128");
  assert.equal(generalized[17], "128");
  assert.equal(JSON.parse(generalized[18]!).status, "counted");
  assert.equal(generalized[19], "4096");

  // Reject implausible versions before they can consume daily version buckets (#181).
  const implausible = (
    await psql(
      admin,
      `BEGIN; SET LOCAL ROLE "${owner}";
      SELECT app_tracking.count_tool_service_request_v1('dalo','npm','stable',200,'0.0.0','macos/15.5',false,NULL,NULL);
      SELECT app_tracking.count_tool_service_request_v1('dalo','npm','stable',200,'100.0.0','macos/15.5',false,NULL,NULL);
      SELECT app_tracking.count_tool_service_request_v1('dalo','npm','stable',200,'1234.0.1','macos/15.5',false,NULL,NULL);
      SELECT app_tracking.count_tool_service_request_v1('dalo','npm','stable',200,'1.100.0','macos/15.5',false,NULL,NULL);
      SELECT app_tracking.count_tool_service_request_v1('dalo','npm','stable',200,'1.0.1000','macos/15.5',false,NULL,NULL);
      ROLLBACK;`,
    )
  ).split("\n");
  for (const line of implausible) assert.equal(JSON.parse(line).error, "invalid_request");

  // Breakdown lock contention must not roll back the base route count, and existing
  // repository-device pairs must bypass the per-tool lock via EXISTS (#181).
  await withServicePairLock(admin, "ardo", async () => {
    const isolated = (
      await psql(
        admin,
        `BEGIN; SET LOCAL ROLE "${owner}"; SET LOCAL lock_timeout='50ms';
        SELECT app_tracking.admin_service_requests_v1(CURRENT_DATE,CURRENT_DATE+1,'ardo');
        SELECT app_tracking.count_tool_service_request_v1('ardo','github','stable',200,'1.2.3','macos/15.5',false,NULL,repeat('de',32));
        SELECT app_tracking.admin_service_requests_v1(CURRENT_DATE,CURRENT_DATE+1,'ardo');
        SELECT count(*) FROM app_tracking.tool_repository_devices_v1 WHERE tool_id='ardo' AND day=CURRENT_DATE AND pair_hash=decode(repeat('de',32),'hex');
        INSERT INTO app_tracking.tool_repository_devices_v1 VALUES('ardo',CURRENT_DATE,decode(repeat('ef',32),'hex')) ON CONFLICT DO NOTHING;
        SELECT app_tracking.count_tool_service_request_v1('ardo','github','stable',200,'1.2.3','macos/15.5',false,NULL,repeat('ef',32));
        ROLLBACK;`,
      )
    ).split("\n");
    const ardoBefore = JSON.parse(isolated[0]!) as ServiceRequestResult;
    assert.equal(JSON.parse(isolated[1]!).status, "counted");
    const ardoAfter = JSON.parse(isolated[2]!) as ServiceRequestResult;
    assert.equal(sum(ardoAfter) - sum(ardoBefore), 1n);
    assert.equal(isolated[3], "0");
    assert.equal(JSON.parse(isolated[4]!).status, "counted");
  });

  const reported = JSON.parse(
    await psql(
      reporter,
      "SELECT app_tracking.admin_service_requests_v1(CURRENT_DATE,CURRENT_DATE+1,'all')",
    ),
  ) as ServiceRequestResult;
  checkedServiceRequests(reported, { ...reported.period, tool: "all" });
  await assert.rejects(
    psql(
      admin,
      `BEGIN; SET LOCAL ROLE "${owner}";
    INSERT INTO app_tracking.event_catalog_v1 VALUES('test-invalid-baseline',
      '{"basic":{"collection":"opt_out","dimensions":{},"system":"full"}}'); ROLLBACK;`,
    ),
  );
  return {
    status: "passed",
    checks: 52,
    scope: "transaction-rolled-back generalized service aggregates and actual role boundaries",
  };
}
