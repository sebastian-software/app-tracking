import assert from "node:assert/strict";
import test from "node:test";
import { createHandler } from "../src/handler.ts";
import { createServiceMetrics, type VersionObservation } from "../src/service-metrics.ts";
import { metricsDocument, NOW, path, request } from "./helpers.ts";
import { createStorage } from "../src/storage/database.ts";
import { createVersionCache } from "../src/version-cache.ts";

test("functional version statistics contain only reviewed route and response categories", async () => {
  const observations: VersionObservation[] = [];
  const handle = createHandler(
    { now: () => NOW, fetch: async () => Response.json(metricsDocument()) },
    (value) => {
      observations.push(value);
    },
  );
  const response = await handle(
    request(path, {
      headers: {
        "X-Forwarded-For": "192.0.2.10",
        "User-Agent": "private-device",
        Cookie: "private=1",
        Authorization: "Bearer private",
        "X-Installation-ID": "private",
      },
    }),
  );
  assert.equal(response.status, 200);
  assert.deepEqual(observations, [
    { tool: "dalo", distribution: "npm", channel: "stable", status: 200 },
  ]);
  assert.equal(
    (await handle(request(path, { headers: { "If-None-Match": response.headers.get("etag")! } })))
      .status,
    304,
  );
  assert.equal(observations[1]?.status, 304);
  for (const name of ["DNT", "Sec-GPC"])
    assert.equal((await handle(request(path, { headers: { [name]: "1" } }))).status, 200);
  for (const route of ["/health", path + "?private=1", "/v1/versions/private/npm/stable", "/admin"])
    await handle(request(route));
  assert.equal(observations.length, 2);
  const unavailable = createHandler(
    { now: () => NOW, fetch: async () => new Response(null, { status: 404 }) },
    (value) => {
      observations.push(value);
    },
  );
  assert.equal((await unavailable(request(path))).status, 503);
  assert.equal(observations[2]?.status, 503);
  const throwing = createHandler(
    { now: () => NOW, fetch: async () => Response.json(metricsDocument()) },
    () => {
      throw new Error("statistics unavailable");
    },
  );
  assert.equal((await throwing(request(path))).status, 200);
});

test("version statistics extract stable product versions for every catalog tool and reject mismatches", async () => {
  const versions: (string | undefined)[] = [];
  const handle = createHandler(
    { now: () => NOW, fetch: async () => Response.json(metricsDocument()) },
    (value) => versions.push(value.clientVersion),
  );
  const palamedesRoute = "/v1/versions/palamedes/github/stable";
  for (const agent of [
    "Palamedes/2.1.1",
    "Palamedes/2.1.1+local",
    "Palamedes/2.1.1 suffix",
    "Palamedes/2.1.1, Palamedes/2.1.1",
    "Palamedes/02.1.1",
    "Palamedes/2.12345.1",
  ]) {
    assert.equal(
      (await handle(request(palamedesRoute, { headers: { "User-Agent": agent } }))).status,
      200,
    );
  }
  // Mismatched product token on another tool's route must not parse.
  await handle(request(path, { headers: { "User-Agent": "Palamedes/2.1.1" } }));
  // Matching product tokens for Dalo and Ardo parse cleanly.
  await handle(request(path, { headers: { "User-Agent": "Dalo/1.4.2" } }));
  await handle(
    request("/v1/versions/ardo/github/stable", { headers: { "User-Agent": "Ardo/0.9.0" } }),
  );
  for (const name of ["DNT", "Sec-GPC"])
    await handle(
      request(palamedesRoute, { headers: { "User-Agent": "Palamedes/2.1.1", [name]: "1" } }),
    );
  assert.deepEqual(versions, [
    "2.1.1",
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    "1.4.2",
    "0.9.0",
  ]);
});

