import assert from "node:assert/strict";
import test from "node:test";
import { createHandler } from "../src/handler.ts";
import { createServiceMetrics, type VersionObservation } from "../src/service-metrics.ts";
import { metricsDocument, NOW, path, request } from "./helpers.ts";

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

test("version statistics extract only a stable Palamedes product version", async () => {
  const versions: (string | undefined)[] = [];
  const handle = createHandler(
    { now: () => NOW, fetch: async () => Response.json(metricsDocument()) },
    (value) => versions.push(value.clientVersion),
  );
  const route = "/v1/versions/palamedes/github/stable";
  for (const agent of [
    "Palamedes/2.1.1",
    "Palamedes/2.1.1+local",
    "Palamedes/2.1.1 suffix",
    "Palamedes/2.1.1, Palamedes/2.1.1",
    "Palamedes/02.1.1",
    "Palamedes/2.12345.1",
  ]) {
    assert.equal((await handle(request(route, { headers: { "User-Agent": agent } }))).status, 200);
  }
  await handle(request(path, { headers: { "User-Agent": "Palamedes/2.1.1" } }));
  for (const name of ["DNT", "Sec-GPC"])
    await handle(request(route, { headers: { "User-Agent": "Palamedes/2.1.1", [name]: "1" } }));
  assert.deepEqual(versions, [
    "2.1.1",
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
  ]);
});

test("operating system breakdown is limited to the exact Palamedes agent format", async () => {
  const values: VersionObservation[] = [];
  const handle = createHandler(
    { now: () => NOW, fetch: async () => Response.json(metricsDocument()) },
    (value) => values.push(value),
  );
  const route = "/v1/versions/palamedes/github/stable";
  for (const platform of [
    "macos/15.5",
    "windows/10.0.26100",
    "linux-ubuntu/24.4",
    "linux-arch/unknown",
    "linux/unknown",
    "other/unknown",
  ]) {
    await handle(
      request(route, { headers: { "User-Agent": "Palamedes/2.1.1 (" + platform + ")" } }),
    );
    assert.equal(values.at(-1)?.platform, platform);
    assert.equal(values.at(-1)?.clientVersion, "2.1.1");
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
    await handle(request(route, { headers: { "User-Agent": "Palamedes/2.1.1 (" + value + ")" } }));
    assert.equal(values.at(-1)?.platform, undefined);
    assert.equal(values.at(-1)?.clientVersion, undefined);
  }
  const total = values.length;
  for (const name of ["DNT", "Sec-GPC"])
    await handle(
      request(route, { headers: { "User-Agent": "Palamedes/2.1.1 (macos/15.5)", [name]: "1" } }),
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
});
