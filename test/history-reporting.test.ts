import assert from "node:assert/strict";
import test from "node:test";
import { historyQuery, checkedHistory, checkedPublicUsage } from "../src/reporting/history.ts";
import { createReportingHandler } from "../src/reporting/handler.ts";
import { createHistoryPermissionHandler } from "../src/telemetry/history.ts";
import { reportingFixtureAuth, usageFixture } from "./fixtures/reporting.ts";
import { historyFixture, publicUsageFixture } from "./fixtures/history.ts";
const url =
  "https://stats.example/v1/admin/history?from=2026-01-01&until=2026-10-01&tool=all&stream=legacy&mode=local&metric=cli.invocation";
const authorized = () => new Request(url, { headers: { cookie: "reporting-fixture=active" } });

test("monthly history is authenticated, bounded to whole months, and preserves unavailable states", async () => {
  let calls = 0;
  const handler = createReportingHandler(() => {
    calls++;
    return { usage: async (q) => usageFixture(q), history: async (q) => historyFixture(q) };
  }, reportingFixtureAuth());
  assert.equal((await handler(new Request(url))).status, 401);
  assert.equal(calls, 0);
  const response = await handler(authorized());
  assert.equal(response.status, 200);
  assert.match(response.headers.get("cache-control")!, /private.*no-store/);
  const data = await response.json();
  assert.equal(data.retention_months, 24);
  assert.equal(data.months[0].data, null);
  assert.equal(data.months[0].state, "incomplete");
  const query = historyQuery(new URL(url));
  for (const suffix of ["&project=x", "&from=2026-02-01", "&group=version"]) {
    assert.throws(() => historyQuery(new URL(url + suffix)));
  }
  for (const range of ["from=2023-01-01&until=2026-10-01", "from=2026-01-02&until=2026-02-01"]) {
    assert.throws(() => historyQuery(new URL("https://example.test/?" + range)));
  }
  const input = historyFixture(query);
  assert.ok(
    !JSON.stringify(checkedHistory({ ...input, installation_id: "secret" }, query)).includes(
      "secret",
    ),
  );
  const invalid = structuredClone(input);
  invalid.months[0]!.data = {
    count: "1",
    monthly_installations: "1",
    monthly_projects: "1",
    breakdowns: [],
    suppressed_breakdowns: [],
  };
  assert.throws(() => checkedHistory(invalid, query));
});

test("the fixed public projection skips maintainer auth and never exports private breakdowns or identifiers", async () => {
  const auth = reportingFixtureAuth();
  auth.check = async () => {
    throw new Error("Public response must not depend on a session");
  };
  const fixture = publicUsageFixture();
  const handler = createReportingHandler(
    () => ({
      usage: async (q) => usageFixture(q),
      publicUsage: async () => ({
        ...fixture,
        token_hash: "secret",
        series: fixture.series.map((row) => ({
          ...row,
          project_id: "secret",
          breakdowns: ["secret"],
        })),
      }),
    }),
    auth,
  );
  const response = await handler(
    new Request("https://stats.example/v1/public/usage", {
      headers: { cookie: "untrusted", authorization: "Bearer untrusted" },
    }),
  );
  assert.equal(response.status, 200);
  assert.equal(response.headers.get("cache-control"), "public, max-age=60, s-maxage=300");
  assert.equal(response.headers.get("cdn-cache-control"), "public, max-age=300");
  assert.equal(response.headers.get("surrogate-control"), "max-age=300");
  assert.equal(response.headers.get("set-cookie"), null);
  assert.equal(response.headers.get("vary"), null);
  const value = await response.json();
  assert.ok(!JSON.stringify(value).includes("secret"));
  assert.equal(value.series[0].count, "240");
  const badRequest = await handler(
    new Request("https://stats.example/v1/public/usage?tool=palamedes"),
  );
  assert.equal(badRequest.status, 400);
  assert.equal(badRequest.headers.get("cache-control"), "no-store");
  assert.throws(() =>
    checkedPublicUsage({ ...fixture, series: [{ ...fixture.series[0], count: "241" }] }),
  );
  const disabled = createReportingHandler(
    () => ({
      usage: async (q) => usageFixture(q),
      publicUsage: async () => ({ error: "not_found" }),
    }),
    auth,
  );
  const disabledResponse = await disabled(new Request("https://stats.example/v1/public/usage"));
  assert.equal(disabledResponse.status, 404);
  assert.equal(disabledResponse.headers.get("cache-control"), "no-store");
});

