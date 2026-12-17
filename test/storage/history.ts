import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { psql, quote as q } from "../../scripts/storage/psql.ts";
import { configureHistory, runHistoryMaintenance } from "../../scripts/storage/history.ts";
import {
  checkedHistory,
  checkedPublicUsage,
  type HistoryQuery,
} from "../../src/reporting/history.ts";
import { uuid7 } from "./fixture.ts";
import { withUncommittedSQL } from "./lock.ts";

export async function historyIntegration(admin: string, runtime: string, reporter: string) {
  if (!["localhost", "127.0.0.1", "[::1]"].includes(new URL(admin).hostname))
    throw new Error("History fixtures require disposable local storage");
  const sql = (text: string) => psql(admin, text);
  assert.equal(await sql("SELECT count(*) FROM app_tracking.history_periods_v1"), "0");
  assert.equal(
    await sql("SELECT enabled FROM app_tracking.history_policy_v1 WHERE singleton"),
    "f",
  );
  const month = await sql(
    "SELECT (date_trunc('month',CURRENT_DATE)-CASE WHEN extract(day FROM CURRENT_DATE)>=8 THEN interval '1 month' ELSE interval '2 months' END)::date",
  );
  const until = await sql(`SELECT (${q(month)}::date+interval '1 month')::date`);
  const oldMonth = await sql("SELECT (date_trunc('month',CURRENT_DATE)-interval '6 months')::date");
  const ids = Array.from({ length: 20 }, () => randomBytes(32).toString("hex"));
  const outsider = randomBytes(32).toString("hex");
  const legacyId = uuid7();
  const token = "a".repeat(64);
  const finalize = () =>
    sql(
      `SELECT app_tracking.finalize_history_v1(${q(month)},'ferriki','events','language.use','local')`,
    );
  const query: HistoryQuery = {
    from: month,
    until,
    tool: "ferriki",
    stream: "events",
    metric: "language.use",
    mode: "local",
  };
  const history = async () =>
    checkedHistory(
      JSON.parse(
        await psql(
          reporter,
          `SELECT app_tracking.admin_history_v1(${q(month)},${q(until)},'ferriki','events','language.use','local')`,
        ),
      ),
      query,
    );
  const publicUsage = async () =>
    JSON.parse(await psql(reporter, "SELECT app_tracking.public_usage_v1()"));
  try {
    assert.equal(await finalize(), "disabled");
    assert.equal((await publicUsage()).error, "not_found");
    assert.equal((await history()).months[0]!.state, "disabled");
    await assert.rejects(configureHistory(admin, true, false, ""));
    await configureHistory(admin, true, false, "synthetic-history-review");
    assert.equal(
      await sql(
        "SELECT coverage_from>date_trunc('month',CURRENT_DATE) FROM app_tracking.history_policy_v1 WHERE singleton",
      ),
      "t",
    );
    // Explicit fixture coverage is synthetic; production activation cannot backfill a partial month.
    await sql(
      `UPDATE app_tracking.history_policy_v1 SET coverage_from=${q(month)} WHERE singleton`,
    );
    for (const [i, id] of ids.entries()) {
      const project = (i + 1).toString(16).padStart(64, "0");
      await sql(`INSERT INTO app_tracking.event_installations_v1(tool_id,installation_id,token_hash,consented_at,mode)
        VALUES('ferriki',${q(id)},${q(token)},extract(epoch FROM (${q(oldMonth)}::date)::timestamptz)::bigint*1000,'local');
        INSERT INTO app_tracking.event_batches_v1(tool_id,batch_id,content_hash,collection,installation_id,mode)
        VALUES('ferriki',${q(id)},${q(token)},'opt_in',${q(id)},'local');
        INSERT INTO app_tracking.event_counts_v1 VALUES('ferriki',${q(id)},1,${q(month)}::date-date '1970-01-01','language.use',${q(i < 10 ? "1.0.0" : "2.0.0")},'{"language":"rust","source":"explicit"}',NULL,10,${q(project)},1);`);
    }
    // Existing usage permission alone never makes rows eligible for history.
    assert.equal(
      JSON.parse(
        await sql(
          `SELECT app_tracking.history_candidate_v1(${q(month)},'ferriki','events','language.use','local')`,
        ),
      ).state,
      "suppressed",
    );
    const permissionAt = Number(
      await sql(`SELECT extract(epoch FROM (${q(month)}::date-1)::timestamptz)::bigint*1000`),
    );
    for (const id of ids) {
      const granted = JSON.parse(
        await psql(
          runtime,
          `SELECT app_tracking.set_history_permission_v1('ferriki','events',${q(id)},${q(token)},true,${permissionAt})`,
        ),
      );
      assert.equal(granted.status, "updated");
    }
    // Client timestamps cannot backdate eligibility before the acknowledgement.
    assert.equal(
      JSON.parse(
        await sql(
          `SELECT app_tracking.history_candidate_v1(${q(month)},'ferriki','events','language.use','local')`,
        ),
      ).state,
      "suppressed",
    );
    assert.equal(
      await sql(
        "SELECT bool_and(eligible_from=CURRENT_DATE+1) FROM app_tracking.history_permissions_v1",
      ),
      "t",
    );
    // Only the disposable fixture may simulate permissions acknowledged before this month.
    await sql(`UPDATE app_tracking.history_permissions_v1 SET eligible_from=${q(month)}`);
    await sql(`UPDATE app_tracking.event_counts_v1 SET count=1000 WHERE batch_id=${q(ids[0]!)}`);
    let candidate = JSON.parse(
      await sql(
        `SELECT app_tracking.history_candidate_v1(${q(month)},'ferriki','events','language.use','local')`,
      ),
    );
    assert.equal(candidate.state, "suppressed");
    assert.equal(candidate.data, null);
    await sql(`UPDATE app_tracking.event_counts_v1 SET count=10 WHERE batch_id=${q(ids[0]!)}`);
    candidate = JSON.parse(
      await sql(
        `SELECT app_tracking.history_candidate_v1(${q(month)},'ferriki','events','language.use','local')`,
      ),
    );
    assert.equal(candidate.state, "finalized");
    assert.equal(candidate.data.count, "200");
    assert.equal(candidate.data.monthly_installations, "20");
    assert.equal(candidate.data.monthly_projects, "20");
    assert.ok(candidate.data.suppressed_breakdowns.includes("version_family"));
    assert.ok(!JSON.stringify(candidate.data).includes('"value":"1.0"'));
    assert.equal(await finalize(), "finalized");
    const before = await sql("SELECT finalized_at FROM app_tracking.history_periods_v1");
    assert.equal(await finalize(), "finalized");
    assert.equal(await sql("SELECT finalized_at FROM app_tracking.history_periods_v1"), before);
    // Removing an identity without history permission never invalidates finalized months,
    // whether it is deleted on request or its tombstone is collected later.
    await sql(`INSERT INTO app_tracking.event_installations_v1(tool_id,installation_id,token_hash,consented_at,mode)
      VALUES('ferriki',${q(outsider)},${q(token)},extract(epoch FROM (${q(oldMonth)}::date)::timestamptz)::bigint*1000,'local')`);
    await psql(
      runtime,
      `SELECT app_tracking.delete_events_v1('ferriki',${q(outsider)},${q(token)})`,
    );
    await sql(
      `DELETE FROM app_tracking.event_installations_v1 WHERE installation_id=${q(outsider)}`,
    );
    assert.equal(await sql("SELECT finalized_at FROM app_tracking.history_periods_v1"), before);
    assert.equal(await sql("SELECT state FROM app_tracking.history_periods_v1"), "finalized");
    let value = await history();
    assert.equal(value.months[0]!.data!.count, "200");
    for (const id of ids) assert.ok(!JSON.stringify(value).includes(id));
    // The public gate is independent of private persistence.
    assert.equal((await publicUsage()).error, "not_found");
    await configureHistory(admin, true, true, "synthetic-history-review");
    // An operator switch and old history grants cannot authorize publication.
    assert.deepEqual(checkedPublicUsage(await publicUsage()).series, []);
    await sql(
      `UPDATE app_tracking.history_policy_v1 SET public_coverage_from=${q(month)} WHERE singleton`,
    );
    assert.equal(await finalize(), "finalized");
    assert.equal(checkedPublicUsage(await publicUsage()).series[0]!.count, null);
    const publicChoice = (id: string, enabled: boolean, at: number, suppliedToken = token) =>
      psql(
        runtime,
        `SELECT app_tracking.set_public_permission_v1('ferriki','events',${q(id)},${q(suppliedToken)},${enabled},${at})`,
      ).then(JSON.parse);
    assert.equal(
      (await publicChoice(ids[0]!, true, permissionAt, "b".repeat(64))).error,
      "unauthorized",
    );
    // Legacy permission lookups validate UUID format and use UUID primary-key lookups (#183).
    assert.equal(
      JSON.parse(
        await psql(
          runtime,
          `SELECT app_tracking.set_history_permission_v1('dalo','legacy','not-a-uuid',${q(token)},true,${permissionAt})`,
        ),
      ).error,
      "invalid_request",
    );
    assert.equal(
      JSON.parse(
        await psql(
          runtime,
          `SELECT app_tracking.set_public_permission_v1('dalo','legacy','not-a-uuid',${q(token)},true,${permissionAt})`,
        ),
      ).error,
      "invalid_request",
    );
    await sql(`INSERT INTO app_tracking.reporting_installations(tool_id,installation_id,token_hash,consent_revision,consented_at,mode,last_activity_at)
      VALUES('dalo',${q(legacyId)},${q(token)},'telemetry-v1',clock_timestamp(),'local',clock_timestamp())`);
    assert.equal(
      JSON.parse(
        await psql(
          runtime,
          `SELECT app_tracking.set_history_permission_v1('dalo','legacy',${q(legacyId)},${q(token)},true,${permissionAt})`,
        ),
      ).status,
      "updated",
    );
    assert.equal(
      JSON.parse(
        await psql(
          runtime,
          `SELECT app_tracking.set_public_permission_v1('dalo','legacy',${q(legacyId)},${q(token)},true,${permissionAt})`,
        ),
      ).status,
      "updated",
    );
    for (const id of ids)
      assert.equal((await publicChoice(id, true, permissionAt)).status, "updated");
    assert.equal(
      await sql(
        "SELECT bool_and(eligible_from=CURRENT_DATE+1) FROM app_tracking.public_permissions_v1",
      ),
      "t",
    );
    // Backdated client choices never include earlier reports.
    assert.equal(
      JSON.parse(
        await sql(
          `SELECT app_tracking.public_candidate_v1(${q(month)},'ferriki','events','language.use','local')`,
        ),
      ).state,
      "suppressed",
    );
    // Only disposable synthetic fixtures simulate pre-month acknowledgements.
    await sql(
      `UPDATE app_tracking.public_permissions_v1 SET eligible_from=${q(month)}; DELETE FROM app_tracking.public_periods_v1;`,
    );
    assert.equal(await finalize(), "finalized");
    assert.equal(checkedPublicUsage(await publicUsage()).series[0]!.count, "200");
    assert.deepEqual(JSON.parse(await sql("SELECT data FROM app_tracking.public_periods_v1")), {
      count: "200",
    });
    assert.equal((await publicChoice(ids[0]!, false, permissionAt + 1)).status, "updated");
    assert.equal(checkedPublicUsage(await publicUsage()).series[0]!.count, null);
    assert.equal((await history()).months[0]!.data!.count, "200");
    assert.equal((await publicChoice(ids[0]!, true, permissionAt)).error, "registration_conflict");
    await runHistoryMaintenance(admin);
    assert.equal(checkedPublicUsage(await publicUsage()).series[0]!.count, null); // 19 contributors
    assert.equal((await publicChoice(ids[0]!, true, permissionAt + 2)).status, "updated");
    await sql(
      `UPDATE app_tracking.public_permissions_v1 SET eligible_from=${q(month)}; DELETE FROM app_tracking.public_periods_v1;`,
    );
    assert.equal(await finalize(), "finalized");
    let exported = checkedPublicUsage(await publicUsage());
    assert.equal(exported.series[0]!.count, "200");
    const serialized = JSON.stringify(exported);
    for (const field of [
      "monthly_installations",
      "monthly_projects",
      "breakdowns",
      "project_id",
      "installation_id",
      "token_hash",
    ])
      assert.ok(!serialized.includes(field));
    for (const statement of [
      `SELECT app_tracking.admin_history_v1(${q(month)},${q(until)},'ferriki','events','language.use','local')`,
      "SELECT app_tracking.public_usage_v1()",
      `SELECT app_tracking.finalize_history_v1(${q(month)},'ferriki','events','language.use','local')`,
      "SELECT * FROM app_tracking.history_periods_v1",
    ])
      await assert.rejects(psql(runtime, statement));
    await assert.rejects(psql(reporter, "SELECT * FROM app_tracking.history_periods_v1"));
    await assert.rejects(psql(runtime, "SELECT * FROM app_tracking.public_periods_v1"));
    await assert.rejects(psql(reporter, "SELECT * FROM app_tracking.public_permissions_v1"));
    await assert.rejects(psql(reporter, "SELECT app_tracking.maintain_history_v1()"));
    // A late-arrival window cannot be finalized, even with source rows available.
    assert.equal(
      await sql(
        "SELECT app_tracking.finalize_history_v1(date_trunc('month',CURRENT_DATE)::date,'ferriki','events','language.use','local')",
      ),
      "pending",
    );
    // Withdrawing a separate grant invalidates a finalized month immediately.
    const changedAt = permissionAt + 1;
    const setChoice = (enabled: boolean, at: number) =>
      psql(
        runtime,
        `SELECT app_tracking.set_history_permission_v1('ferriki','events',${q(ids[0]!)},${q(token)},${enabled},${at})`,
      ).then(JSON.parse);
    assert.equal((await setChoice(false, changedAt)).status, "updated");
    assert.equal((await history()).months[0]!.data, null);
    assert.equal((await setChoice(true, permissionAt)).error, "registration_conflict");
    assert.equal((await setChoice(true, changedAt)).error, "registration_conflict");
    assert.equal((await setChoice(false, changedAt)).status, "updated");
    assert.equal((await setChoice(false, 0)).error, "registration_conflict");
    assert.equal(
      (await setChoice(true, Date.now() - 91 * 86400000)).error,
      "registration_conflict",
    );
    assert.equal((await setChoice(true, changedAt + 1)).status, "updated");
    // A renewed grant never restores previously eligible dates.
    assert.equal(
      await sql(
        `SELECT eligible_from=CURRENT_DATE+1 FROM app_tracking.history_permissions_v1 WHERE installation_id=${q(ids[0]!)}`,
      ),
      "t",
    );
    await sql(
      `UPDATE app_tracking.history_permissions_v1 SET eligible_from=${q(month)} WHERE installation_id=${q(ids[0]!)}`,
    );
    assert.equal(await finalize(), "finalized");
    await psql(
      runtime,
      `SELECT app_tracking.delete_events_v1('ferriki',${q(ids[0]!)},${q(token)})`,
    );
    value = await history();
    assert.equal(value.months[0]!.state, "incomplete");
    assert.equal(value.months[0]!.reason, "deletion");
    assert.equal(value.months[0]!.data, null);
    exported = checkedPublicUsage(await publicUsage());
    assert.equal(exported.series[0]!.count, null);
    assert.equal(await finalize(), "suppressed"); // 19 remaining contributors fail the cohort rule.
    assert.equal((await history()).months[0]!.data, null);
    // Source-expired deletion removes the whole saved period; no contribution map is kept.
    await sql(`INSERT INTO app_tracking.history_periods_v1(month,tool_id,stream,metric,mode,state,reason,data,expires_at)
      VALUES(${q(oldMonth)},'ferriki','events','language.use','local','finalized','ready',${q(JSON.stringify(candidate.data))}::jsonb,${q(oldMonth)}::date+interval '25 months');`);
    // Only a permission eligible during that month lets this identity affect it.
    await sql(
      `UPDATE app_tracking.history_permissions_v1 SET eligible_from=${q(oldMonth)} WHERE installation_id=${q(ids[1]!)}`,
    );
    await psql(
      runtime,
      `SELECT app_tracking.delete_events_v1('ferriki',${q(ids[1]!)},${q(token)})`,
    );
    assert.equal(
      await sql(`SELECT state FROM app_tracking.history_periods_v1 WHERE month=${q(oldMonth)}`),
      "incomplete",
    );
    assert.equal(
      await sql(
        `SELECT data IS NULL FROM app_tracking.history_periods_v1 WHERE month=${q(oldMonth)}`,
      ),
      "t",
    );
    assert.equal(
      await sql(
        `SELECT app_tracking.finalize_history_v1(${q(oldMonth)},'ferriki','events','language.use','local')`,
      ),
      "incomplete",
    );
    assert.equal(
      await sql(`SELECT reason FROM app_tracking.history_periods_v1 WHERE month=${q(oldMonth)}`),
      "coverage_gap",
    );
    // A missed scheduler inside declared coverage is explicitly incomplete, never a zero.
    await sql(
      `UPDATE app_tracking.history_policy_v1 SET coverage_from=${q(oldMonth)} WHERE singleton`,
    );
    await sql(
      `SELECT app_tracking.finalize_history_v1(${q(oldMonth)},'ferriki','events','language.use','ci')`,
    );
    assert.equal(
      await sql(
        `SELECT reason FROM app_tracking.history_periods_v1 WHERE month=${q(oldMonth)} AND mode='ci'`,
      ),
      "source_expired",
    );
    // Expiry is read-time visible before physical cleanup.
    await sql(
      "UPDATE app_tracking.history_periods_v1 SET expires_at=statement_timestamp()-interval '1 second'; UPDATE app_tracking.public_periods_v1 SET expires_at=statement_timestamp()-interval '1 second'",
    );
    assert.equal(checkedPublicUsage(await publicUsage()).series.length, 0);
    await runHistoryMaintenance(admin, 300);
    await sql("SELECT app_tracking.invalidate_history_recovery_v1()");
    assert.equal(
      await sql("SELECT enabled FROM app_tracking.history_policy_v1 WHERE singleton"),
      "f",
    );
    assert.equal(
      await sql("SELECT count(*) FROM app_tracking.history_periods_v1 WHERE data IS NOT NULL"),
      "0",
    );
    return {
      monthly_summaries: true,
      cohort_suppression: true,
      dominance: true,
      complementary_suppression: true,
      idempotency: true,
      deletion: true,
      unpermitted_removal_preserved: true,
      source_expiry: true,
      retention_months: 24,
      public_gate: true,
      scoped_access: true,
    };
  } finally {
    await sql(
      "UPDATE app_tracking.history_policy_v1 SET enabled=false,public_enabled=false,coverage_from=NULL,review_reference=NULL,public_coverage_from=NULL WHERE singleton; DELETE FROM app_tracking.history_periods_v1; DELETE FROM app_tracking.public_periods_v1;",
    );
    await sql(
      `DELETE FROM app_tracking.event_batches_v1 WHERE installation_id IN (${[...ids, outsider].map(q).join(",")}); DELETE FROM app_tracking.event_installations_v1 WHERE installation_id IN (${[...ids, outsider].map(q).join(",")}); DELETE FROM app_tracking.reporting_installations WHERE tool_id='dalo' AND installation_id=${q(legacyId)}; DELETE FROM app_tracking.history_permissions_v1 WHERE tool_id='dalo' AND stream='legacy' AND installation_id=${q(legacyId)}; DELETE FROM app_tracking.public_permissions_v1 WHERE tool_id='dalo' AND stream='legacy' AND installation_id=${q(legacyId)};`,
    );
  }
}

