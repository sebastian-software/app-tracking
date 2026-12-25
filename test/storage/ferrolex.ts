import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { readFile } from "node:fs/promises";
import { psql, quote as q } from "../../scripts/storage/psql.ts";
import { canonical, sha256 } from "../../src/telemetry/contract.ts";

// Ferrolex is the first tool with both invocations and downloads in the generic stream.
// All writes, including temporary permission switches, roll back together.
export async function ferrolexIntegration(admin: string) {
  if (!["localhost", "127.0.0.1", "[::1]"].includes(new URL(admin).hostname))
    throw new Error("Ferrolex registration requires a disposable local fixture");
  const owner = process.env.MIGRATION_OWNER_ROLE ?? "postgres";
  if (!/^[a-z][a-z0-9_]{0,62}$/.test(owner)) throw new Error("Invalid fixture owner");
  const scenarios = JSON.parse(await readFile("contracts/ferrolex-events.json", "utf8"));
  const hex = () => randomBytes(32).toString("hex");
  const id = hex(),
    tokenHash = await sha256(hex()),
    profile = hex(),
    at = Date.now(),
    batchId = hex();
  const rows = (events: { metric: string; dimensions: Record<string, string> }[]) =>
    events.map((event) => ({
      day: Math.floor(at / 86400000),
      collection: "opt_in",
      count: 1,
      tool_version: scenarios.version,
      system: { os: "macos", os_version: "26.1", arch: "aarch64", cpu_family: "apple_m4" },
      ...event,
    }));
  const accepted = rows(scenarios.accepted);
  const contentHash = await sha256(
    canonical({
      schema_version: 1,
      tool_id: "ferrolex",
      batch_id: batchId,
      installation_id: id,
      collection: "opt_in",
      mode: "local",
      consented_at: at,
      rows: accepted,
    }),
  );
  const submit = (payload: unknown, batch: string, hash: string) =>
    `SELECT app_tracking.accept_events_v1('ferrolex','opt_in',${q(id)},${q(tokenHash)},${at},'local',${q(batch)},${q(hash)},${q(JSON.stringify(payload))}::jsonb);`;
  // Stay outside the seven-day late-arrival window at the start of each month.
  const month = "(date_trunc('month',CURRENT_DATE)-interval '2 months')::date";
  const history = (tool: string, metric: string) =>
    `SELECT app_tracking.admin_history_v1(${month},(${month}+interval '1 month')::date,${q(tool)},'events',${q(metric)},'local');`;
  const finalize = (metric: string) =>
    `SELECT to_jsonb(app_tracking.finalize_history_v1(${month},'ferrolex','events',${q(metric)},'local'));`;
  const events = (metric: string) =>
    `SELECT app_tracking.admin_events_v1(CURRENT_DATE,CURRENT_DATE+1,'ferrolex','local',${q(metric)});`;
  const service = (distribution: string, pair: string) =>
    `SELECT app_tracking.count_tool_service_request_v1('ferrolex',${q(distribution)},'stable',200,'0.6.0','macos/26.1',false,NULL,${q(pair)});`;
  const refused = (call: string) =>
    `DO $$ BEGIN PERFORM ${call};
      RAISE EXCEPTION 'unregistered metric was finalized';
      EXCEPTION WHEN raise_exception THEN IF SQLERRM<>'invalid_history_scope' THEN RAISE; END IF; END $$;`;
  const statements = [
    "BEGIN;",
    `SET LOCAL ROLE "${owner}";`,
    submit(accepted, batchId, contentHash),
    ...scenarios.rejected.map((event: (typeof scenarios.accepted)[number]) =>
      submit(rows([event]), hex(), "f".repeat(64)),
    ),
    events("cli.invocation"),
    events("resource.download"),
    "SELECT app_tracking.configure_history_v1(true,true,'synthetic-ferrolex-review');",
    "SELECT app_tracking.configure_profiles_v1(true,'synthetic-ferrolex-review');",
    `SELECT app_tracking.set_history_permission_v1('ferrolex','events',${q(id)},${q(tokenHash)},true,${at});`,
    `SELECT app_tracking.set_public_permission_v1('ferrolex','events',${q(id)},${q(tokenHash)},true,${at});`,
    `SELECT app_tracking.set_profile_link_v1('ferrolex',${q(id)},${q(tokenHash)},true,${at},${q(profile)},${q(tokenHash)});`,
    `SELECT app_tracking.set_history_permission_v1('ferrolex','legacy',${q(id)},${q(tokenHash)},true,${at});`,
    `SELECT app_tracking.set_public_permission_v1('ferrolex','legacy',${q(id)},${q(tokenHash)},true,${at});`,
    finalize("cli.invocation"),
    finalize("resource.download"),
    history("ferrolex", "cli.invocation"),
    history("ferrolex", "resource.download"),
    history("ferrolex", "language.use"),
    history("all", "cli.invocation"),
    history("all", "resource.download"),
    history("all", "language.use"),
    "SELECT jsonb_build_object('private',count(*),'public',(SELECT count(*) FROM app_tracking.public_periods_v1 WHERE tool_id='ferrolex')) FROM app_tracking.history_periods_v1 WHERE tool_id='ferrolex';",
    service("github", "ab".repeat(32)),
    service("npm", "ab".repeat(32)),
    "SELECT app_tracking.admin_service_requests_v1(CURRENT_DATE,CURRENT_DATE+1,'ferrolex');",
    `SELECT app_tracking.delete_events_v1('ferrolex',${q(id)},${q(tokenHash)});`,
    "SELECT jsonb_build_object('rows',count(*)) FROM app_tracking.reporting_events_v1 WHERE tool_id='ferrolex';",
    // finalize_history_v1 stops at the private check, so the public one needs its own call.
    refused(
      `app_tracking.finalize_history_v1(${month},'ferrolex','events','language.use','local')`,
    ),
    refused(
      `app_tracking.finalize_public_history_v1(${month},'ferrolex','events','language.use','local')`,
    ),
    "ROLLBACK;",
  ];
  const output = (await psql(admin, statements.join("\n")))
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line));
  const next = () => output.shift();
  assert.equal(next().status, "accepted");
  for (const _ of scenarios.rejected) assert.equal(next().error, "invalid_request");
  for (const metric of ["cli.invocation", "resource.download"]) {
    const report = next();
    const expected = scenarios.accepted.filter(
      (event: { metric: string }) => event.metric === metric,
    );
    assert.equal(report.scope.tool, "ferrolex");
    assert.equal(report.totals.count, String(expected.length));
    assert.deepEqual(
      new Set(report.dimensions.map((row: { value: string }) => row.value)),
      new Set(
        expected.flatMap((event: { dimensions: Record<string, string> }) =>
          Object.values(event.dimensions),
        ),
      ),
    );
  }
  // Void configuration calls produce blank lines, filtered above.
  for (let i = 0; i < 3; i++) assert.equal(next().status, "updated");
  for (let i = 0; i < 2; i++) assert.equal(next().error, "invalid_request");
  for (let i = 0; i < 2; i++) assert.equal(next(), "incomplete");
  const tools = () => next().months.map((row: { tool_id: string }) => row.tool_id);
  assert.deepEqual(tools(), ["ferrolex"]);
  assert.deepEqual(tools(), ["ferrolex"]);
  assert.deepEqual(tools(), []);
  assert.deepEqual(tools(), ["ardo", "dalo", "ferrolex", "palamedes"]);
  assert.deepEqual(tools(), ["ferriki", "ferrolex"]);
  assert.deepEqual(tools(), ["ferriki"]);
  assert.deepEqual(next(), { private: 2, public: 2 });
  assert.equal(next().status, "counted");
  assert.equal(next().error, "invalid_request");
  const requests = next();
  assert.equal(requests.scope.tool, "ferrolex");
  assert.deepEqual(requests.versions, [{ tool_id: "ferrolex", version: "0.6.0", count: "1" }]);
  // The breakdowns swallow their own errors, so a table that refuses the tool only shows here.
  assert.deepEqual(requests.platforms, [{ platform: "macos/26.1", count: "1" }]);
  assert.deepEqual(requests.context, [{ context: "ci/no", count: "1" }]);
  assert.deepEqual(
    requests.rows.map((row: Record<string, string>) => [row.tool_id, row.distribution, row.count]),
    [["ferrolex", "github", "1"]],
  );
  assert.deepEqual(requests.repository_devices, [{ tool_id: "ferrolex", count: "1" }]);
  assert.equal(next().status, "deleted");
  assert.deepEqual(next(), { rows: 0 });
  assert.equal(output.length, 0);
  return { status: "passed" };
}
