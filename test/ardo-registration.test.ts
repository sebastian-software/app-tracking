import assert from "node:assert/strict";
import test from "node:test";
import { checkedEvents, eventQuery } from "../src/reporting/events.ts";
import { checkedHistory, checkedPublicUsage, historyQuery } from "../src/reporting/history.ts";
import { checkedProfiles } from "../src/reporting/profiles.ts";
import { serviceQuery } from "../src/reporting/service-requests.ts";
import { createHistoryPermissionHandler } from "../src/telemetry/history.ts";
import { createProfileHandler } from "../src/telemetry/profiles.ts";
import { eventFixture } from "./fixtures/events.ts";
import { historyFixture, publicUsageFixture } from "./fixtures/history.ts";
import { profileFixture } from "./fixtures/profiles.ts";

test("Ardo reporting accepts generic invocations and version requests, but no legacy stream", () => {
  const query = eventQuery(
    new URL(
      "https://example.test/?from=2026-10-01&until=2026-10-02&tool=ardo&metric=cli.invocation",
    ),
  );
  const events = checkedEvents(eventFixture(query), query);
  assert.equal(events.dimensions[0]!.value, "build");
  assert.equal(events.versions[0]!.tool_id, "ardo");
  const historyURL = new URL(
    "https://example.test/?from=2026-01-01&until=2026-10-01&tool=ardo&stream=events&metric=cli.invocation",
  );
  const history = historyQuery(historyURL);
  assert.ok(
    checkedHistory(historyFixture(history), history).months.every((row) => row.tool_id === "ardo"),
  );
  historyURL.searchParams.set("stream", "legacy");
  assert.throws(() => historyQuery(historyURL));
  assert.equal(
    serviceQuery(new URL("https://example.test/?from=2026-10-01&until=2026-10-02&tool=ardo")).tool,
    "ardo",
  );
});

test("Ferrolex reporting accepts invocations and downloads, but no legacy stream", () => {
  const eventURL = new URL(
    "https://example.test/?from=2026-10-01&until=2026-10-02&tool=ferrolex&metric=cli.invocation",
  );
  const historyURL = new URL(
    "https://example.test/?from=2026-01-01&until=2026-10-01&tool=ferrolex&stream=events",
  );
  for (const [metric, value] of [
    ["cli.invocation", "check"],
    ["resource.download", "dictionary"],
  ] as const) {
    eventURL.searchParams.set("metric", metric);
    const query = eventQuery(eventURL);
    const events = checkedEvents(eventFixture(query), query);
    assert.equal(events.dimensions[0]!.value, value);
    assert.equal(events.versions[0]!.tool_id, "ferrolex");
    historyURL.searchParams.set("metric", metric);
    const history = historyQuery(historyURL);
    const months = checkedHistory(historyFixture(history), history).months;
    assert.equal(months.length, 9);
    assert.ok(months.every((row) => row.tool_id === "ferrolex"));
  }
  historyURL.searchParams.set("metric", "cli.invocation");
  historyURL.searchParams.set("stream", "legacy");
  assert.throws(() => historyQuery(historyURL));
  assert.equal(
    serviceQuery(new URL("https://example.test/?from=2026-10-01&until=2026-10-02&tool=ferrolex"))
      .tool,
    "ferrolex",
  );
});

test("a history of all tools has room for 24 months of every tool with invocations", () => {
  const query = historyQuery(
    new URL(
      "https://example.test/?from=2024-10-01&until=2026-10-01&tool=all&stream=events&metric=cli.invocation",
    ),
  );
  const { months } = checkedHistory(historyFixture(query), query);
  assert.equal(months.length, 4 * 24);
  assert.deepEqual(
    new Set(months.map((row) => row.tool_id)),
    new Set(["ardo", "dalo", "ferrolex", "palamedes"]),
  );
});

