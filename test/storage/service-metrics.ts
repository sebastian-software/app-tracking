import assert from "node:assert/strict";
import { psql, quote } from "../../scripts/storage/psql.ts";
import { createHandler } from "../../src/handler.ts";
import {
  checkedServiceRequests,
  type ServiceRequestResult,
} from "../../src/reporting/service-requests.ts";
import { createServiceMetrics } from "../../src/service-metrics.ts";
import { createStorage } from "../../src/storage/database.ts";
import { metricsDocument, NOW, path, request } from "../helpers.ts";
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
    SELECT app_tracking.count_stale_version_request_v1('dalo','npm','stable',200,null,null,null,null,null);
    SELECT app_tracking.count_stale_version_request_v1('dalo','npm','stable',304,'1.2.3',null,null,null,null);
    SELECT app_tracking.count_stale_version_request_v1('dalo','npm','stable',503,null,null,null,null,null);
    SELECT app_tracking.admin_service_requests_v1(CURRENT_DATE,CURRENT_DATE+1,'dalo');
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
  assert.equal(JSON.parse(lines[9]!).error, "invalid_request");
  const withStale = checkedServiceRequests(JSON.parse(lines[10]!), {
    ...after.period,
    tool: "dalo",
  });
  assert.equal(sum(withStale) - sum(after), 2n);
  for (const status of [200, 304]) {
    const subset = (report: ServiceRequestResult) =>
      BigInt(
        report.rows.find((row) => row.status === status && row.distribution === "npm")
          ?.stale_count ?? "0",
      );
    assert.equal(subset(withStale) - subset(after), 1n);
  }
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

  // Exercise the observer-to-storage path against real PostgreSQL (#245): out-of-bounds
  // client versions route to count_version_request_v1 so base counts increment once without
  // false storage errors, while the valid 99.99.999 upper boundary records breakdowns.
  const emitted: { query: string; params: (string | null)[] }[] = [];
  let writeFailures = 0;
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (_input, init) => {
    emitted.push(JSON.parse(String(init?.body)));
    return Response.json({
      fields: [{ name: "result", dataTypeID: 3802 }],
      rows: [[JSON.stringify({ status: "counted" })]],
      rowCount: 1,
      command: "SELECT",
      rowAsArray: true,
    });
  };
  try {
    const pending: Promise<unknown>[] = [];
    const storage = createStorage(
      "postgresql://synthetic:synthetic@fixture.pg.psdb.cloud/postgres",
    );
    const observer = createServiceMetrics(
      () => storage,
      (work) => {
        pending.push(work);
      },
      () => {
        writeFailures++;
      },
    );
    const handle = createHandler(
      { now: () => NOW, fetch: async () => Response.json(metricsDocument()) },
      observer,
    );
    const requests: Record<string, string>[] = [
      {
        "User-Agent": "Dalo/0.0.0 (macos/15.5; ci=0)",
        "App-Tracking-Repository-Device": "ed".repeat(32),
      },
      { "User-Agent": "Dalo/100.0.0" },
      { "User-Agent": "Dalo/1.100.0 (macos/15.5; ci=1; nodejs/24)" },
      { "User-Agent": "Dalo/1.0.1000" },
      {
        "User-Agent": "Dalo/99.99.999 (macos/15.5; ci=0)",
        "App-Tracking-Repository-Device": "fe".repeat(32),
      },
      { "User-Agent": "Dalo/100.0.0", DNT: "1" },
      { "User-Agent": "Dalo/99.99.999", "Sec-GPC": "1" },
    ];
    for (const headers of requests) {
      assert.equal((await handle(request(path, { headers }))).status, 200);
    }
    await Promise.all(pending);
  } finally {
    globalThis.fetch = originalFetch;
  }
  assert.equal(writeFailures, 0);
  assert.equal(emitted.length, 5);
  const emittedSql = emitted.map(({ query, params }) => {
    if (query === "SELECT app_tracking.count_version_request_v1($1,$2,$3,$4) AS result") {
      const [tool, distribution, channel, status] = params;
      assert.ok(tool && distribution && channel && status && /^[0-9]+$/.test(status));
      return `SELECT app_tracking.count_version_request_v1(${quote(tool)},${quote(distribution)},${quote(channel)},${status});`;
    }
    if (
      query ===
      "SELECT app_tracking.count_tool_service_request_v1($1,$2,$3,$4,$5,$6,$7,$8,$9) AS result"
    ) {
      const [tool, distribution, channel, status, version, platform, ci, nodejs, pair] = params;
      assert.ok(tool && distribution && channel && status && /^[0-9]+$/.test(status));
      assert.ok(ci === null || ci === "true" || ci === "false");
      assert.ok(nodejs === null || /^[0-9]+$/.test(nodejs));
      return `SELECT app_tracking.count_tool_service_request_v1(${quote(tool)},${quote(distribution)},${quote(channel)},${status},${version === null ? "NULL" : quote(version)},${platform === null ? "NULL" : quote(platform)},${ci ?? "NULL"},${nodejs ?? "NULL"},${pair === null ? "NULL" : quote(pair)});`;
    }
    assert.fail(`Unexpected storage query: ${query}`);
  });
  const boundaryLines = (
    await psql(
      admin,
      `BEGIN; SET LOCAL ROLE "${owner}";
      SELECT app_tracking.admin_service_requests_v1(CURRENT_DATE,CURRENT_DATE+1,'dalo');
      ${emittedSql.join("\n      ")}
      SELECT app_tracking.admin_service_requests_v1(CURRENT_DATE,CURRENT_DATE+1,'dalo');
      ROLLBACK;`,
    )
  ).split("\n");
  const boundaryBefore = JSON.parse(boundaryLines[0]!) as ServiceRequestResult;
  for (let i = 1; i <= emitted.length; i++) {
    assert.equal(JSON.parse(boundaryLines[i]!).status, "counted");
  }
  const boundaryAfter = JSON.parse(boundaryLines[emitted.length + 1]!) as ServiceRequestResult;
  assert.equal(sum(boundaryAfter) - sum(boundaryBefore), 5n);
  assert.equal(
    versionCount(boundaryAfter, "dalo", "99.99.999") -
      versionCount(boundaryBefore, "dalo", "99.99.999"),
    1n,
  );
  for (const outOfBounds of ["0.0.0", "100.0.0", "1.100.0", "1.0.1000"]) {
    assert.equal(versionCount(boundaryAfter, "dalo", outOfBounds), 0n);
  }
  assert.equal(
    platformCount(boundaryAfter, "macos/15.5") - platformCount(boundaryBefore, "macos/15.5"),
    1n,
  );
  assert.equal(contextCount(boundaryAfter, "ci/no") - contextCount(boundaryBefore, "ci/no"), 1n);
  assert.equal(contextCount(boundaryAfter, "ci/yes") - contextCount(boundaryBefore, "ci/yes"), 0n);
  assert.equal(
    contextCount(boundaryAfter, "nodejs/24") - contextCount(boundaryBefore, "nodejs/24"),
    0n,
  );
  assert.equal(pairCount(boundaryAfter, "dalo") - pairCount(boundaryBefore, "dalo"), 1n);
  checkedServiceRequests(boundaryAfter, { ...boundaryAfter.period, tool: "dalo" });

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
    checks: 69,
    scope: "transaction-rolled-back generalized service aggregates and actual role boundaries",
  };
}