test("public usage caches successful responses within TTL, coalesces concurrent reads, never caches errors, and falls back to the last good body", async () => {
  const auth = reportingFixtureAuth();
  let now = Date.parse("2026-10-22T09:00:00.000Z");
  let queries = 0;
  let mode: "ok" | "error" | "not_found" = "ok";
  let release: (() => void) | undefined;
  let gate: Promise<void> | undefined;
  const fixture = publicUsageFixture();
  const handler = createReportingHandler(
    () => ({
      usage: async (q) => usageFixture(q),
      publicUsage: async () => {
        queries++;
        if (gate) await gate;
        if (mode === "error") throw new Error("synthetic db failure");
        if (mode === "not_found") return { error: "not_found" };
        return {
          ...fixture,
          series: fixture.series.map((row, index) =>
            index === 0 ? { ...row, count: String(240 + queries * 10) } : row,
          ),
        };
      },
    }),
    auth,
    { now: () => now },
  );

  // Concurrent cold requests coalesce into a single DB query.
  gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const concurrent = [
    handler(new Request("https://stats.example/v1/public/usage")),
    handler(new Request("https://stats.example/v1/public/usage")),
    handler(new Request("https://stats.example/v1/public/usage")),
  ];
  assert.equal(queries, 1);
  release?.();
  gate = undefined;
  for (const response of await Promise.all(concurrent)) {
    assert.equal(response.status, 200);
    assert.equal(response.headers.get("cache-control"), "public, max-age=60, s-maxage=300");
    assert.equal((await response.json()).series[0].count, "250");
  }

  // Subsequent requests within the 300s TTL reuse the cached response without querying the DB.
  now += 299_999;
  const cached = await handler(new Request("https://stats.example/v1/public/usage"));
  assert.equal(cached.status, 200);
  assert.equal((await cached.json()).series[0].count, "250");
  assert.equal(queries, 1);

  // Once the TTL expires, the next request re-queries the DB.
  now += 1;
  const refreshed = await handler(new Request("https://stats.example/v1/public/usage"));
  assert.equal(refreshed.status, 200);
  assert.equal((await refreshed.json()).series[0].count, "260");
  assert.equal(queries, 2);

  // A database failure falls back to the last good body with a short shared
  // lifetime; the fallback is not cached as a fresh success.
  now += 300_000;
  mode = "error";
  const failed = await handler(new Request("https://stats.example/v1/public/usage"));
  assert.equal(failed.status, 200);
  assert.equal(failed.headers.get("cache-control"), "public, max-age=60, s-maxage=60");
  assert.equal(failed.headers.get("cdn-cache-control"), "public, max-age=60");
  assert.equal((await failed.json()).series[0].count, "260");
  assert.equal(queries, 3);
  const failedAgain = await handler(new Request("https://stats.example/v1/public/usage"));
  assert.equal(failedAgain.status, 200);
  assert.equal(queries, 4, "A stale fallback must not suppress the next database read");

  // 404 responses are never cached and drop the retained body, so a later
  // failure cannot resurface withdrawn totals.
  mode = "not_found";
  const missing = await handler(new Request("https://stats.example/v1/public/usage"));
  assert.equal(missing.status, 404);
  assert.equal(missing.headers.get("cache-control"), "no-store");
  assert.equal(queries, 5);
  const missingAgain = await handler(new Request("https://stats.example/v1/public/usage"));
  assert.equal(missingAgain.status, 404);
  assert.equal(queries, 6, "404 responses must not be cached");
  mode = "error";
  const unavailable = await handler(new Request("https://stats.example/v1/public/usage"));
  assert.equal(unavailable.status, 503);
  assert.equal(unavailable.headers.get("cache-control"), "no-store");
  assert.equal(queries, 7);

  mode = "ok";
  const recovered = await handler(new Request("https://stats.example/v1/public/usage"));
  assert.equal(recovered.status, 200);
  assert.equal((await recovered.json()).series[0].count, "320");
  assert.equal(queries, 8);

  // The fallback is bounded: a body older than 24 hours is no longer served.
  now += 86_400_000;
  mode = "error";
  const expired = await handler(new Request("https://stats.example/v1/public/usage"));
  assert.equal(expired.status, 503);
  assert.equal(expired.headers.get("cache-control"), "no-store");
  assert.equal(queries, 9);
});