test("repository-device values require a matching catalog agent and respect privacy signals", async () => {
  const values: VersionObservation[] = [];
  const handle = createHandler(
    { now: () => NOW, fetch: async () => Response.json(metricsDocument()) },
    (value) => values.push(value),
  );
  const route = "/v1/versions/palamedes/github/stable";
  const agent = "Palamedes/2.1.1 (macos/15.5; ci=0)";
  const daloAgent = "Dalo/1.4.2 (macos/15.5; ci=0)";
  const pair = "ab".repeat(32);
  for (const [url, userAgent, digest] of [
    [route, agent, pair],
    [path, daloAgent, pair],
    [route, agent, pair.toUpperCase()],
    [route, agent, pair + ", " + pair],
    [route, agent, "https://example.com/private/repository"],
    [route, agent, pair.slice(1)],
    [route, "Palamedes/2.1.1 (macos/15.5)", pair],
    [path, agent, pair],
  ] as const) {
    assert.equal(
      (
        await handle(
          request(url, {
            headers: { "User-Agent": userAgent, "App-Tracking-Repository-Device": digest },
          }),
        )
      ).status,
      200,
    );
  }
  for (const header of ["DNT", "Sec-GPC"]) {
    await handle(
      request(route, {
        headers: { "User-Agent": agent, "App-Tracking-Repository-Device": pair, [header]: "1" },
      }),
    );
  }
  assert.deepEqual(
    values.map((value) => value.repositoryDevice),
    [pair, pair, ...Array(6).fill(undefined)],
  );
  assert.equal(values[2]?.clientVersion, "2.1.1");
});

test("operating system breakdown is limited to the exact catalog agent format", async () => {
  const values: VersionObservation[] = [];
  const handle = createHandler(
    { now: () => NOW, fetch: async () => Response.json(metricsDocument()) },
    (value) => values.push(value),
  );
  const route = "/v1/versions/dalo/github/stable";
  for (const platform of [
    "macos/15.5",
    "windows/10.0.26100",
    "linux-ubuntu/24.4",
    "linux-arch/unknown",
    "linux/unknown",
    "other/unknown",
  ]) {
    await handle(request(route, { headers: { "User-Agent": "Dalo/1.4.2 (" + platform + ")" } }));
    assert.equal(values.at(-1)?.platform, platform);
    assert.equal(values.at(-1)?.clientVersion, "1.4.2");
  }
  for (const value of [
    "linux-private/2",
    "linux/6.7",
    "macos/15.0.1.2",
    "windows/10.0.123456",
    "macos/15.05",
    "linux-ubuntu/24.4 private",
    "windows/10.0.26100; host=private",
  ]) {
    await handle(request(route, { headers: { "User-Agent": "Dalo/1.4.2 (" + value + ")" } }));
    assert.equal(values.at(-1)?.platform, undefined);
    assert.equal(values.at(-1)?.clientVersion, undefined);
  }
  const total = values.length;
  for (const name of ["DNT", "Sec-GPC"])
    await handle(
      request(route, { headers: { "User-Agent": "Dalo/1.4.2 (macos/15.5)", [name]: "1" } }),
    );
  assert.equal(values.length, total);
});

test("CI and Node.js observations count only explicit bounded values", async () => {
  const values: VersionObservation[] = [];
  const handle = createHandler(
    { now: () => NOW, fetch: async () => Response.json(metricsDocument()) },
    (value) => values.push(value),
  );
  const route = "/v1/versions/palamedes/github/stable";
  for (const [suffix, expected] of [
    ["", [undefined, undefined]],
    ["; ci=0", [false, undefined]],
    ["; ci=1; nodejs/24", [true, 24]],
    ["; ci=1; nodejs/24.2", [undefined, undefined]],
    ["; ci=2; nodejs/24", [undefined, undefined]],
    ["; ci=1; nodejs/024", [undefined, undefined]],
    ["; ci=1; nodejs/1000", [undefined, undefined]],
    ["; nodejs/24", [undefined, undefined]],
    ["; ci=1; job=private", [undefined, undefined]],
  ] as const) {
    await handle(
      request(route, { headers: { "User-Agent": "Palamedes/2.1.1 (macos/15.5" + suffix + ")" } }),
    );
    assert.deepEqual([values.at(-1)?.ci, values.at(-1)?.nodeMajor], expected);
  }
  const total = values.length;
  for (const name of ["DNT", "Sec-GPC"])
    await handle(
      request(route, {
        headers: { "User-Agent": "Palamedes/2.1.1 (macos/15.5; ci=1; nodejs/24)", [name]: "1" },
      }),
    );
  assert.equal(values.length, total);
});