// A period whose finalization keeps failing is recorded and retried later with
// backoff, while every later period still finalizes (#257).
export async function historyFailureIntegration(admin: string, runtime: string, reporter: string) {
  if (!["localhost", "127.0.0.1", "[::1]"].includes(new URL(admin).hostname))
    throw new Error("History fixtures require disposable local storage");
  const sql = (text: string) => psql(admin, text);
  assert.equal(await sql("SELECT count(*) FROM app_tracking.history_periods_v1"), "0");
  assert.equal(
    await sql("SELECT count(*) FROM app_tracking.history_finalization_failures_v1"),
    "0",
  );
  const month = await sql(
    "SELECT (date_trunc('month',CURRENT_DATE)-CASE WHEN extract(day FROM CURRENT_DATE)>=8 THEN interval '1 month' ELSE interval '2 months' END)::date",
  );
  // The first period in maintenance order, invalidated by a deletion so it needs recomputation.
  const first = `month=${q(month)} AND tool_id='ardo' AND stream='events' AND metric='cli.invocation' AND mode='ci'`;
  // Production pages run with a 2.5 s statement timeout; a blocked finalizer
  // fails on either its lock timeout or its statement timeout.
  const page = (timeout: "lock" | "statement" = "lock") =>
    sql(
      timeout === "lock"
        ? "BEGIN; SET LOCAL statement_timeout='2500ms'; SET LOCAL lock_timeout='200ms'; SELECT app_tracking.maintain_history_v1(); COMMIT;"
        : "BEGIN; SET LOCAL statement_timeout='500ms'; SET LOCAL lock_timeout=0; SELECT app_tracking.maintain_history_v1(); COMMIT;",
    );
  try {
    await configureHistory(admin, true, false, "synthetic-history-review");
    await sql(
      `UPDATE app_tracking.history_policy_v1 SET coverage_from=${q(month)} WHERE singleton`,
    );
    await sql(`INSERT INTO app_tracking.history_periods_v1(month,tool_id,stream,metric,mode,state,reason,data,expires_at)
      VALUES(${q(month)},'ardo','events','cli.invocation','ci','incomplete','deletion',NULL,${q(month)}::date+interval '25 months')`);
    await withUncommittedSQL(
      admin,
      `SELECT 1 FROM app_tracking.history_periods_v1 WHERE ${first} FOR UPDATE;`,
      async () => {
        // The period blocked past the statement timeout is recorded instead of failing the page.
        assert.equal(await page("statement"), "t");
        assert.equal(
          await sql(
            `SELECT attempts=1 AND retry_after>clock_timestamp()+interval '50 minutes' FROM app_tracking.history_finalization_failures_v1 WHERE scope='private' AND ${first}`,
          ),
          "t",
        );
        // The next page moves on to a later period instead of retrying it.
        assert.equal(await page(), "t");
        assert.equal(
          await sql(
            `SELECT count(*) FROM app_tracking.history_periods_v1 WHERE month=${q(month)} AND tool_id='ardo' AND mode='local'`,
          ),
          "1",
        );
        const failure = `SELECT attempts||'/'||(retry_after>=(${q(month)}::date+90)::timestamptz) FROM app_tracking.history_finalization_failures_v1 WHERE scope='private' AND ${first}`;
        // Repeated failures of the same state end in the long deferral.
        await sql(
          `UPDATE app_tracking.history_finalization_failures_v1 SET attempts=5,retry_after=clock_timestamp()-interval '1 second' WHERE scope='private' AND ${first}`,
        );
        assert.equal(await page(), "t");
        assert.equal(await sql(failure), "6/true");
        // A failure of an earlier period state (here: before a newer deletion
        // invalidation) starts a new count, now through the lock timeout.
        await sql(
          `UPDATE app_tracking.history_finalization_failures_v1 SET state_at=clock_timestamp()-interval '1 day' WHERE scope='private' AND ${first}`,
        );
        assert.equal(await page(), "t");
        assert.equal(await sql(failure), "1/false");
      },
    );
    await runHistoryMaintenance(admin);
    assert.equal(
      await sql(`SELECT state||'/'||reason FROM app_tracking.history_periods_v1 WHERE ${first}`),
      "incomplete/deletion",
    );
    assert.equal(
      await sql(
        `SELECT count(*) FROM app_tracking.history_periods_v1 WHERE month=${q(month)} AND state<>'incomplete'`,
      ),
      "13",
    );
    // Without public history, no public page or candidate is computed.
    assert.equal(await sql("SELECT count(*) FROM app_tracking.public_periods_v1"), "0");
    // Once its backoff has passed, the period is retried and its failure cleared.
    await sql(
      "UPDATE app_tracking.history_finalization_failures_v1 SET retry_after=clock_timestamp()-interval '1 second'",
    );
    await runHistoryMaintenance(admin);
    assert.notEqual(
      await sql(`SELECT state FROM app_tracking.history_periods_v1 WHERE ${first}`),
      "incomplete",
    );
    assert.equal(
      await sql("SELECT count(*) FROM app_tracking.history_finalization_failures_v1"),
      "0",
    );
    // Private and public candidates finalize in separate pages.
    await configureHistory(admin, true, true, "synthetic-history-review");
    await sql(
      `UPDATE app_tracking.history_policy_v1 SET public_coverage_from=${q(month)} WHERE singleton`,
    );
    assert.equal(await page(), "t");
    assert.equal(await sql("SELECT count(*) FROM app_tracking.public_periods_v1"), "1");
    await runHistoryMaintenance(admin);
    assert.equal(await sql("SELECT count(*) FROM app_tracking.public_periods_v1"), "14");
    // After source expiry, a saved period is never recomputed, so its failures are dropped.
    const expiredMonth = await sql(
      "SELECT (date_trunc('month',CURRENT_DATE)-interval '4 months')::date",
    );
    await sql(`INSERT INTO app_tracking.history_periods_v1(month,tool_id,stream,metric,mode,state,reason,data,expires_at)
      VALUES(${q(expiredMonth)},'dalo','events','cli.invocation','ci','incomplete','deletion',NULL,${q(expiredMonth)}::date+interval '25 months');
      INSERT INTO app_tracking.public_periods_v1(month,tool_id,stream,metric,mode,state,reason,data,expires_at)
      VALUES(${q(expiredMonth)},'dalo','events','cli.invocation','ci','incomplete','deletion',NULL,${q(expiredMonth)}::date+interval '25 months');
      INSERT INTO app_tracking.history_finalization_failures_v1
      SELECT scope,${q(expiredMonth)},'dalo','events','cli.invocation','ci',6,NULL,clock_timestamp(),clock_timestamp()+interval '1 day'
      FROM (VALUES ('private'),('public')) s(scope);`);
    await runHistoryMaintenance(admin);
    assert.equal(
      await sql("SELECT count(*) FROM app_tracking.history_finalization_failures_v1"),
      "0",
    );
    for (const url of [runtime, reporter])
      await assert.rejects(
        psql(url, "SELECT * FROM app_tracking.history_finalization_failures_v1"),
      );
    return { failed_period_deferred: true, later_periods_finalized: true, bounded_retry: true };
  } finally {
    await sql(
      "UPDATE app_tracking.history_policy_v1 SET enabled=false,public_enabled=false,coverage_from=NULL,review_reference=NULL,public_coverage_from=NULL WHERE singleton; DELETE FROM app_tracking.history_periods_v1; DELETE FROM app_tracking.public_periods_v1; DELETE FROM app_tracking.history_finalization_failures_v1;",
    );
  }
}
