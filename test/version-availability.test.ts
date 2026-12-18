import assert from "node:assert/strict";
import test from "node:test";
import { createHandler } from "../src/handler.ts";
import type { CheckedRelease } from "../src/resolver.ts";
import type { VersionCache } from "../src/version-cache.ts";
import { metricsDocument, NOW, request } from "./helpers.ts";

const delay = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

// A metrics CDN miss makes the origin collect metrics for about 33 seconds.
// The fake upstream answers only after the foreground budget, but well within
// the background timeout, and honors its abort signal like a real fetch.
function slowUpstream(latencyMs: number, generatedAt = () => new Date(NOW).toISOString()) {
  let calls = 0;
  let aborted = 0;
  const fetch: typeof globalThis.fetch = async (_, init) => {
    calls++;
    const signal = init?.signal ?? undefined;
    return new Promise<Response>((resolve, reject) => {
      const timer = setTimeout(
        () => resolve(Response.json(metricsDocument("1.2.3", generatedAt()))),
        latencyMs,
      );
      signal?.addEventListener(
        "abort",
        () => {
          aborted++;
          clearTimeout(timer);
          reject(signal.reason);
        },
        { once: true },
      );
    });
  };
  return {
    fetch,
    get calls() {
      return calls;
    },
    get aborted() {
      return aborted;
    },
  };
}

function memoryStore() {
  const entries = new Map<string, CheckedRelease>();
  const store: VersionCache = {
    read: async (_, entry) => entries.get(entry.tool + entry.distribution + entry.channel),
    write: (_, entry, checked) => {
      entries.set(entry.tool + entry.distribution + entry.channel, checked);
    },
  };
  return { store, entries };
}

test("a cold instance keeps a slow upstream lookup running after the request gives up", async () => {
  let now = NOW;
  const work: Promise<unknown>[] = [];
  const upstream = slowUpstream(200);
  const { store, entries } = memoryStore();
  const handle = createHandler(
    {
      now: () => now,
      timeoutMs: 10,
      retryDelayMs: 0,
      backgroundTimeoutMs: 1_000,
      waitUntil: (p) => work.push(p),
      fetch: upstream.fetch,
    },
    undefined,
    undefined,
    () => store,
  );

  // The first request cannot wait for a cold upstream and answers 503 within
  // its foreground budget.
  const started = performance.now();
  assert.equal((await handle(request())).status, 503);
  assert.ok(performance.now() - started < 150);

  // The lookup it started keeps running instead of being aborted, so the
  // instance and the edge cache hold the document afterwards.
  await Promise.all(work);
  assert.equal(upstream.aborted, 0);
  assert.equal(upstream.calls, 1);
  assert.equal(entries.size, 1);
  now += 1_000;
  const response = await handle(request());
  assert.equal(response.status, 200);
  assert.equal((await response.json()).stale, false);
  assert.equal((await handle(request("/v1/versions/ardo/npm/stable"))).status, 200);
  assert.equal(upstream.calls, 1);
});

test("a cold route answers from the instance's stale document while a slow refresh runs", async () => {
  let now = NOW;
  const work: Promise<unknown>[] = [];
  let calls = 0;
  const handle = createHandler({
    now: () => now,
    timeoutMs: 10,
    retryDelayMs: 0,
    backgroundTimeoutMs: 1_000,
    waitUntil: (p) => work.push(p),
    fetch: async () => {
      if (calls++ === 0) return Response.json(metricsDocument());
      await delay(60);
      return Response.json(metricsDocument("1.2.3", new Date(now).toISOString()));
    },
  });
  assert.equal((await handle(request())).status, 200);
  now += 2 * 3_600_000;
  // The route that saw the document answers stale and starts one refresh.
  assert.equal((await (await handle(request())).json()).stale, true);
  // A route this instance has not answered yet uses the same stale document
  // instead of waiting for the refresh and failing.
  const other = await handle(request("/v1/versions/ardo/npm/stable"));
  assert.equal(other.status, 200);
  assert.equal((await other.json()).stale, true);
  await Promise.all(work);
  assert.equal(calls, 2);
  assert.equal((await (await handle(request("/v1/versions/ardo/npm/stable"))).json()).stale, false);
});