test("statistics do not wait for writes, bound pending work, and recover after failure", async () => {
  const work: Promise<unknown>[] = [];
  let release: () => void = () => {};
  const blocked = new Promise<void>((resolve) => {
    release = resolve;
  });
  let calls = 0;
  let failures = 0;
  const observer = createServiceMetrics(
    () => ({
      async countVersionRequest(value, signal) {
        calls++;
        assert.deepEqual(Object.keys(value).sort(), ["channel", "distribution", "status", "tool"]);
        assert.ok(signal instanceof AbortSignal);
        await blocked;
        throw new Error("synthetic storage outage");
      },
    }),
    (pending) => {
      work.push(pending);
    },
    () => {
      failures++;
    },
  );
  const handle = createHandler(
    { now: () => NOW, fetch: async () => Response.json(metricsDocument()) },
    observer,
  );
  for (let i = 0; i < 10; i++) assert.equal((await handle(request(path))).status, 200);
  assert.equal(calls, 8);
  assert.equal(work.length, 8);
  release();
  await Promise.all(work);
  assert.equal((await handle(request(path))).status, 200);
  await Promise.all(work);
  assert.equal(calls, 9);
  assert.equal(failures, 1);
});

test("dropped statistics observations surface as a rate-limited count", async () => {
  const work: Promise<unknown>[] = [];
  let release: () => void = () => {};
  let blocked = new Promise<void>((resolve) => {
    release = resolve;
  });
  let clock = NOW;
  const notices: number[] = [];
  const observer = createServiceMetrics(
    () => ({
      async countVersionRequest() {
        await blocked;
      },
    }),
    (pending) => {
      work.push(pending);
    },
    undefined,
    (count) => {
      notices.push(count);
    },
    () => clock,
  );
  const observation: VersionObservation = {
    tool: "palamedes",
    distribution: "github",
    channel: "stable",
    status: 200,
  };
  for (let i = 0; i < 12; i++) observer(observation);
  assert.equal(work.length, 8);
  // The first drop reports at once; later drops in the window accumulate.
  assert.deepEqual(notices, [1]);
  release();
  await Promise.all(work);
  assert.deepEqual(notices, [1], "Accumulated drops wait for the notice window");
  blocked = new Promise<void>((resolve) => {
    release = resolve;
  });
  for (let i = 0; i < 8; i++) observer(observation);
  clock += 60_000;
  release();
  await Promise.all(work);
  assert.deepEqual(notices, [1, 3], "Completed work reports drops once the window has passed");
  observer(observation);
  await Promise.all(work);
  assert.deepEqual(notices, [1, 3], "No drops means no further notice");
});

