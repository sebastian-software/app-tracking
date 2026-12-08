import assert from "node:assert/strict";
import { psql } from "../../scripts/storage/psql.ts";
import {
  checkedServiceRequests,
  type ServiceRequestResult,
} from "../../src/reporting/service-requests.ts";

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
    SELECT app_tracking.count_version_request_v1('palamedes','npm','stable',304); ROLLBACK;`,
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
    psql(reporter, "SELECT app_tracking.count_version_request_v1('dalo','npm','stable',200)"),
  );
  // Check runtime writes, aggregate counts across routes and statuses, cleanup, and the per-day cap.
  const runtimeWrite = await psql(
    runtime,
    `BEGIN;
    SELECT app_tracking.count_palamedes_version_request_v1('npm','stable',304,'2.1.1'); ROLLBACK;`,
  );
  assert.equal(JSON.parse(runtimeWrite).status, "counted");
  const breakdown = (
    await psql(
      admin,
      `BEGIN; SET LOCAL ROLE "${owner}";
    SELECT app_tracking.admin_service_requests_v1(CURRENT_DATE,CURRENT_DATE+1,'palamedes');
    SELECT app_tracking.count_palamedes_version_request_v1('npm','stable',304,'2.1.1');
    SELECT app_tracking.count_palamedes_version_request_v1('github','stable',200,'2.1.1');
    SELECT app_tracking.count_palamedes_version_request_v1('github','stable',503,'2.0.0');
    SELECT app_tracking.admin_service_requests_v1(CURRENT_DATE,CURRENT_DATE+1,'palamedes');
    SELECT app_tracking.admin_service_requests_v1(CURRENT_DATE,CURRENT_DATE+1,'dalo');
    INSERT INTO app_tracking.palamedes_version_requests_v1 VALUES('1900-01-01','2.1.1',1);
    SELECT app_tracking.maintain_service_requests_v1(1000);
    SELECT count(*) FROM app_tracking.palamedes_version_requests_v1 WHERE day='1900-01-01';
    SELECT count(app_tracking.count_palamedes_version_request_v1('github','stable',200,'1234.0.'||n))
      FROM generate_series(1,130) n;
    SELECT count(*) FROM app_tracking.palamedes_version_requests_v1 WHERE day=CURRENT_DATE;
    SELECT app_tracking.count_palamedes_version_request_v1('github','stable',200,'2.0.0+private');
    ROLLBACK;`,
    )
  ).split("\n");
  const priorVersions = JSON.parse(breakdown[0]!) as ServiceRequestResult;
  const updatedVersions = JSON.parse(breakdown[4]!) as ServiceRequestResult;
  const count = (data: ServiceRequestResult, version: string) =>
    BigInt(data.palamedes_versions?.find((row) => row.version === version)?.count ?? 0);
  assert.equal(sum(updatedVersions) - sum(priorVersions), 3n);
  assert.equal(count(updatedVersions, "2.1.1") - count(priorVersions, "2.1.1"), 2n);
  assert.equal(count(updatedVersions, "2.0.0") - count(priorVersions, "2.0.0"), 1n);
  checkedServiceRequests(updatedVersions, { ...updatedVersions.period, tool: "palamedes" });
  assert.deepEqual(JSON.parse(breakdown[5]!).palamedes_versions, []);
  assert.equal(breakdown[7], "0");
  assert.equal(breakdown[9], "128");
  assert.equal(JSON.parse(breakdown[10]!).error, "invalid_request");
  await assert.rejects(
    psql(
      reporter,
      "SELECT app_tracking.count_palamedes_version_request_v1('npm','stable',304,'2.1.1')",
    ),
  );
  for (const url of [runtime, reporter]) {
    await assert.rejects(psql(url, "SELECT * FROM app_tracking.service_requests_v1 LIMIT 1"));
    await assert.rejects(
      psql(url, "SELECT * FROM app_tracking.palamedes_version_requests_v1 LIMIT 1"),
    );
  }
  const platformWrite = await psql(
    runtime,
    `BEGIN;
    SELECT app_tracking.count_palamedes_platform_request_v1('github','stable',200,'2.1.1','windows/10.0.26100');
    ROLLBACK;`,
  );
  assert.equal(JSON.parse(platformWrite).status, "counted");
  const platforms = (
    await psql(
      admin,
      `BEGIN; SET LOCAL ROLE "${owner}";
    SELECT app_tracking.admin_service_requests_v1(CURRENT_DATE,CURRENT_DATE+1,'palamedes');
    SELECT app_tracking.count_palamedes_platform_request_v1('npm','stable',304,'2.1.1','macos/15.5');
    SELECT app_tracking.count_palamedes_platform_request_v1('github','stable',200,'2.0.0','macos/15.5');
    SELECT app_tracking.count_palamedes_platform_request_v1('github','stable',503,'2.1.1','linux-ubuntu/24.4');
    SELECT app_tracking.count_palamedes_platform_request_v1('github','stable',200,'2.0.0','linux-private/24.4');
    SELECT app_tracking.admin_service_requests_v1(CURRENT_DATE,CURRENT_DATE+1,'palamedes');
    SELECT app_tracking.admin_service_requests_v1(CURRENT_DATE,CURRENT_DATE+1,'dalo');
    INSERT INTO app_tracking.palamedes_platform_requests_v1 VALUES('1900-01-01','macos/15.5',1);
    SELECT app_tracking.maintain_service_requests_v1(1000);
    SELECT count(*) FROM app_tracking.palamedes_platform_requests_v1 WHERE day='1900-01-01';
    SELECT count(app_tracking.count_palamedes_platform_request_v1('github','stable',200,'2.1.1','macos/1234.'||n))
      FROM generate_series(1,130) n;
    SELECT count(*) FROM app_tracking.palamedes_platform_requests_v1 WHERE day=CURRENT_DATE;
    ROLLBACK;`,
    )
  ).split("\n");
  const beforePlatforms = JSON.parse(platforms[0]!) as ServiceRequestResult;
  const afterPlatforms = JSON.parse(platforms[5]!) as ServiceRequestResult;
  const platformCount = (data: ServiceRequestResult, label: string) =>
    BigInt(data.palamedes_platforms?.find((row) => row.platform === label)?.count ?? 0);
  assert.equal(sum(afterPlatforms) - sum(beforePlatforms), 3n);
  assert.equal(count(afterPlatforms, "2.1.1") - count(beforePlatforms, "2.1.1"), 2n);
  assert.equal(
    platformCount(afterPlatforms, "macos/15.5") - platformCount(beforePlatforms, "macos/15.5"),
    2n,
  );
  assert.equal(
    platformCount(afterPlatforms, "linux-ubuntu/24.4") -
      platformCount(beforePlatforms, "linux-ubuntu/24.4"),
    1n,
  );
  assert.equal(JSON.parse(platforms[4]!).error, "invalid_request");
  assert.deepEqual(JSON.parse(platforms[6]!).palamedes_platforms, []);
  assert.equal(platforms[8], "0");
  assert.equal(platforms[10], "128");
  checkedServiceRequests(afterPlatforms, { ...afterPlatforms.period, tool: "palamedes" });
  await assert.rejects(
    psql(
      reporter,
      "SELECT app_tracking.count_palamedes_platform_request_v1('github','stable',200,'2.1.1','macos/15.5')",
    ),
  );
  for (const url of [runtime, reporter])
    await assert.rejects(
      psql(url, "SELECT * FROM app_tracking.palamedes_platform_requests_v1 LIMIT 1"),
    );
  const contextWrite = await psql(
    runtime,
    `BEGIN;
    SELECT app_tracking.count_palamedes_context_request_v1('github','stable',200,'2.1.1','windows/10.0.26100',true,24);
    ROLLBACK;`,
  );
  assert.equal(JSON.parse(contextWrite).status, "counted");
  const contexts = (
    await psql(
      admin,
      `BEGIN; SET LOCAL ROLE "${owner}";
    SELECT app_tracking.admin_service_requests_v1(CURRENT_DATE,CURRENT_DATE+1,'palamedes');
    SELECT app_tracking.count_palamedes_context_request_v1('github','stable',200,'2.1.1','macos/15.5',true,24);
    SELECT app_tracking.count_palamedes_context_request_v1('npm','stable',304,'2.1.1','linux-ubuntu/24.4',false,24);
    SELECT app_tracking.count_palamedes_context_request_v1('github','stable',503,'2.1.1','macos/15.5',false,NULL);
    SELECT app_tracking.count_palamedes_platform_request_v1('github','stable',200,'2.1.1','windows/10.0.26100');
    SELECT app_tracking.count_palamedes_context_request_v1('github','stable',200,'2.1.1','macos/15.5',true,1000);
    SELECT app_tracking.admin_service_requests_v1(CURRENT_DATE,CURRENT_DATE+1,'palamedes');
    SELECT app_tracking.admin_service_requests_v1(CURRENT_DATE,CURRENT_DATE+1,'dalo');
    INSERT INTO app_tracking.palamedes_context_requests_v1 VALUES('1900-01-01','ci/yes',1);
    SELECT app_tracking.maintain_service_requests_v1(1000);
    SELECT count(*) FROM app_tracking.palamedes_context_requests_v1 WHERE day='1900-01-01';
    ROLLBACK;`,
    )
  ).split("\n");
  const oldContext = JSON.parse(contexts[0]!) as ServiceRequestResult;
  const newContext = JSON.parse(contexts[6]!) as ServiceRequestResult;
  const contextCount = (data: ServiceRequestResult, label: string) =>
    BigInt(data.palamedes_context?.find((row) => row.context === label)?.count ?? 0);
  assert.equal(sum(newContext) - sum(oldContext), 4n);
  for (const [label, expected] of [
    ["ci/yes", 1n],
    ["ci/no", 2n],
    ["nodejs/24", 2n],
  ] as const)
    assert.equal(contextCount(newContext, label) - contextCount(oldContext, label), expected);
  assert.equal(JSON.parse(contexts[5]!).error, "invalid_request");
  assert.deepEqual(JSON.parse(contexts[7]!).palamedes_context, []);
  assert.equal(contexts[9], "0");
  checkedServiceRequests(newContext, { ...newContext.period, tool: "palamedes" });
  await assert.rejects(
    psql(
      reporter,
      "SELECT app_tracking.count_palamedes_context_request_v1('github','stable',200,'2.1.1','macos/15.5',true,24)",
    ),
  );
  for (const url of [runtime, reporter])
    await assert.rejects(
      psql(url, "SELECT * FROM app_tracking.palamedes_context_requests_v1 LIMIT 1"),
    );
  const writePair = (distribution: "github" | "npm", pair: string) =>
    `SELECT app_tracking.count_palamedes_repository_device_request_v1('${distribution}','stable',200,'2.1.1','macos/15.5',false,NULL,${pair});`;
  const pairs = (
    await psql(
      admin,
      `BEGIN; SET LOCAL ROLE "${owner}";
    INSERT INTO app_tracking.palamedes_repository_devices_v1 VALUES
      (CURRENT_DATE-1,decode(repeat('ab',32),'hex')),
      (CURRENT_DATE-30,decode(repeat('ff',32),'hex'));
    ${writePair("github", "repeat('ab',32)")}
    ${writePair("npm", "repeat('ab',32)")}
    ${writePair("github", "repeat('bc',32)")}
    ${writePair("github", "repeat('XY',32)")}
    SELECT app_tracking.admin_service_requests_v1(CURRENT_DATE-30,CURRENT_DATE+1,'all');
    SELECT app_tracking.admin_service_requests_v1(CURRENT_DATE-30,CURRENT_DATE+1,'dalo');
    INSERT INTO app_tracking.palamedes_repository_devices_v1
      SELECT CURRENT_DATE,decode(lpad(to_hex(n),64,'0'),'hex') FROM generate_series(1,4094) AS n;
    ${writePair("github", "repeat('cd',32)")}
    SELECT count(*) FROM app_tracking.palamedes_repository_devices_v1 WHERE day=CURRENT_DATE;
    SELECT app_tracking.maintain_service_requests_v1(1000);
    SELECT count(*) FROM app_tracking.palamedes_repository_devices_v1 WHERE day=CURRENT_DATE-30;
    ROLLBACK;`,
    )
  ).split("\n");
  assert.deepEqual(
    pairs.slice(0, 4).map((value) => JSON.parse(value).status),
    Array(4).fill("counted"),
  );
  const pairReport = JSON.parse(pairs[4]!) as ServiceRequestResult;
  assert.equal(pairReport.palamedes_repository_devices, "2");
  checkedServiceRequests(pairReport, { ...pairReport.period, tool: "all" });
  assert.equal(JSON.parse(pairs[5]!).palamedes_repository_devices, undefined);
  assert.equal(JSON.parse(pairs[6]!).status, "counted");
  assert.equal(pairs[7], "4096");
  assert.equal(pairs[9], "0");
  assert.equal(
    JSON.parse(await psql(runtime, `BEGIN; ${writePair("github", "repeat('ab',32)")} ROLLBACK;`))
      .status,
    "counted",
  );
  await assert.rejects(psql(reporter, writePair("github", "repeat('ab',32)")));
  for (const url of [runtime, reporter])
    await assert.rejects(
      psql(url, "SELECT * FROM app_tracking.palamedes_repository_devices_v1 LIMIT 1"),
    );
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
    checks: 58,
    scope: "transaction-rolled-back service aggregates and actual role boundaries",
  };
}