test("a refresh that never settles does not block later lookups", async () => {
  let now = NOW;
  let calls = 0;
  const handle = createHandler({
    now: () => now,
    timeoutMs: 10,
    retryDelayMs: 0,
    backgroundTimeoutMs: 100,
    // The runtime ends background work without settling it: the fetch neither
    // resolves nor follows its abort signal.
    waitUntil: () => {},
    fetch: async () => {
      if (calls++ === 0) return new Promise<Response>(() => {});
      return Response.json(metricsDocument("1.2.3", new Date(now).toISOString()));
    },
  });
  assert.equal((await handle(request())).status, 503);
  // Well past the background deadline, the abandoned lookup no longer counts
  // as in flight, so the next request starts a new one.
  now += 120_000;
  const response = await handle(request());
  assert.equal(response.status, 200);
  assert.equal(calls, 2);
  assert.equal((await handle(request("/v1/versions/ardo/npm/stable"))).status, 200);
});

test("a cold route joining a lookup shares its abandonment deadline", async () => {
  let now = NOW;
  let calls = 0;
  const handle = createHandler({
    now: () => now,
    timeoutMs: 10,
    retryDelayMs: 0,
    backgroundTimeoutMs: 100,
    waitUntil: () => {},
    fetch: async () => {
      if (calls++ === 0) return new Promise<Response>(() => {});
      return Response.json(metricsDocument("1.2.3", new Date(now).toISOString()));
    },
  });
  assert.equal((await handle(request())).status, 503);
  // Shortly before the lookup counts as abandoned, another route joins it.
  now += 60_000;
  const other = "/v1/versions/ardo/npm/stable";
  assert.equal((await handle(request(other))).status, 503);
  // The joined route recovers with the first one, not a full period later.
  now += 1_000;
  assert.equal((await handle(request(other))).status, 200);
  assert.equal(calls, 2);
});

test("an abandoned lookup that settles late leaves its replacement in place", async () => {
  let now = NOW;
  const pending: ((response: Response) => void)[] = [];
  const handle = createHandler({
    now: () => now,
    timeoutMs: 10,
    retryDelayMs: 0,
    backgroundTimeoutMs: 100,
    waitUntil: () => {},
    fetch: async () =>
      new Promise<Response>((resolve) => {
        pending.push(resolve);
      }),
  });
  assert.equal((await handle(request())).status, 503);
  now += 120_000;
  assert.equal((await handle(request())).status, 503);
  assert.equal(pending.length, 2);
  // The abandoned lookup fails late while its replacement is still running.
  pending[0](new Response(null, { status: 404 }));
  await delay(5);
  // Later requests join the replacement instead of starting a third lookup.
  const joined = handle(request("/v1/versions/ardo/npm/stable"));
  pending[1](Response.json(metricsDocument("1.2.3", new Date(now).toISOString())));
  assert.equal((await joined).status, 200);
  assert.equal(pending.length, 2);
});

test("without a runtime hook, a stored fallback still stores the refreshed result", async () => {
  let now = NOW + 2 * 3_600_000;
  const { store, entries } = memoryStore();
  entries.set("dalonpmstable", {
    checkedAt: NOW,
    release: {
      latest_version: "1.2.3",
      published_at: "2026-10-21T08:00:00.000Z",
      release_url: "https://github.com/sebastian-software/dalo/releases/tag/dalo-v1.2.3",
    },
  });
  let resolve!: (response: Response) => void;
  const handle = createHandler(
    {
      now: () => now,
      fetch: async () =>
        new Promise<Response>((done) => {
          resolve = done;
        }),
    },
    undefined,
    undefined,
    () => store,
  );
  assert.equal((await (await handle(request())).json()).stale, true);
  resolve(Response.json(metricsDocument("1.2.3", new Date(now).toISOString())));
  await delay(5);
  assert.equal([...entries.values()][0]?.checkedAt, now);
});

test("without a runtime hook, a warm instance stores its stale-while-revalidate refresh", async () => {
  let now = NOW;
  const { store, entries } = memoryStore();
  let resolve: ((response: Response) => void) | undefined;
  const handle = createHandler(
    {
      now: () => now,
      fetch: async () =>
        resolve
          ? new Promise<Response>((done) => {
              resolve = done;
            })
          : Response.json(metricsDocument()),
    },
    undefined,
    undefined,
    () => store,
  );
  assert.equal((await handle(request())).status, 200);
  now += 2 * 3_600_000;
  resolve = () => {};
  assert.equal((await (await handle(request())).json()).stale, true);
  resolve(Response.json(metricsDocument("1.2.3", new Date(now).toISOString())));
  await delay(5);
  assert.equal([...entries.values()][0]?.checkedAt, now);
});