test("edge cache hits count each request's validated agent through the generalized SQL adapter", async () => {
  const calls: { query: string; params: (string | null)[] }[] = [];
  const original = globalThis.fetch;
  globalThis.fetch = async (_input, init) => {
    calls.push(JSON.parse(String(init?.body)));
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
    const background = (work: Promise<unknown>) => {
      pending.push(work);
    };
    const storage = createStorage(
      "postgresql://synthetic:synthetic@fixture.pg.psdb.cloud/postgres",
    );
    const observer = createServiceMetrics(() => storage, background);
    const entries = new Map<string, Response>();
    const cache = createVersionCache(
      async () => ({
        async match(key) {
          return entries.get(key.url)?.clone();
        },
        async put(key, value) {
          assert.deepEqual([...key.headers], []);
          entries.set(key.url, value.clone());
        },
      }),
      background,
    );
    let upstream = 0;
    const handle = createHandler(
      {
        now: () => NOW,
        fetch: async () => {
          upstream++;
          return Response.json(metricsDocument());
        },
      },
      observer,
      () => cache,
    );
    const route = "/v1/versions/palamedes/github/stable";
    const daloRoute = "/v1/versions/dalo/npm/stable";
    const local = "Palamedes/2.1.1 (macos/15.5; ci=0; nodejs/24)";
    const ci = "Palamedes/2.2.0 (linux-ubuntu/24.4; ci=1)";
    const daloLocal = "Dalo/1.4.2 (macos/15.5; ci=0)";
    const first = await handle(
      request(route, {
        headers: {
          "User-Agent": local,
          "App-Tracking-Repository-Device": "ab".repeat(32),
          "X-Forwarded-For": "192.0.2.3",
          Cookie: "private=value",
        },
      }),
    );
    assert.equal(first.status, 200);
    assert.equal(first.headers.get("x-app-version-cache"), "MISS");
    assert.equal(first.headers.get("cache-control"), "no-cache");
    await Promise.all(pending);
    const hit = await handle(
      request(route, {
        headers: { "User-Agent": ci, "If-None-Match": first.headers.get("etag")! },
      }),
    );
    assert.equal(hit.status, 304);
    assert.equal(hit.headers.get("x-app-version-cache"), "HIT");
    const daloResponse = await handle(
      request(daloRoute, {
        headers: {
          "User-Agent": daloLocal,
          "App-Tracking-Repository-Device": "cd".repeat(32),
        },
      }),
    );
    assert.equal(daloResponse.status, 200);
    for (const optOut of ["DNT", "Sec-GPC"]) {
      const excluded = await handle(
        request(route, { headers: { "User-Agent": ci, [optOut]: "1" } }),
      );
      assert.equal(excluded.status, 200);
      assert.equal(excluded.headers.get("x-app-version-cache"), "HIT");
    }
    assert.equal(
      (await handle(request(route + "?invalid=1", { headers: { "User-Agent": ci } }))).status,
      400,
    );
    await Promise.all(pending);
    assert.equal(upstream, 1);
    assert.deepEqual(calls, [
      {
        query:
          "SELECT app_tracking.count_tool_service_request_v1($1,$2,$3,$4,$5,$6,$7,$8,$9) AS result",
        params: [
          "palamedes",
          "github",
          "stable",
          "200",
          "2.1.1",
          "macos/15.5",
          "false",
          "24",
          "ab".repeat(32),
        ],
      },
      {
        query:
          "SELECT app_tracking.count_tool_service_request_v1($1,$2,$3,$4,$5,$6,$7,$8,$9) AS result",
        params: [
          "palamedes",
          "github",
          "stable",
          "304",
          "2.2.0",
          "linux-ubuntu/24.4",
          "true",
          null,
          null,
        ],
      },
      {
        query:
          "SELECT app_tracking.count_tool_service_request_v1($1,$2,$3,$4,$5,$6,$7,$8,$9) AS result",
        params: [
          "dalo",
          "npm",
          "stable",
          "200",
          "1.4.2",
          "macos/15.5",
          "false",
          null,
          "cd".repeat(32),
        ],
      },
    ]);
  } finally {
    globalThis.fetch = original;
  }
});

test("out-of-bounds update versions route to the base route counter without storage errors", async () => {
  const calls: { query: string; params: (string | null)[] }[] = [];
  const original = globalThis.fetch;
  globalThis.fetch = async (_input, init) => {
    calls.push(JSON.parse(String(init?.body)));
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
    let failures = 0;
    const storage = createStorage(
      "postgresql://synthetic:synthetic@fixture.pg.psdb.cloud/postgres",
    );
    const observer = createServiceMetrics(
      () => storage,
      (work) => {
        pending.push(work);
      },
      () => {
        failures++;
      },
    );
    const handle = createHandler(
      { now: () => NOW, fetch: async () => Response.json(metricsDocument()) },
      observer,
    );
    const pair = "ab".repeat(32);
    const requests: Record<string, string>[] = [
      {
        "User-Agent": "Dalo/0.0.0 (macos/15.5; ci=0)",
        "App-Tracking-Repository-Device": pair,
      },
      { "User-Agent": "Dalo/100.0.0" },
      { "User-Agent": "Dalo/1.100.0 (macos/15.5; ci=1; nodejs/24)" },
      { "User-Agent": "Dalo/1.0.1000" },
      { "User-Agent": "Dalo/0.0.1" },
      {
        "User-Agent": "Dalo/99.99.999 (macos/15.5; ci=0)",
        "App-Tracking-Repository-Device": pair,
      },
      { "User-Agent": "Dalo/100.0.0", DNT: "1" },
      { "User-Agent": "Dalo/100.0.0", "Sec-GPC": "1" },
      { "User-Agent": "Dalo/99.99.999", DNT: "1" },
      { "User-Agent": "Dalo/99.99.999", "Sec-GPC": "1" },
    ];
    for (const headers of requests) {
      assert.equal((await handle(request(path, { headers }))).status, 200);
    }
    await Promise.all(pending);
    assert.equal(failures, 0);
    const baseCall = {
      query: "SELECT app_tracking.count_version_request_v1($1,$2,$3,$4) AS result",
      params: ["dalo", "npm", "stable", "200"],
    };
    assert.deepEqual(calls, [
      baseCall,
      baseCall,
      baseCall,
      baseCall,
      {
        query:
          "SELECT app_tracking.count_tool_service_request_v1($1,$2,$3,$4,$5,$6,$7,$8,$9) AS result",
        params: ["dalo", "npm", "stable", "200", "0.0.1", null, null, null, null],
      },
      {
        query:
          "SELECT app_tracking.count_tool_service_request_v1($1,$2,$3,$4,$5,$6,$7,$8,$9) AS result",
        params: ["dalo", "npm", "stable", "200", "99.99.999", "macos/15.5", "false", null, pair],
      },
    ]);
  } finally {
    globalThis.fetch = original;
  }
});