test("profile reports accommodate all combinations of the five registered tools", () => {
  const query = { from: "2026-10-01", until: "2026-10-02" };
  const tools = ["ardo", "dalo", "ferriki", "ferrolex", "palamedes"];
  const combinations = Array.from({ length: 31 }, (_, i) => ({
    tools: tools.filter((_, bit) => ((i + 1) & (1 << bit)) !== 0),
    profiles: "1",
  }));
  const value = {
    ...profileFixture(query),
    combinations,
    totals: { profiles: "31", installations: "80", projects: "0" },
  };
  assert.equal(checkedProfiles(value, query).combinations.length, 31);
  assert.throws(() =>
    checkedProfiles({ ...value, combinations: [...combinations, combinations[0]] }, query),
  );
});

test("the public projection can validate 24 months of every registered stream and context", () => {
  const fixture = publicUsageFixture();
  const scopes = [
    ["dalo", "legacy", "cli.invocation"],
    ["palamedes", "legacy", "cli.invocation"],
    ["ardo", "events", "cli.invocation"],
    ["dalo", "events", "cli.invocation"],
    ["palamedes", "events", "cli.invocation"],
    ["ferriki", "events", "language.use"],
    ["ferriki", "events", "resource.download"],
    ["ferrolex", "events", "cli.invocation"],
    ["ferrolex", "events", "resource.download"],
  ];
  const series = scopes.flatMap(([tool_id, stream, metric]) =>
    ["local", "ci"].flatMap((mode) =>
      Array.from({ length: 24 }, (_, i) => ({
        ...fixture.series[0]!,
        tool_id: tool_id!,
        stream: stream!,
        metric: metric!,
        mode,
        month: new Date(Date.UTC(2024, i, 1)).toISOString().slice(0, 10),
      })),
    ),
  );
  assert.equal(checkedPublicUsage({ ...fixture, series }).series.length, 432);
});

for (const tool of ["ardo", "ferrolex"])
  test(`${tool} has the same independent history, publication, and profile permission routes`, async () => {
    const id = "a".repeat(64),
      token = "b".repeat(64),
      profile = "c".repeat(64),
      at = Date.now();
    const request = (path: string, revision: string, extra = {}, target = `events/${id}`) =>
      new Request(`https://example.test/v1/${path}/${target}`, {
        method: "PUT",
        headers: {
          "App-Tracking-Tool": tool,
          "Content-Type": "application/json",
          Authorization: `Bearer ${token}`,
        },
        body: JSON.stringify({
          schema_version: 1,
          revision,
          enabled: true,
          changed_at: at,
          ...extra,
        }),
      });
    let calls = 0;
    const storage = {
      async setHistoryPermission(
        receivedTool: string,
        stream: string,
        received: string,
        _hash: string,
        enabled: boolean,
        changed_at: number,
      ) {
        calls++;
        assert.equal(receivedTool, tool);
        assert.equal(stream, "events");
        assert.equal(received, id);
        return { result: { status: "updated", enabled, changed_at } };
      },
    };
    for (const kind of ["history", "public"] as const) {
      const revision = kind === "history" ? "monthly-history-v1" : "public-usage-v1";
      const handler = createHistoryPermissionHandler(storage, true, kind);
      const response = await handler(request(`${kind}-permissions`, revision));
      assert.equal(response.status, 200);
      const legacy = await handler(
        request(`${kind}-permissions`, revision, {}, "legacy/01900000-0000-7000-8000-000000000000"),
      );
      assert.equal(legacy.status, 400);
    }
    assert.equal(calls, 2);
    const handler = createProfileHandler({
      async setProfileLink(receivedTool, _id, _hash, enabled, changed_at, profile_id) {
        calls++;
        assert.equal(receivedTool, tool);
        return { result: { status: "updated", enabled, changed_at, profile_id } };
      },
      async resetProfile() {
        throw new Error("Must not reset a shared profile");
      },
    });
    assert.equal(
      (
        await handler(
          request("profile-links", "profile-linking-v1", {
            profile_id: profile,
            profile_token: token,
          }),
        )
      ).status,
      200,
    );
    assert.equal(calls, 3);
  });
