import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { readFile } from "node:fs/promises";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createServer } from "node:http";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { psql, quote as q } from "../../scripts/storage/psql.ts";
import {
  createEventHandler,
  type EventBatch,
  type EventStorage,
} from "../../src/telemetry/events.ts";
import { canonical } from "../../src/telemetry/contract.ts";
import { hash } from "./fixture.ts";
import {
  waitForAdvisoryLockWaiter,
  withEventInstallationLock,
  withUncommittedSQL,
} from "./lock.ts";

export async function eventIntegration(admin: string, runtime: string) {
  const run = (sql: string) => psql(runtime, sql);
  const owner = process.env.MIGRATION_OWNER_ROLE ?? "postgres";
  const sql = (text: string) => psql(admin, `SET ROLE "${owner}"; ${text}`);
  const hex = () => randomBytes(32).toString("hex");
  const id = hex(),
    token = hex(),
    batchId = hex();
  const identities = new Set([id]);
  const value: EventBatch = {
    schema_version: 1,
    tool_id: "ferriki",
    batch_id: batchId,
    collection: "opt_in",
    mode: "local",
    installation_id: id,
    consented_at: Date.now(),
    rows: [
      {
        day: Math.floor(Date.now() / 86400000),
        metric: "resource.download",
        collection: "opt_in",
        tool_version: "2.0.0",
        dimensions: { kind: "grammar" },
        count: 3,
        project_id: "e".repeat(64),
        project_id_version: 1,
        system: { os: "macos", os_version: "26.1", arch: "aarch64", cpu_family: "apple_m4" },
      },
    ],
  };
  const statement = (b: EventBatch, contentHash: string, tokenHash: string | null) =>
    `SELECT app_tracking.accept_events_v1(${q(b.tool_id)},${q(b.collection)},${b.installation_id ? q(b.installation_id) : "NULL"},${tokenHash ? q(tokenHash) : "NULL"},${b.consented_at ?? "NULL"},${q(b.mode)},${q(b.batch_id)},${q(contentHash)},${q(JSON.stringify(b.rows))}::jsonb)`;
  const storage: EventStorage = {
    async submitEvents(b, contentHash, tokenHash) {
      if (b.installation_id) identities.add(b.installation_id);
      return { result: JSON.parse(await run(statement(b, contentHash, tokenHash))) };
    },
    async deleteEvents(tool, installation, tokenHash) {
      return {
        result: JSON.parse(
          await run(
            `SELECT app_tracking.delete_events_v1(${q(tool)},${q(installation)},${q(tokenHash)})`,
          ),
        ),
      };
    },
  };
  const handle = createEventHandler(storage);
  const request = (b: EventBatch) =>
    new Request("https://fixture.example/v1/event-batches", {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` },
      body: JSON.stringify(b),
    });
  let checks = 0,
    phase = "baseline";
  try {
    // A synthetic opt-out definition proves the route without enabling a new
    // production baseline metric as a side effect of this implementation.
    const fixtureDefinitions = { basic: { collection: "opt_out", dimensions: {}, system: "none" } };
    await sql(
      `INSERT INTO app_tracking.event_catalog_v1 VALUES('test-events',${q(JSON.stringify(fixtureDefinitions))}::jsonb)`,
    );
    const baselineValue: EventBatch = {
      schema_version: 1,
      tool_id: "test-events",
      batch_id: hex(),
      collection: "opt_out",
      mode: "local",
      rows: [
        {
          day: Math.floor(Date.now() / 86400000),
          metric: "basic",
          collection: "opt_out",
          tool_version: "1.0.0",
          dimensions: {},
          count: 2,
        },
      ],
    };
    const basicHandler = createEventHandler(storage, { "test-events": fixtureDefinitions });
    const basicRequest = () =>
      new Request("https://fixture.example/v1/event-batches", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(baselineValue),
      });
    assert.equal((await basicHandler(basicRequest())).status, 200);
    assert.equal((await basicHandler(basicRequest())).status, 200);
    assert.equal(
      await sql("SELECT sum(count) FROM app_tracking.event_counts_v1 WHERE tool_id='test-events'"),
      "2",
    );
    assert.equal(
      await sql(
        "SELECT count(*) FROM app_tracking.event_installations_v1 WHERE tool_id='test-events'",
      ),
      "0",
    );
    // Exhausted tool-wide baseline quota drops silently instead of returning count_limit (#187).
    await sql(
      "UPDATE app_tracking.event_quotas_v1 SET count=10000000 WHERE tool_id='test-events' AND principal='baseline:local'",
    );
    const droppedBatch: EventBatch = { ...baselineValue, batch_id: hex() };
    const droppedResponse = await basicHandler(
      new Request("https://fixture.example/v1/event-batches", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(droppedBatch),
      }),
    );
    assert.equal(droppedResponse.status, 200);
    const droppedDirectBatch: EventBatch = { ...baselineValue, batch_id: hex() };
    const droppedDirect = await storage.submitEvents(
      droppedDirectBatch,
      hash(canonical(droppedDirectBatch)),
      null,
      AbortSignal.timeout(3000),
    );
    assert.deepEqual(droppedDirect.result, { status: "accepted", dropped: true });
    assert.equal(
      await sql("SELECT sum(count) FROM app_tracking.event_counts_v1 WHERE tool_id='test-events'"),
      "2",
    );
    checks += 7;
    phase = "catalog";
    const catalog = JSON.parse(await readFile("contracts/event-catalog.json", "utf8"));
    for (const [tool, metrics] of Object.entries(catalog.tools)) {
      assert.deepEqual(
        JSON.parse(
          await sql(`SELECT metrics FROM app_tracking.event_catalog_v1 WHERE tool_id=${q(tool)}`),
        ),
        metrics,
      );
      checks++;
    }
    phase = "ingestion";
    const replies = await Promise.all([handle(request(value)), handle(request(value))]);
    assert.deepEqual(
      replies.map((r) => r.status),
      [200, 200],
    );
    assert.equal(
      await sql(`SELECT sum(count) FROM app_tracking.event_counts_v1 WHERE batch_id=${q(batchId)}`),
      "3",
    );
    checks += 2;
    assert.equal(
      (await handle(request({ ...value, rows: [{ ...value.rows[0], count: 4 }] }))).status,
      409,
    );
    checks++;
    const wrongToken = await storage.submitEvents(
      value,
      hash(canonical(value)),
      hash("wrong"),
      AbortSignal.timeout(3000),
    );
    assert.deepEqual(wrongToken.result, { error: "unauthorized" });
    checks++;
    // Direct runtime calls cannot bypass HTTP's trusted metric route validation.
    const changed = {
      ...value,
      batch_id: hex(),
      rows: [{ ...value.rows[0], dimensions: { kind: "private-path" } }],
    };
    assert.deepEqual(
      (
        await storage.submitEvents(
          changed,
          hash(canonical(changed)),
          hash(token),
          AbortSignal.timeout(3000),
        )
      ).result,
      { error: "invalid_request" },
    );
    assert.equal(
      await sql(
        `SELECT count(*) FROM app_tracking.event_batches_v1 WHERE batch_id=${q(changed.batch_id)}`,
      ),
      "0",
    );
    checks += 2;
    const baseline = {
      ...value,
      collection: "opt_out" as const,
      batch_id: hex(),
      installation_id: undefined,
      consented_at: undefined,
      rows: [{ ...value.rows[0], collection: "opt_out" }],
    };
    assert.deepEqual(
      (
        await storage.submitEvents(
          baseline,
          hash(canonical(baseline)),
          null,
          AbortSignal.timeout(3000),
        )
      ).result,
      { error: "invalid_request" },
    );
    checks++;
    phase = "grant_lifecycle";
    // Active profiles keep their grant; only new stale grants and inactive
    // profiles expire. Failed registration must not leave an identity behind.
    const oldGrant = Date.now() - 91 * 86400000;
    const stale = { ...value, installation_id: hex(), consented_at: oldGrant, batch_id: hex() };
    assert.deepEqual(
      (
        await storage.submitEvents(
          stale,
          hash(canonical(stale)),
          hash(token),
          AbortSignal.timeout(3000),
        )
      ).result,
      { error: "consent_required" },
    );
    assert.equal(
      await sql(
        `SELECT count(*) FROM app_tracking.event_installations_v1 WHERE installation_id=${q(stale.installation_id)}`,
      ),
      "0",
    );
    await sql(
      `UPDATE app_tracking.event_installations_v1 SET consented_at=${oldGrant} WHERE installation_id=${q(id)}`,
    );
    const active = { ...value, consented_at: oldGrant, batch_id: hex() };
    assert.equal((await handle(request(active))).status, 200);
    await sql(
      `UPDATE app_tracking.event_installations_v1 SET last_activity_at=clock_timestamp()-interval '91 days' WHERE installation_id=${q(id)}`,
    );
    assert.equal((await handle(request({ ...active, batch_id: hex() }))).status, 410);
    await sql(
      `UPDATE app_tracking.event_installations_v1 SET last_activity_at=clock_timestamp() WHERE installation_id=${q(id)}`,
    );
    checks += 4;
    phase = "deletion";
    const deletion = new Request(`https://fixture.example/v1/event-installations/${id}`, {
      method: "DELETE",
      headers: { Authorization: `Bearer ${token}`, "App-Tracking-Tool": "ferriki" },
    });
    assert.notEqual(
      await sql(
        `SELECT count(*) FROM app_tracking.event_quotas_v1 WHERE tool_id='ferriki' AND principal=${q(id)}`,
      ),
      "0",
    );
    assert.equal((await handle(deletion)).status, 204);
    assert.equal(
      await sql(
        `SELECT count(*) FROM app_tracking.reporting_events_v1 WHERE installation_id=${q(id)}`,
      ),
      "0",
    );
    // Deletion keeps no per-day quota and only a minimal tombstone.
    assert.equal(
      await sql(
        `SELECT count(*) FROM app_tracking.event_quotas_v1 WHERE tool_id='ferriki' AND principal=${q(id)}`,
      ),
      "0",
    );
    assert.equal(
      await sql(
        `SELECT NOT active AND consented_at IS NULL AND mode IS NULL FROM app_tracking.event_installations_v1 WHERE tool_id='ferriki' AND installation_id=${q(id)}`,
      ),
      "t",
    );
    assert.equal((await handle(request(value))).status, 410);
    assert.equal((await handle(deletion)).status, 204);
    checks += 6;
    phase = "pending_deletion";
    // A purge the client abandons after 202 still finishes in scheduled maintenance.
    const pendingId = hex();
    const pending = { ...value, installation_id: pendingId, batch_id: hex() };
    assert.equal((await handle(request(pending))).status, 200);
    await sql(`INSERT INTO app_tracking.event_batches_v1(tool_id,batch_id,content_hash,collection,installation_id,mode)
      SELECT 'ferriki',encode(sha256(convert_to(${q(pendingId)}||g,'UTF8')),'hex'),${q("0".repeat(64))},'opt_in',${q(pendingId)},'local'
      FROM generate_series(1,150) g`);
    const pendingDeletion = () =>
      handle(
        new Request(`https://fixture.example/v1/event-installations/${pendingId}`, {
          method: "DELETE",
          headers: { Authorization: `Bearer ${token}`, "App-Tracking-Tool": "ferriki" },
        }),
      );
    assert.equal((await pendingDeletion()).status, 202);
    const remaining = () =>
      sql(
        `SELECT count(*) FROM app_tracking.event_batches_v1 WHERE tool_id='ferriki' AND installation_id=${q(pendingId)}`,
      );
    assert.equal(await remaining(), "51");
    for (let page = 0; page < 10 && (await remaining()) !== "0"; page++)
      await sql("SELECT app_tracking.maintain_events_v1(100)");
    assert.equal(await remaining(), "0");
    assert.equal(
      await sql(
        `SELECT count(*) FROM app_tracking.event_installations_v1 WHERE tool_id='ferriki' AND installation_id=${q(pendingId)}`,
      ),
      "1",
    );
    assert.equal((await pendingDeletion()).status, 204);
    checks += 5;
    phase = "quota_retention";
    // Ingestion reads only the last seven days; maintenance keeps one spare day.
    const today = Math.floor(Date.now() / 86400000);
    await sql(`INSERT INTO app_tracking.event_quotas_v1 VALUES
      ('test-events','baseline:ci',${today - 8},1),('test-events','baseline:ci',${today - 7},1)`);
    await sql("SELECT app_tracking.maintain_events_v1(100)");
    assert.equal(
      await sql(
        "SELECT string_agg(day::text,',' ORDER BY day) FROM app_tracking.event_quotas_v1 WHERE tool_id='test-events' AND principal='baseline:ci'",
      ),
      String(today - 7),
    );
    checks++;
    phase = "rust_consumer";
    // A real Rust executable downloads over HTTP and its short-lived worker
    // sends a batch through this handler into the unprivileged SQL boundary.
    const directory = await mkdtemp(join(tmpdir(), "app-tracking-events-"));
    const server = createServer(async (req, res) => {
      if (req.url === "/fixture-resource") {
        assert.equal(req.headers.authorization, undefined);
        res.end("synthetic grammar");
        return;
      }
      const chunks: Buffer[] = [];
      for await (const chunk of req) chunks.push(Buffer.from(chunk));
      const input = new Request(`http://127.0.0.1${req.url}`, {
        method: req.method,
        headers: req.headers as Record<string, string>,
        body: req.method === "DELETE" ? undefined : Buffer.concat(chunks),
      });
      const output = await handle(input);
      res.writeHead(output.status, Object.fromEntries(output.headers));
      res.end(Buffer.from(await output.arrayBuffer()));
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const address = server.address();
    assert(address && typeof address !== "string");
    const origin = `http://127.0.0.1:${address.port}`;
    const executable =
      join(process.cwd(), "target/debug/examples/unified-client-fixture") +
      (process.platform === "win32" ? ".exe" : "");
    const invoke = (operation: string) =>
      promisify(execFile)(executable, [operation], {
        env: {
          ...process.env,
          APP_TRACKING_FIXTURE_ORIGIN: origin,
          APP_TRACKING_FIXTURE_ROOT: directory,
        },
        timeout: 3000,
      });
    try {
      await invoke("enable");
      await invoke("download");
      const until = Date.now() + 15000;
      let settled = false;
      while (Date.now() < until) {
        if (
          Number(
            await sql("SELECT count(*) FROM app_tracking.event_counts_v1 WHERE tool_id='ferriki'"),
          ) > 0
        ) {
          // Wait for the background worker to persist the receipt and release
          // its nonblocking state and network locks before foreground controls.
          try {
            const state = JSON.parse((await invoke("preview")).stdout);
            if (Array.isArray(state.batches) && state.batches.length === 0) {
              await invoke("flush");
              settled = true;
              break;
            }
          } catch {
            // Nonblocking state or network lock is still held while the worker finishes.
          }
        }
        await new Promise((resolve) => setTimeout(resolve, 50));
      }
      assert.equal(settled, true);
      assert.equal(
        await sql(
          "SELECT sum(count) FROM app_tracking.event_counts_v1 WHERE tool_id='ferriki' AND metric='resource.download'",
        ),
        "1",
      );
      checks++;
      await invoke("record");
      const preview = JSON.parse((await invoke("preview")).stdout);
      assert.equal(preview.open[0].metric, "language.use");
      checks++;
      await invoke("baseline");
      assert.deepEqual(JSON.parse((await invoke("preview")).stdout).open, []);
      checks++;
      await invoke("delete");
      const deletionUntil = Date.now() + 10000;
      while (Date.now() < deletionUntil) {
        if (
          (await sql(
            "SELECT count(*) FROM app_tracking.event_installations_v1 WHERE tool_id='ferriki' AND active",
          )) === "0"
        )
          break;
        await new Promise((resolve) => setTimeout(resolve, 50));
      }
      assert.equal(
        await sql(
          "SELECT count(*) FROM app_tracking.event_installations_v1 WHERE tool_id='ferriki' AND active",
        ),
        "0",
      );
      checks++;
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
      await rm(directory, { recursive: true, force: true });
    }
    phase = "rate_limit_and_row_cap";
    const limitedId = hex();
    identities.add(limitedId);
    const limitedBatch: EventBatch = { ...value, installation_id: limitedId, batch_id: hex() };
    for (let i = 0; i < 10; i++) assert.equal((await handle(request(limitedBatch))).status, 200);
    const throttled = await handle(request(limitedBatch));
    assert.equal(throttled.status, 429);
    assert.equal(throttled.headers.get("retry-after"), "60");
    await sql(
      `UPDATE app_tracking.event_installations_v1 SET upload_attempts=ARRAY[clock_timestamp()-interval '61 seconds'] WHERE tool_id='ferriki' AND installation_id=${q(limitedId)}`,
    );
    assert.equal((await handle(request(limitedBatch))).status, 200);
    await sql(
      `UPDATE app_tracking.event_installations_v1 SET upload_attempts=ARRAY[clock_timestamp()-interval '61 seconds'] WHERE tool_id='ferriki' AND installation_id=${q(limitedId)}`,
    );
    await sql("SELECT app_tracking.maintain_events_v1(100)");
    assert.equal(
      await sql(
        `SELECT cardinality(upload_attempts) FROM app_tracking.event_installations_v1 WHERE tool_id='ferriki' AND installation_id=${q(limitedId)}`,
      ),
      "0",
    );
    // Per-installation daily row cap rejects further rows with count_limit (#176).
    await sql(
      `UPDATE app_tracking.event_quotas_v1 SET row_count=1024 WHERE tool_id='ferriki' AND principal=${q(limitedId)} AND day=${today}`,
    );
    const overRows = await handle(request({ ...limitedBatch, batch_id: hex() }));
    assert.equal(overRows.status, 400);
    assert.deepEqual(await overRows.json(), { schema_version: 1, error: { code: "count_limit" } });
    // Locking one installation must not serialize a different installation for the same tool.
    const siblingId = hex();
    identities.add(siblingId);
    await withEventInstallationLock(admin, "ferriki", limitedId, async () => {
      assert.equal(
        (await handle(request({ ...value, installation_id: siblingId, batch_id: hex() }))).status,
        200,
      );
    });
    checks += 7;
    phase = "post_deletion_registration";
    const deleteRequest = (installationId: string, bearerToken = token) =>
      new Request(`https://fixture.example/v1/event-installations/${installationId}`, {
        method: "DELETE",
        headers: { Authorization: `Bearer ${bearerToken}`, "App-Tracking-Tool": "ferriki" },
      });
    const uploadRequest = (b: EventBatch, bearerToken = token) =>
      new Request("https://fixture.example/v1/event-batches", {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${bearerToken}` },
        body: JSON.stringify(b),
      });

    // 1a. Concurrent uncommitted first upload that commits while DELETE waits on the installation lock.
    const commitRaceId = hex();
    identities.add(commitRaceId);
    const commitRaceBatch: EventBatch = {
      ...value,
      installation_id: commitRaceId,
      batch_id: hex(),
    };
    await withUncommittedSQL(
      runtime,
      `${statement(commitRaceBatch, hash(canonical(commitRaceBatch)), hash(token))};`,
      async (tx) => {
        assert.deepEqual(JSON.parse(tx.result), { status: "accepted" });
        assert.equal(
          await sql(
            `SELECT count(*) FROM app_tracking.event_installations_v1 WHERE tool_id='ferriki' AND installation_id=${q(commitRaceId)}`,
          ),
          "0",
        );
        const pendingDelete = handle(deleteRequest(commitRaceId));
        await waitForAdvisoryLockWaiter(admin, tx.pid);
        await tx.commit();
        const deleted = await pendingDelete;
        assert.equal(deleted.status, 204);
        assert.equal(deleted.headers.get("cache-control"), "no-store");
      },
    );
    assert.equal(
      await sql(
        `SELECT NOT active FROM app_tracking.event_installations_v1 WHERE tool_id='ferriki' AND installation_id=${q(commitRaceId)}`,
      ),
      "t",
    );
    assert.equal(
      await sql(
        `SELECT count(*) FROM app_tracking.event_batches_v1 WHERE tool_id='ferriki' AND installation_id=${q(commitRaceId)}`,
      ),
      "0",
    );
    assert.equal(
      await sql(
        `SELECT count(*) FROM app_tracking.event_counts_v1 WHERE tool_id='ferriki' AND batch_id=${q(commitRaceBatch.batch_id)}`,
      ),
      "0",
    );
    const commitRaceReplay = await handle(uploadRequest({ ...commitRaceBatch, batch_id: hex() }));
    assert.equal(commitRaceReplay.status, 410);
    assert.deepEqual(await commitRaceReplay.json(), {
      schema_version: 1,
      error: { code: "installation_revoked" },
    });
    checks += 5;

    // 1b. Concurrent uncommitted first upload that rolls back while DELETE waits on the installation lock.
    const rollbackRaceId = hex();
    identities.add(rollbackRaceId);
    const rollbackRaceBatch: EventBatch = {
      ...value,
      installation_id: rollbackRaceId,
      batch_id: hex(),
    };
    await withUncommittedSQL(
      runtime,
      `${statement(rollbackRaceBatch, hash(canonical(rollbackRaceBatch)), hash(token))};`,
      async (tx) => {
        assert.deepEqual(JSON.parse(tx.result), { status: "accepted" });
        const pendingDelete = handle(deleteRequest(rollbackRaceId));
        await waitForAdvisoryLockWaiter(admin, tx.pid);
        await tx.rollback();
        const deleted = await pendingDelete;
        assert.equal(deleted.status, 404);
        assert.equal(deleted.headers.get("cache-control"), "no-store");
        assert.deepEqual(await deleted.json(), {
          schema_version: 1,
          error: { code: "installation_not_found" },
        });
      },
    );
    const delayedAfterRollback = await handle(uploadRequest(rollbackRaceBatch));
    assert.equal(delayedAfterRollback.status, 410);
    assert.deepEqual(await delayedAfterRollback.json(), {
      schema_version: 1,
      error: { code: "installation_revoked" },
    });
    assert.equal(
      await sql(
        `SELECT count(*) FROM app_tracking.event_installations_v1 WHERE tool_id='ferriki' AND installation_id=${q(rollbackRaceId)}`,
      ),
      "0",
    );
    assert.equal(
      await sql(
        `SELECT count(*) FROM app_tracking.event_counts_v1 WHERE tool_id='ferriki' AND batch_id=${q(rollbackRaceBatch.batch_id)}`,
      ),
      "0",
    );
    checks += 4;

    // 2. Delayed first upload arriving after pre-registration DELETE completes cannot register.
    const preDeletedId = hex();
    identities.add(preDeletedId);
    const preDeleteFirst = await handle(deleteRequest(preDeletedId));
    assert.equal(preDeleteFirst.status, 404);
    assert.equal(preDeleteFirst.headers.get("cache-control"), "no-store");
    assert.deepEqual(await preDeleteFirst.json(), {
      schema_version: 1,
      error: { code: "installation_not_found" },
    });
    const expiresAt = await sql(
      `SELECT expires_at FROM app_tracking.event_deleted_installations_v1 WHERE tool_id='ferriki' AND installation_id=${q(preDeletedId)} AND token_hash=${q(hash(token))}`,
    );
    assert.ok(expiresAt.length > 0);
    const quotaBeforeRetry = await sql(
      `SELECT count FROM app_tracking.event_tombstone_quotas_v1 WHERE tool_id='ferriki' AND day=${today}`,
    );
    // Repeating pre-registration DELETE is idempotent and does not renew TTL or spend quota.
    const preDeleteRetry = await handle(deleteRequest(preDeletedId));
    assert.equal(preDeleteRetry.status, 404);
    assert.equal(
      await sql(
        `SELECT expires_at FROM app_tracking.event_deleted_installations_v1 WHERE tool_id='ferriki' AND installation_id=${q(preDeletedId)} AND token_hash=${q(hash(token))}`,
      ),
      expiresAt,
    );
    assert.equal(
      await sql(
        `SELECT count FROM app_tracking.event_tombstone_quotas_v1 WHERE tool_id='ferriki' AND day=${today}`,
      ),
      quotaBeforeRetry,
    );
    const delayedBatch: EventBatch = { ...value, installation_id: preDeletedId, batch_id: hex() };
    const delayedAfterDelete = await handle(uploadRequest(delayedBatch));
    assert.equal(delayedAfterDelete.status, 410);
    assert.equal(delayedAfterDelete.headers.get("cache-control"), "no-store");
    assert.deepEqual(await delayedAfterDelete.json(), {
      schema_version: 1,
      error: { code: "installation_revoked" },
    });
    assert.equal(
      await sql(
        `SELECT count(*) FROM app_tracking.event_installations_v1 WHERE tool_id='ferriki' AND installation_id=${q(preDeletedId)}`,
      ),
      "0",
    );
    assert.equal(
      await sql(
        `SELECT count(*) FROM app_tracking.event_counts_v1 WHERE tool_id='ferriki' AND batch_id=${q(delayedBatch.batch_id)}`,
      ),
      "0",
    );
    checks += 6;

    // 3. A pre-registration DELETE with a different token_hash cannot block the legitimate installation.
    const scopedId = hex();
    const attackerToken = hex();
    identities.add(scopedId);
    const attackerDelete = await handle(deleteRequest(scopedId, attackerToken));
    assert.equal(attackerDelete.status, 404);
    const legitimateBatch: EventBatch = { ...value, installation_id: scopedId, batch_id: hex() };
    const legitimateUpload = await handle(uploadRequest(legitimateBatch, token));
    assert.equal(legitimateUpload.status, 200);
    assert.equal(
      await sql(
        `SELECT count(*) FROM app_tracking.event_counts_v1 WHERE tool_id='ferriki' AND batch_id=${q(legitimateBatch.batch_id)}`,
      ),
      "1",
    );
    checks += 3;

    // 4. The daily pre-registration tombstone cap is 100,000 per tool. Seed the
    // counter just below it: the last allowed deletion records its tombstone,
    // and the next one returns retryable 503, never 404.
    const tombstoneDailyLimit = 100000;
    await sql(
      `INSERT INTO app_tracking.event_tombstone_quotas_v1(tool_id,day,count) VALUES('ferriki',${today},${tombstoneDailyLimit - 1}) ON CONFLICT(tool_id,day) DO UPDATE SET count=${tombstoneDailyLimit - 1}`,
    );
    const lastAllowedId = hex();
    identities.add(lastAllowedId);
    const lastAllowedDelete = await handle(deleteRequest(lastAllowedId));
    assert.equal(lastAllowedDelete.status, 404);
    assert.deepEqual(await lastAllowedDelete.json(), {
      schema_version: 1,
      error: { code: "installation_not_found" },
    });
    assert.equal(
      await sql(
        `SELECT count(*) FROM app_tracking.event_deleted_installations_v1 WHERE tool_id='ferriki' AND installation_id=${q(lastAllowedId)}`,
      ),
      "1",
    );
    assert.equal(
      await sql(
        `SELECT count FROM app_tracking.event_tombstone_quotas_v1 WHERE tool_id='ferriki' AND day=${today}`,
      ),
      String(tombstoneDailyLimit),
    );
    // The stored counter range matches the cap.
    await assert.rejects(
      sql(
        `UPDATE app_tracking.event_tombstone_quotas_v1 SET count=${tombstoneDailyLimit + 1} WHERE tool_id='ferriki' AND day=${today}`,
      ),
    );
    checks += 5;
    const cappedId = hex();
    identities.add(cappedId);
    const cappedDelete = await handle(deleteRequest(cappedId));
    assert.equal(cappedDelete.status, 503);
    assert.equal(cappedDelete.headers.get("cache-control"), "no-store");
    assert.equal(cappedDelete.headers.get("retry-after"), "60");
    assert.deepEqual(await cappedDelete.json(), {
      schema_version: 1,
      error: { code: "service_unavailable" },
    });
    assert.equal(
      await sql(
        `SELECT count(*) FROM app_tracking.event_deleted_installations_v1 WHERE tool_id='ferriki' AND installation_id=${q(cappedId)}`,
      ),
      "0",
    );
    // Already-tombstoned retries and already-registered deletions still succeed under cap.
    assert.equal((await handle(deleteRequest(preDeletedId))).status, 404);
    assert.equal((await handle(deleteRequest(scopedId))).status, 204);
    checks += 5;

    // 5. Maintenance cleans expired pre-registration tombstones and old tombstone quota rows.
    await sql(
      `UPDATE app_tracking.event_deleted_installations_v1 SET deleted_at=clock_timestamp()-interval '15 days',expires_at=clock_timestamp()-interval '1 second' WHERE tool_id='ferriki' AND installation_id=${q(preDeletedId)};
      INSERT INTO app_tracking.event_tombstone_quotas_v1(tool_id,day,count) VALUES('ferriki',${today - 2},1) ON CONFLICT(tool_id,day) DO NOTHING;`,
    );
    await sql("SELECT app_tracking.maintain_events_v1(100)");
    assert.equal(
      await sql(
        `SELECT count(*) FROM app_tracking.event_deleted_installations_v1 WHERE tool_id='ferriki' AND installation_id=${q(preDeletedId)}`,
      ),
      "0",
    );
    assert.equal(
      await sql(
        `SELECT count(*) FROM app_tracking.event_tombstone_quotas_v1 WHERE tool_id='ferriki' AND day=${today - 2}`,
      ),
      "0",
    );
    // Runtime role remains denied direct access to the new tombstone tables.
    await assert.rejects(run("SELECT * FROM app_tracking.event_deleted_installations_v1 LIMIT 1"));
    await assert.rejects(run("SELECT * FROM app_tracking.event_tombstone_quotas_v1 LIMIT 1"));
    checks += 4;
    return { checks, status: "passed" };
  } catch {
    console.error(JSON.stringify({ event_test_phase: phase, completed_checks: checks }));
    throw new Error("Event integration failed; no SQL, credential, or payload details were logged");
  } finally {
    await sql(
      "DELETE FROM app_tracking.event_batches_v1 WHERE tool_id='test-events'; DELETE FROM app_tracking.event_quotas_v1 WHERE tool_id='test-events'; DELETE FROM app_tracking.event_catalog_v1 WHERE tool_id='test-events'; DELETE FROM app_tracking.event_tombstone_quotas_v1 WHERE tool_id='ferriki';",
    );
    for (const identity of identities)
      await sql(`DELETE FROM app_tracking.event_batches_v1 WHERE tool_id='ferriki' AND installation_id=${q(identity)};
      DELETE FROM app_tracking.event_installations_v1 WHERE tool_id='ferriki' AND installation_id=${q(identity)};
      DELETE FROM app_tracking.event_deleted_installations_v1 WHERE tool_id='ferriki' AND installation_id=${q(identity)};
      DELETE FROM app_tracking.event_quotas_v1 WHERE tool_id='ferriki' AND principal=${q(identity)};`);
  }
}