test("storage adapter filters out-of-bounds client versions before choosing count_tool_service_request_v1", async () => {
  const calls: { query: string; params: (string | null)[] }[] = [];
  const original = globalThis.fetch;
  globalThis.fetch = async (_input, init) => {
    calls.push(JSON.parse(String(init?.body)));
    return Response.json({
      fields: [{ name: "result", dataTypeID: 3802 }],
      rows: [[JSON.stringify({ status: "counted" })]],
      rowCount: 1,
      command: "SELECT",
      rowAsArray: true,
    });
  };
  try {
    const storage = createStorage(
      "postgresql://synthetic:synthetic@fixture.pg.psdb.cloud/postgres",
    );
    const pair = "cd".repeat(32);
    for (const clientVersion of ["0.0.0", "100.0.0", "1.100.0", "1.0.1000", "99.99.999"]) {
      await storage.countVersionRequest(
        {
          tool: "dalo",
          distribution: "npm",
          channel: "stable",
          status: 200,
          clientVersion,
          platform: "macos/15.5",
          ci: false,
          nodeMajor: 24,
          repositoryDevice: pair,
        },
        AbortSignal.timeout(1000),
      );
    }
    await storage.countVersionRequest(
      { tool: "dalo", distribution: "npm", channel: "stable", status: 304, stale: true },
      AbortSignal.timeout(1000),
    );
    const baseCall = {
      query: "SELECT app_tracking.count_version_request_v1($1,$2,$3,$4) AS result",
      params: ["dalo", "npm", "stable", "200"],
    };
    assert.deepEqual(calls, [
      baseCall,
      baseCall,
      baseCall,
      baseCall,
      {
        query:
          "SELECT app_tracking.count_tool_service_request_v1($1,$2,$3,$4,$5,$6,$7,$8,$9) AS result",
        params: ["dalo", "npm", "stable", "200", "99.99.999", "macos/15.5", "false", "24", pair],
      },
      {
        query:
          "SELECT app_tracking.count_stale_version_request_v1($1,$2,$3,$4,$5,$6,$7,$8,$9) AS result",
        params: ["dalo", "npm", "stable", "304", null, null, null, null, null],
      },
    ]);
  } finally {
    globalThis.fetch = original;
  }
});

test("stale 200 and 304 responses keep their HTTP status and opt-outs", async () => {
  const values: VersionObservation[] = [];
  const handle = createHandler(
    { now: () => NOW + 3600000, fetch: async () => Response.json(metricsDocument()) },
    (v) => values.push(v),
  );
  const result = await handle(request());
  assert.equal(result.status, 200);
  assert.equal(
    (await handle(request(path, { headers: { "If-None-Match": result.headers.get("etag")! } })))
      .status,
    304,
  );
  await handle(request(path, { headers: { DNT: "1" } }));
  assert.deepEqual(
    values.map((v) => [v.status, v.stale]),
    [
      [200, true],
      [304, true],
    ],
  );
});