test("historical-retention permission requires its own bounded authenticated request and exact acknowledgement", async () => {
  const id = "a".repeat(64),
    token = "b".repeat(64),
    changedAt = Date.now();
  let calls = 0;
  const handler = createHistoryPermissionHandler({
    async setHistoryPermission(tool, stream, receivedId, hash, enabled, at) {
      calls++;
      assert.equal(tool, "ferriki");
      assert.equal(stream, "events");
      assert.equal(receivedId, id);
      assert.notEqual(hash, token);
      assert.equal(hash.length, 64);
      return { result: { status: "updated", enabled, changed_at: at } };
    },
  });
  const body = {
    schema_version: 1,
    revision: "monthly-history-v1",
    enabled: true,
    changed_at: changedAt,
  };
  const request = (payload: unknown = body, headers: Record<string, string> = {}) =>
    new Request("https://api.example/v1/history-permissions/events/" + id, {
      method: "PUT",
      headers: {
        "Content-Type": "application/json",
        "App-Tracking-Tool": "ferriki",
        Authorization: "Bearer " + token,
        ...headers,
      },
      body: typeof payload === "string" ? payload : JSON.stringify(payload),
    });
  assert.equal((await handler(request(body, { Authorization: "wrong" }))).status, 401);
  assert.equal(calls, 0);
  assert.equal((await handler(request({ ...body, profile_id: "must-not-link" }))).status, 400);
  assert.equal((await handler(request('{"enabled":true,"enabled":false}'))).status, 400);
  const response = await handler(request());
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), body);
  assert.equal(calls, 1);
  assert.equal((await handler(request(body, { Cookie: "ambient-session" }))).status, 400);
  assert.equal(calls, 1);
});

test("the runtime history switch blocks extended retention grants without blocking withdrawal", async () => {
  let calls = 0;
  const handler = createHistoryPermissionHandler(
    {
      async setHistoryPermission(_tool, _stream, _id, _hash, enabled, changed_at) {
        calls++;
        return { result: { status: "updated", enabled, changed_at } };
      },
    },
    false,
  );
  const send = (enabled: boolean) =>
    handler(
      new Request("https://api.example/v1/history-permissions/events/" + "a".repeat(64), {
        method: "PUT",
        headers: {
          "App-Tracking-Tool": "dalo",
          Authorization: "Bearer " + "b".repeat(64),
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          schema_version: 1,
          revision: "monthly-history-v1",
          enabled,
          changed_at: Date.now(),
        }),
      }),
    );
  assert.equal((await send(true)).status, 404);
  assert.equal(calls, 0);
  assert.equal((await send(false)).status, 200);
  assert.equal(calls, 1);
});

test("publication requires its own route, revision, runtime switch and exact acknowledgement", async () => {
  let calls = 0;
  const storage = {
    async setHistoryPermission(
      _tool: string,
      _stream: string,
      _id: string,
      _hash: string,
      enabled: boolean,
      changed_at: number,
    ) {
      calls++;
      return { result: { status: "updated", enabled, changed_at } };
    },
  };
  const handler = createHistoryPermissionHandler(storage, true, "public");
  const request = (revision = "public-usage-v1", enabled = true) =>
    new Request("https://api.example/v1/public-permissions/events/" + "a".repeat(64), {
      method: "PUT",
      headers: {
        "App-Tracking-Tool": "palamedes",
        Authorization: "Bearer " + "b".repeat(64),
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ schema_version: 1, revision, enabled, changed_at: 1 }),
    });
  assert.equal((await handler(request("monthly-history-v1"))).status, 400);
  assert.equal(calls, 0);
  const response = await handler(request());
  assert.equal(response.status, 200);
  assert.equal(response.headers.get("cache-control"), "no-store");
  assert.deepEqual(await response.json(), {
    schema_version: 1,
    revision: "public-usage-v1",
    enabled: true,
    changed_at: 1,
  });
  const disabled = createHistoryPermissionHandler(storage, false, "public");
  assert.equal((await disabled(request())).status, 404);
  assert.equal((await disabled(request("public-usage-v1", false))).status, 200);
});
