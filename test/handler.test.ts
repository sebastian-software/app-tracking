import assert from "node:assert/strict";
import test from "node:test";
import { createHandler } from "../src/handler.ts";
import { createVersionCache } from "../src/version-cache.ts";
import { catalog } from "../src/catalog.ts";
import { metricsDocument, NOW, path, published, request, versionFixture } from "./helpers.ts";

test("oss-metrics returns the complete version contract without reporting fields or forwarded credentials", async () => {
  const handle = createHandler({
    now: () => NOW,
    fetch: async (url, init) => {
      assert.equal(String(url), "https://metrics.sebastian-software.com/v1/metrics.json");
      assert.equal(init?.method, "GET");
      assert.equal(init?.redirect, "error");
      assert.equal(init?.credentials, "omit");
      const headers = new Headers(init?.headers);
      assert.equal(headers.get("authorization"), null);
      assert.equal(headers.get("cookie"), null);
      assert.equal(headers.get("x-installation-id"), null);
      assert.equal(
        headers.get("user-agent"),
        "app-tracking (https://github.com/sebastian-software/app-tracking)",
      );
      return Response.json(metricsDocument());
    },
  });
  const response = await handle(
    request(path, {
      headers: {
        Authorization: "Bearer synthetic-client-credential",
        Cookie: "synthetic=1",
        "X-Installation-ID": "synthetic",
      },
    }),
  );
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), versionFixture());
  assert.equal(
    response.headers.get("cache-control"),
    "public, max-age=0, s-maxage=3600, must-revalidate",
  );
  assert.match(response.headers.get("etag") ?? "", /^"[a-f0-9]{64}"$/);
  assert.equal(response.headers.get("set-cookie"), null);
});

test("all installation routes use the same GitHub release metadata", async () => {
  const calls: string[] = [];
  const handle = createHandler({
    now: () => NOW,
    fetch: async (url) => {
      calls.push(String(url));
      return Response.json(metricsDocument());
    },
  });
  for (const distribution of ["github", "npm", "standalone"]) {
    const response = await handle(request(`/v1/versions/dalo/${distribution}/stable`));
    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), { ...versionFixture(), distribution });
  }
  for (const distribution of ["github", "npm"]) {
    const response = await handle(request(`/v1/versions/palamedes/${distribution}/stable`));
    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), {
      ...versionFixture(),
      distribution,
      tool_id: "palamedes",
      latest_version: "2.3.4",
      release_url: "https://github.com/sebastian-software/palamedes/releases/tag/palamedes-v2.3.4",
    });
  }
  for (const distribution of ["github", "npm"]) {
    const response = await handle(request(`/v1/versions/ardo/${distribution}/stable`));
    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), {
      ...versionFixture(),
      distribution,
      tool_id: "ardo",
      latest_version: "6.0.0",
      release_url: "https://github.com/sebastian-software/ardo/releases/tag/ardo-v6.0.0",
    });
  }
  const ferrolex = await handle(request("/v1/versions/ferrolex/github/stable"));
  assert.equal(ferrolex.status, 200);
  assert.deepEqual(await ferrolex.json(), {
    ...versionFixture(),
    distribution: "github",
    tool_id: "ferrolex",
    latest_version: "0.5.0",
    release_url: "https://github.com/sebastian-software/ferrolex/releases/tag/ferrolex-v0.5.0",
  });
  assert.deepEqual(calls, ["https://metrics.sebastian-software.com/v1/metrics.json"]);
});

test("invalid requests and unsupported mappings never perform an upstream lookup", async () => {
  const handle = createHandler({
    fetch: async () => {
      assert.fail("Unexpected upstream request");
    },
  });
  const cases: [string, number, string, RequestInit?][] = [
    [path + "?installed_version=1.0.0", 400, "invalid_request"],
    [path + "?project_id=synthetic", 400, "invalid_request"],
    [path + "?url=https://example.com", 400, "invalid_request"],
    [path + "/", 404, "not_found"],
    ["/v1/versions/%64alo/npm/stable", 404, "not_found"],
    ["/v1/versions/unknown/npm/stable", 404, "unknown_tool"],
    ["/v1/versions/__proto__/npm/stable", 404, "not_found"],
    ["/v1/versions/ardo/standalone/stable", 404, "unsupported_distribution"],
    ["/v1/versions/dalo/homebrew/stable", 404, "unsupported_distribution"],
    ["/v1/versions/ferrolex/npm/stable", 404, "unsupported_distribution"],
    ["/v1/versions/palamedes/standalone/stable", 404, "unsupported_distribution"],
    ["/v1/versions/palamedes/crates/stable", 404, "unsupported_distribution"],
    ["/v1/versions/dalo/npm/beta", 404, "unsupported_channel"],
    ["/check", 404, "not_found"],
    [path, 405, "method_not_allowed", { method: "POST", body: "{}" }],
    [path, 400, "invalid_request", { headers: { "Content-Length": "1" } }],
    [path, 400, "invalid_request", { headers: { "Transfer-Encoding": "chunked" } }],
  ];
  for (const [pathname, status, code, init] of cases) {
    const response = await handle(request(pathname, init));
    assert.equal(response.status, status, pathname);
    assert.equal(response.headers.get("cache-control"), "no-store", pathname);
    assert.deepEqual(await response.json(), { schema_version: 1, error: { code } }, pathname);
    if (status === 405) assert.equal(response.headers.get("allow"), "GET");
  }
  const health = await handle(request("/health"));
  assert.equal(health.status, 200);
  assert.equal(health.headers.get("cache-control"), "no-store");
  assert.deepEqual(await health.json(), { status: "ok" });
});

test("fresh cache responses reduce remaining CDN lifetime and honor conditional GET", async () => {
  let now = NOW;
  let calls = 0;
  const background: Promise<unknown>[] = [];
  const handle = createHandler({
    now: () => now,
    waitUntil: (work) => background.push(work),
    fetch: async () => {
      calls++;
      return Response.json(metricsDocument("1.2.3", new Date(now).toISOString()));
    },
  });
  const initial = await handle(request());
  const etag = initial.headers.get("etag");
  assert.ok(etag);
  now += 1_800_100;
  const cached = await handle(request());
  assert.equal(calls, 1);
  assert.equal(
    cached.headers.get("cache-control"),
    "public, max-age=0, s-maxage=1799, must-revalidate",
  );
  assert.deepEqual(await cached.json(), versionFixture());
  for (const validator of [etag, `W/${etag}`, `"other", W/${etag}`, "*"]) {
    const conditional = await handle(request(path, { headers: { "If-None-Match": validator } }));
    assert.equal(conditional.status, 304);
    assert.equal(await conditional.text(), "");
    assert.equal(conditional.headers.get("etag"), etag);
    assert.equal(conditional.headers.get("cache-control"), cached.headers.get("cache-control"));
  }
  assert.equal(
    (await handle(request(path, { headers: { "If-None-Match": '"other"' } }))).status,
    200,
  );
  assert.equal(
    (await handle(request(path + "?unexpected=1", { headers: { "If-None-Match": etag } }))).status,
    400,
  );
  now = NOW + 3_600_000;
  const revalidating = await handle(request(path, { headers: { "If-None-Match": etag } }));
  assert.equal(revalidating.status, 200);
  assert.equal((await revalidating.json()).stale, true);
  assert.equal(calls, 2);
  await Promise.all(background);
  const refreshed = await handle(request(path, { headers: { "If-None-Match": etag } }));
  assert.equal(refreshed.status, 200);
  assert.equal(calls, 2);
  assert.notEqual(refreshed.headers.get("etag"), etag);
  assert.equal((await refreshed.json()).checked_at, new Date(now).toISOString());
});

test("outages preserve the original timestamp and stale results expire at 24 hours", async () => {
  let now = NOW;
  let failing = false;
  let calls = 0;
  const background: Promise<unknown>[] = [];
  const handle = createHandler({
    now: () => now,
    retryDelayMs: 0,
    waitUntil: (work) => background.push(work),
    fetch: async () => {
      calls++;
      return failing ? new Response(null, { status: 503 }) : Response.json(metricsDocument());
    },
  });
  const first = await handle(request());
  const etag = first.headers.get("etag");
  assert.ok(etag);
  failing = true;
  now += 3_600_000;
  const stale = await handle(request(path, { headers: { "If-None-Match": etag } }));
  assert.equal(stale.status, 200);
  assert.deepEqual(await stale.json(), { ...versionFixture(), stale: true });
  assert.equal(stale.headers.get("cache-control"), "no-store");
  assert.notEqual(stale.headers.get("etag"), etag);
  assert.equal(background.length, 2, "the cold lookup and the refresh may outlive their responses");
  await Promise.all(background);
  assert.equal(calls, 3);
  now += 30_000;
  assert.equal((await handle(request())).status, 200);
  assert.equal(calls, 3, "failure suppression must not reset checked_at or retry on every request");
  now = NOW + 86_400_000 - 1;
  assert.equal((await handle(request())).status, 200);
  now++;
  const expired = await handle(request());
  assert.equal(expired.status, 503);
  assert.equal(expired.headers.get("cache-control"), "no-store");
  assert.equal(expired.headers.get("retry-after"), "60");
  assert.deepEqual(await expired.json(), {
    schema_version: 1,
    error: { code: "release_unavailable" },
  });
});

test("a cold outage is unavailable, suppresses retries for a minute, and recovers", async () => {
  let now = NOW;
  let calls = 0;
  let failing = true;
  const handle = createHandler({
    now: () => now,
    retryDelayMs: 0,
    fetch: async () => {
      calls++;
      if (failing) throw new Error("synthetic detail must not escape");
      return Response.json(metricsDocument());
    },
  });
  const unavailable = await handle(request());
  assert.equal(unavailable.status, 503);
  assert.doesNotMatch(await unavailable.text(), /synthetic/);
  assert.equal(calls, 2);
  assert.equal((await handle(request())).status, 503);
  assert.equal(calls, 2);
  now += 60_000;
  failing = false;
  assert.equal((await handle(request())).status, 200);
  assert.equal(calls, 3);
});

test("concurrent cold requests share one lookup", async () => {
  let calls = 0;
  let complete: ((response: Response) => void) | undefined;
  const pending = new Promise<Response>((resolve) => {
    complete = resolve;
  });
  const handle = createHandler({
    now: () => NOW,
    fetch: async () => {
      calls++;
      return pending;
    },
  });
  const responses = Array.from({ length: 8 }, () => handle(request()));
  assert.equal(calls, 1);
  assert.ok(complete);
  complete(Response.json(metricsDocument()));
  for (const response of await Promise.all(responses))
    assert.deepEqual(await response.json(), versionFixture());
  assert.equal(calls, 1);
});

function deferredUpstream() {
  let calls = 0;
  const completions: ((response: Response) => void)[] = [];
  return {
    get calls() {
      return calls;
    },
    fetch: async () => {
      calls++;
      return new Promise<Response>((resolve) => completions.push(resolve));
    },
    complete(response: Response) {
      const next = completions.shift();
      assert.ok(next, "no upstream request is pending");
      next(response);
    },
  };
}

// The upstream stays pending until a test completes it, so a request that
// waits for the refresh cannot settle within this window.
const settles = <T>(work: Promise<T>) =>
  Promise.race([
    work.then(() => true),
    new Promise<false>((resolve) => setTimeout(() => resolve(false), 50)),
  ]);

test("a usable stale snapshot is served immediately while one refresh runs in the background", async () => {
  let now = NOW;
  const upstream = deferredUpstream();
  const background: Promise<unknown>[] = [];
  const handle = createHandler({
    now: () => now,
    fetch: upstream.fetch,
    waitUntil: (work) => background.push(work),
  });
  const cold = handle(request());
  assert.equal(await settles(cold), false, "a cold isolate must wait for the lookup");
  upstream.complete(Response.json(metricsDocument()));
  assert.deepEqual(await (await cold).json(), versionFixture());
  assert.equal(background.length, 1, "a cold lookup may outlive a request that stops waiting");

  now += 3_600_000;
  const pending = Array.from({ length: 4 }, () => handle(request()));
  for (const response of pending)
    assert.equal(await settles(response), true, "a stale snapshot must not wait for upstream");
  for (const response of await Promise.all(pending)) {
    assert.equal(response.status, 200);
    assert.equal(response.headers.get("cache-control"), "no-store");
    assert.deepEqual(await response.json(), { ...versionFixture(), stale: true });
  }
  assert.equal(upstream.calls, 2, "concurrent stale requests share one refresh");
  assert.equal(background.length, 2, "the refresh outlives the response");

  const generatedAt = new Date(now).toISOString();
  upstream.complete(Response.json(metricsDocument("1.2.3", generatedAt)));
  await Promise.all(background);
  const refreshed = await handle(request());
  assert.equal(
    refreshed.headers.get("cache-control"),
    "public, max-age=0, s-maxage=3600, must-revalidate",
  );
  assert.equal((await refreshed.json()).checked_at, generatedAt);
  assert.equal(upstream.calls, 2);
});

test("without a background hook, a later request picks up the pending refresh", async () => {
  let now = NOW;
  const upstream = deferredUpstream();
  const handle = createHandler({ now: () => now, fetch: upstream.fetch });
  const cold = handle(request());
  upstream.complete(Response.json(metricsDocument()));
  assert.equal((await cold).status, 200);
  now += 3_600_000;
  for (let index = 0; index < 2; index++) {
    const response = handle(request());
    assert.equal(await settles(response), true, "a stale snapshot must not wait for upstream");
    assert.equal((await (await response).json()).stale, true);
  }
  assert.equal(upstream.calls, 2);
  upstream.complete(Response.json(metricsDocument("1.2.3", new Date(now).toISOString())));
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.equal((await (await handle(request())).json()).stale, false);
  assert.equal(upstream.calls, 2);
});

test("a background refresh failure keeps the stale snapshot and backs off", async () => {
  let now = NOW;
  let failing = false;
  let calls = 0;
  const background: Promise<unknown>[] = [];
  const handle = createHandler({
    now: () => now,
    retryDelayMs: 0,
    waitUntil: (work) => background.push(work),
    fetch: async () => {
      calls++;
      if (failing) throw new Error("synthetic");
      return Response.json(metricsDocument());
    },
  });
  assert.equal((await handle(request())).status, 200);
  failing = true;
  now += 3_600_000;
  assert.equal((await (await handle(request())).json()).stale, true);
  await Promise.all(background);
  assert.equal(calls, 3);
  now += 59_999;
  assert.equal((await (await handle(request())).json()).stale, true);
  assert.equal(calls, 3, "failure suppression still applies to background refreshes");
  now++;
  assert.equal((await (await handle(request())).json()).stale, true);
  assert.equal(background.length, 3);
  await Promise.all(background);
  assert.equal(calls, 5);
});

test("a snapshot past the stale limit waits for the refresh instead of being served", async () => {
  let now = NOW;
  const upstream = deferredUpstream();
  const background: Promise<unknown>[] = [];
  const handle = createHandler({
    now: () => now,
    fetch: upstream.fetch,
    waitUntil: (work) => background.push(work),
  });
  const cold = handle(request());
  upstream.complete(Response.json(metricsDocument()));
  assert.equal((await cold).status, 200);
  now += 86_400_000;
  const expired = handle(request());
  assert.equal(await settles(expired), false);
  assert.equal(background.length, 2, "an expired snapshot is not served while its refresh runs");
  upstream.complete(Response.json(metricsDocument("1.2.3", new Date(now).toISOString())));
  const body = await (await expired).json();
  assert.equal(body.stale, false);
  assert.equal(body.checked_at, new Date(now).toISOString());
});

test("eviction or a new isolate has no guaranteed stale fallback", async () => {
  const warm = createHandler({
    now: () => NOW,
    fetch: async () => Response.json(metricsDocument()),
  });
  assert.equal((await warm(request())).status, 200);
  const cold = createHandler({
    now: () => NOW,
    fetch: async () => new Response(null, { status: 429 }),
  });
  assert.equal((await cold(request())).status, 503);
});

test("invalid, expired, future, and unsuccessful metrics snapshots are unavailable", async () => {
  const valid = metricsDocument();
  const cases: unknown[] = [
    {},
    { ...valid, schema: 2 },
    { ...valid, sources: { github: "ok", releases: "skipped" } },
    { ...valid, sources: { github: "error", releases: "ok" } },
    { ...valid, github: {} },
    { ...valid, generatedAt: "2026-02-30T08:00:00Z" },
    { ...valid, generatedAt: new Date(NOW + 300_001).toISOString() },
    { ...valid, generatedAt: "2026-10-21T07:59:59.000Z" },
    { ...valid, generatedAt: new Date(NOW - 86_400_000).toISOString() },
    { ...valid, generatedAt: new Date(NOW - 86_400_001).toISOString() },
  ];
  for (const release of [
    {
      tag: "dalo-v1.2.3-rc.1",
      version: "1.2.3-rc.1",
      publishedAt: valid.github.dalo.release.publishedAt,
    },
    { ...valid.github.dalo.release, tag: "other-v1.2.3" },
    { ...valid.github.dalo.release, version: "01.2.3" },
    { ...valid.github.dalo.release, publishedAt: null },
    { ...valid.github.dalo.release, publishedAt: new Date(NOW - 3_599_999).toISOString() },
  ])
    cases.push({ ...valid, github: { dalo: { release } } });
  for (const document of cases) {
    let calls = 0;
    const handle = createHandler({
      now: () => NOW,
      fetch: async () => {
        calls++;
        return Response.json(document);
      },
    });
    assert.equal((await handle(request())).status, 503, JSON.stringify(document));
    assert.equal(calls, 1, "invalid documents are not retried");
  }
});

test("the release becomes eligible exactly one hour after publication", async () => {
  let now = NOW;
  const document = metricsDocument();
  document.github.dalo.release.publishedAt = new Date(NOW - 3_599_999).toISOString();
  const handle = createHandler({ now: () => now, fetch: async () => Response.json(document) });
  assert.equal((await handle(request())).status, 503);
  now += 60_000; // Respect failure suppression before the next lookup.
  assert.equal((await handle(request())).status, 200);
  document.github.dalo.release.publishedAt = new Date(NOW - 3_600_000).toISOString();
  const boundary = createHandler({ now: () => NOW, fetch: async () => Response.json(document) });
  assert.equal((await boundary(request())).status, 200);
});

test("stale CDN snapshots keep their collection time and are retried at most once a minute", async () => {
  let now = NOW;
  let calls = 0;
  const document = metricsDocument("1.2.3", new Date(NOW - 3_600_000).toISOString());
  const handle = createHandler({
    now: () => now,
    fetch: async () => {
      calls++;
      return Response.json(document);
    },
  });
  const first = await handle(request());
  assert.equal(first.status, 200);
  assert.equal(first.headers.get("cache-control"), "no-store");
  assert.deepEqual(await first.json(), {
    ...versionFixture(),
    checked_at: document.generatedAt,
    stale: true,
  });
  assert.equal((await handle(request())).status, 200);
  assert.equal(calls, 1);
  now += 60_000;
  assert.equal((await handle(request())).status, 200);
  assert.equal(calls, 2);
  now = Date.parse(document.generatedAt) + 86_400_000;
  assert.equal((await handle(request())).status, 503);
});

test("a fresh cached upstream document gets only its remaining snapshot lifetime", async () => {
  const generatedAt = new Date(NOW - 1_800_000).toISOString();
  const handle = createHandler({
    now: () => NOW,
    fetch: async () => Response.json(metricsDocument("1.2.3", generatedAt)),
  });
  const response = await handle(request());
  assert.equal(
    response.headers.get("cache-control"),
    "public, max-age=0, s-maxage=1800, must-revalidate",
  );
  assert.equal((await response.json()).checked_at, generatedAt);
});

test("a recent release retains a previous observation without resetting its age", async () => {
  let now = NOW;
  let document = metricsDocument();
  const background: Promise<unknown>[] = [];
  const handle = createHandler({
    now: () => now,
    fetch: async () => Response.json(document),
    waitUntil: (work) => background.push(work),
  });
  assert.equal((await handle(request())).status, 200);
  now += 3_600_000;
  document = metricsDocument("1.2.4", new Date(now).toISOString());
  document.github.dalo.release.publishedAt = new Date(now - 900_000).toISOString();
  const previous = await handle(request());
  assert.deepEqual(await previous.json(), { ...versionFixture(), stale: true });
  await Promise.all(background);
  const retained = await handle(request());
  assert.deepEqual(await retained.json(), { ...versionFixture(), stale: true });
  now += 2_700_000;
  assert.equal((await (await handle(request())).json()).latest_version, "1.2.3");
  await Promise.all(background);
  const mature = await handle(request());
  const body = await mature.json();
  assert.equal(body.latest_version, "1.2.4");
  assert.equal(body.checked_at, document.generatedAt);
});

test("an upstream 5xx retries once; 404 and 429 do not retry in the request", async () => {
  for (const status of [404, 429, 500, 503]) {
    let calls = 0;
    const handle = createHandler({
      now: () => NOW,
      retryDelayMs: 0,
      fetch: async () => {
        calls++;
        return calls === 1 ? new Response(null, { status }) : Response.json(metricsDocument());
      },
    });
    const response = await handle(request());
    assert.equal(response.status, status >= 500 ? 200 : 503);
    assert.equal(calls, status >= 500 ? 2 : 1);
  }
});

test("an empty query is canonicalized to the same version resource", async () => {
  const handle = createHandler({
    now: () => NOW,
    fetch: async () => Response.json(metricsDocument()),
  });
  const response = await handle(request(path + "?"));
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), versionFixture());
});

test("multiple catalog routes coalesce concurrent cold and stale refreshes into one upstream fetch per cycle", async () => {
  let now = NOW;
  const upstream = deferredUpstream();
  const background: Promise<unknown>[] = [];
  const handle = createHandler({
    now: () => now,
    fetch: upstream.fetch,
    waitUntil: (work) => background.push(work),
  });
  const routes = [
    "/v1/versions/ardo/github/stable",
    "/v1/versions/ardo/npm/stable",
    "/v1/versions/dalo/github/stable",
    "/v1/versions/dalo/npm/stable",
    "/v1/versions/dalo/standalone/stable",
    "/v1/versions/ferrolex/github/stable",
    "/v1/versions/palamedes/github/stable",
    "/v1/versions/palamedes/npm/stable",
  ];
  const cold = routes.map((route) => handle(request(route)));
  assert.equal(upstream.calls, 1, "concurrent cold requests across routes share one fetch");
  upstream.complete(Response.json(metricsDocument("1.2.3", new Date(now).toISOString())));
  for (const response of await Promise.all(cold)) {
    assert.equal(response.status, 200);
    assert.equal((await response.json()).stale, false);
  }
  assert.equal(upstream.calls, 1);

  now += 3_600_000;
  const stale = await Promise.all([
    handle(request("/v1/versions/dalo/github/stable")),
    handle(request("/v1/versions/palamedes/github/stable")),
    handle(request("/v1/versions/ardo/github/stable")),
  ]);
  for (const response of stale) {
    assert.equal(response.status, 200);
    assert.equal((await response.json()).stale, true);
  }
  assert.equal(upstream.calls, 2, "concurrent stale refreshes across routes share one fetch");
  const refreshedAt = new Date(now).toISOString();
  upstream.complete(Response.json(metricsDocument("1.2.4", refreshedAt)));
  await Promise.all(background);

  for (const route of routes) {
    const refreshed = await handle(request(route));
    assert.equal(refreshed.status, 200);
    const body = await refreshed.json();
    assert.equal(body.stale, false);
    assert.equal(body.checked_at, refreshedAt);
    if (body.tool_id === "dalo") assert.equal(body.latest_version, "1.2.4");
  }
  assert.equal(upstream.calls, 2, "all routes derive from the single refreshed document");
});

test("upstream conditional ETag and Last-Modified 304 responses preserve checked_at and isolate caches by source URL", async () => {
  let now = NOW;
  const seenHeaders: Headers[] = [];
  const background: Promise<unknown>[] = [];
  const lastModified = "Thu, 22 Oct 2026 09:00:00 GMT";
  const handle = createHandler({
    now: () => now,
    waitUntil: (work) => background.push(work),
    fetch: async (_url, init) => {
      const headers = new Headers(init?.headers);
      seenHeaders.push(headers);
      if (headers.get("if-none-match") === '"v1"') {
        return new Response(null, {
          status: 304,
          headers: { ETag: '"v1"', "Last-Modified": lastModified },
        });
      }
      return Response.json(metricsDocument("1.2.3", new Date(NOW).toISOString()), {
        headers: { ETag: '"v1"', "Last-Modified": lastModified },
      });
    },
  });
  const first = await handle(request("/v1/versions/dalo/github/stable"));
  assert.equal(first.status, 200);
  assert.equal(seenHeaders.length, 1);
  assert.equal(seenHeaders[0]?.get("if-none-match"), null);

  now += 3_600_000;
  const stale = await handle(request("/v1/versions/dalo/github/stable"));
  assert.equal(stale.status, 200);
  assert.equal((await stale.json()).stale, true);
  await Promise.all(background);
  assert.equal(seenHeaders.length, 2);
  assert.equal(seenHeaders[1]?.get("if-none-match"), '"v1"');
  assert.equal(seenHeaders[1]?.get("if-modified-since"), lastModified);

  const after304 = await handle(request("/v1/versions/palamedes/github/stable"));
  assert.equal(after304.status, 200);
  const body = await after304.json();
  assert.equal(body.stale, true);
  assert.equal(body.checked_at, new Date(NOW).toISOString());
  assert.equal(seenHeaders.length, 2, "304 keeps the stale document under failure backoff");

  const otherUrlCalls: string[] = [];
  const isolated = createHandler({
    now: () => NOW,
    url: "https://metrics-alt.example.test/v1/metrics.json",
    fetch: async (url) => {
      otherUrlCalls.push(String(url));
      return Response.json(metricsDocument("9.9.9", new Date(NOW).toISOString()));
    },
  });
  const isolatedRes = await isolated(request("/v1/versions/dalo/github/stable"));
  assert.equal(isolatedRes.status, 200);
  assert.equal((await isolatedRes.json()).latest_version, "9.9.9");
  assert.deepEqual(otherUrlCalls, ["https://metrics-alt.example.test/v1/metrics.json"]);
});

test("future generatedAt within five minutes is accepted and clamped to now while beyond five minutes is rejected", async () => {
  for (const skewMs of [120_000, 300_000]) {
    const handle = createHandler({
      now: () => NOW,
      fetch: async () =>
        Response.json(metricsDocument("1.2.3", new Date(NOW + skewMs).toISOString())),
    });
    const response = await handle(request());
    assert.equal(response.status, 200, `skew ${skewMs}ms should be accepted`);
    assert.equal(
      response.headers.get("cache-control"),
      "public, max-age=0, s-maxage=3600, must-revalidate",
    );
    const body = await response.json();
    assert.equal(body.stale, false);
    assert.equal(body.checked_at, new Date(NOW).toISOString());
  }

  let calls = 0;
  const rejected = createHandler({
    now: () => NOW,
    fetch: async () => {
      calls++;
      return Response.json(metricsDocument("1.2.3", new Date(NOW + 360_000).toISOString()));
    },
  });
  const response = await rejected(request());
  assert.equal(response.status, 503);
  assert.equal(calls, 1, "timestamps beyond the five-minute clock-skew window are not retried");
});

function memoryCache(entries = new Map<string, { body: string; maxAge: number }>()) {
  const writes: Promise<unknown>[] = [];
  const cache = createVersionCache(
    async () => ({
      async match(key) {
        const entry = entries.get(key.url);
        return entry ? new Response(entry.body, { status: 200 }) : undefined;
      },
      async put(key, value) {
        const maxAge = Number(/max-age=(\d+)/.exec(value.headers.get("cache-control") ?? "")?.[1]);
        entries.set(key.url, { body: await value.text(), maxAge });
      },
    }),
    (work) => writes.push(work),
  );
  return { cache, entries, writes };
}

test("a cold instance serves the stored last eligible result as stale during an outage", async () => {
  let now = NOW;
  const { cache, entries, writes } = memoryCache();
  const warm = createHandler(
    { now: () => now, fetch: async () => Response.json(metricsDocument()) },
    undefined,
    undefined,
    () => cache,
  );
  const fresh = await warm(request());
  assert.equal(fresh.status, 200);
  assert.equal(
    fresh.headers.get("cache-control"),
    "public, max-age=0, s-maxage=3600, must-revalidate",
    "the fallback store does not change the CDN policy",
  );
  assert.equal(fresh.headers.get("x-app-version-cache"), null);
  await Promise.all(writes);
  assert.equal(writes.length, 1);
  const [stored] = entries.values();
  assert.equal(stored?.maxAge, 86_400, "the entry lives until the 24-hour stale bound");
  assert.equal((await warm(request())).status, 200);
  assert.equal(writes.length, 1, "the same snapshot is stored once per instance");

  now += 2 * 3_600_000;
  const upstream = deferredUpstream();
  const background: Promise<unknown>[] = [];
  const cold = createHandler(
    { now: () => now, fetch: upstream.fetch, waitUntil: (work) => background.push(work) },
    undefined,
    undefined,
    () => cache,
  );
  const pending = cold(request());
  assert.equal(await settles(pending), true, "a stored result must not wait for upstream");
  const stale = await pending;
  assert.equal(stale.status, 200);
  assert.equal(stale.headers.get("cache-control"), "no-store");
  assert.deepEqual(await stale.json(), { ...versionFixture(), stale: true });
  assert.equal(upstream.calls, 1);
  assert.equal(background.length, 1, "the refresh outlives the response");
  const generatedAt = new Date(now).toISOString();
  upstream.complete(Response.json(metricsDocument("1.2.3", generatedAt)));
  await Promise.all(background);
  await Promise.all(writes);
  assert.equal(writes.length, 2, "the background refresh stores its newer snapshot");
  // A third cold instance sees the refresh, even though the refreshing
  // instance received no further request.
  const third = createHandler(
    { now: () => now, fetch: async () => new Response(null, { status: 503 }) },
    undefined,
    undefined,
    () => cache,
  );
  const thirdBody = await (await third(request())).json();
  assert.equal(thirdBody.checked_at, generatedAt);
  assert.equal(thirdBody.stale, false);
  const refreshed = await cold(request());
  assert.equal((await refreshed.json()).checked_at, generatedAt);
  await Promise.all(writes);
  assert.equal(writes.length, 2, "the same snapshot is not stored again");

  now += 25 * 3_600_000;
  const expired = createHandler(
    { now: () => now, fetch: async () => new Response(null, { status: 503 }) },
    undefined,
    undefined,
    () => cache,
  );
  assert.equal((await expired(request())).status, 503, "no result past 24 hours is served");
});

test("a cold instance keeps the previous eligible release while the newest one is too young", async () => {
  let now = NOW;
  const { cache, writes } = memoryCache();
  const warm = createHandler(
    { now: () => now, fetch: async () => Response.json(metricsDocument()) },
    undefined,
    undefined,
    () => cache,
  );
  assert.equal((await warm(request())).status, 200);
  await Promise.all(writes);
  now += 1_800_000;
  const document = metricsDocument("1.2.4", new Date(now).toISOString());
  document.github.dalo.release.publishedAt = new Date(now - 900_000).toISOString();
  const cold = createHandler(
    { now: () => now, fetch: async () => Response.json(document) },
    undefined,
    undefined,
    () => cache,
  );
  const previous = await cold(request());
  assert.equal(previous.status, 200);
  assert.deepEqual(await previous.json(), versionFixture());
  const uncached = createHandler({ now: () => now, fetch: async () => Response.json(document) });
  assert.equal(
    (await uncached(request())).status,
    503,
    "without a store the release is unavailable",
  );
});

test("the newer of the in-memory and stored results answers", async () => {
  let now = NOW;
  const { cache, writes } = memoryCache();
  let document = metricsDocument();
  const background: Promise<unknown>[] = [];
  const older = createHandler(
    {
      now: () => now,
      fetch: async () => Response.json(document),
      waitUntil: (work) => background.push(work),
    },
    undefined,
    undefined,
    () => cache,
  );
  assert.equal((await older(request())).status, 200);
  await Promise.all(writes);
  now += 2 * 3_600_000;
  const generatedAt = new Date(now - 3_600_000 - 60_000).toISOString();
  document = metricsDocument("1.2.3", generatedAt);
  const other = createHandler(
    { now: () => now, fetch: async () => Response.json(document) },
    undefined,
    undefined,
    () => cache,
  );
  const otherBody = await (await other(request())).json();
  assert.equal(otherBody.checked_at, generatedAt);
  await Promise.all(writes);
  // The first instance still holds its older stale snapshot in memory, and its
  // background refresh fails; another instance stored a newer stale result.
  document = { ...document, schema: 2 } as unknown as typeof document;
  const response = await older(request());
  const body = await response.json();
  assert.equal(body.stale, true);
  assert.equal(body.checked_at, generatedAt);
  assert.equal(response.headers.get("x-app-version-cache"), null);
  await Promise.all(background);
});

test("with edge reuse, a stale stored result is a cache hit and a fresh one skips the resolver", async () => {
  let now = NOW;
  const { cache, writes } = memoryCache();
  let upstream = 0;
  const handle = (fail = false) =>
    createHandler(
      {
        now: () => now,
        fetch: async () => {
          upstream++;
          return fail ? new Response(null, { status: 503 }) : Response.json(metricsDocument());
        },
      },
      undefined,
      () => cache,
    );
  const first = await handle()(request());
  assert.equal(first.headers.get("x-app-version-cache"), "MISS");
  assert.equal(first.headers.get("cache-control"), "no-cache");
  await Promise.all(writes);
  const hit = await handle()(request());
  assert.equal(hit.headers.get("x-app-version-cache"), "HIT");
  assert.equal(upstream, 1);
  now += 2 * 3_600_000;
  const stale = await handle(true)(request());
  assert.equal(stale.status, 200);
  assert.equal(stale.headers.get("x-app-version-cache"), "HIT");
  assert.equal(stale.headers.get("cache-control"), "no-store");
  assert.equal((await stale.json()).stale, true);
});

test("a warm instance stores the result of its own stale-while-revalidate refresh", async () => {
  let now = NOW;
  const { cache, writes } = memoryCache();
  const upstream = deferredUpstream();
  const background: Promise<unknown>[] = [];
  const warm = createHandler(
    { now: () => now, fetch: upstream.fetch, waitUntil: (work) => background.push(work) },
    undefined,
    undefined,
    () => cache,
  );
  const first = warm(request());
  upstream.complete(Response.json(metricsDocument()));
  assert.equal((await first).status, 200);
  await Promise.all(writes);
  now += 2 * 3_600_000;
  const stale = await warm(request());
  assert.equal((await stale.json()).stale, true);
  assert.equal(background.length, 2);
  const generatedAt = new Date(now).toISOString();
  upstream.complete(Response.json(metricsDocument("1.2.3", generatedAt)));
  await Promise.all(background);
  await Promise.all(writes);
  const cold = createHandler(
    { now: () => now, fetch: async () => new Response(null, { status: 503 }) },
    undefined,
    undefined,
    () => cache,
  );
  assert.equal((await (await cold(request())).json()).checked_at, generatedAt);
});

test("an instance with an older fresh snapshot does not replace a newer stored one", async () => {
  let now = NOW;
  const shared = new Map<string, { body: string; maxAge: number }>();
  const first = memoryCache(shared);
  const newer = createHandler(
    { now: () => now, fetch: async () => Response.json(metricsDocument()) },
    undefined,
    undefined,
    () => first.cache,
  );
  assert.equal((await newer(request())).status, 200);
  await Promise.all(first.writes);
  const [stored] = shared.values();
  now += 60_000;
  const second = memoryCache(shared);
  const olderGeneratedAt = new Date(NOW - 600_000).toISOString();
  const older = createHandler(
    {
      now: () => now,
      fetch: async () => Response.json(metricsDocument("1.2.3", olderGeneratedAt)),
    },
    undefined,
    undefined,
    () => second.cache,
  );
  const body = await (await older(request())).json();
  assert.equal(body.checked_at, olderGeneratedAt, "the instance still answers from memory");
  await Promise.all(second.writes);
  assert.equal(second.writes.length, 1);
  const [after] = shared.values();
  assert.equal(after?.body, stored?.body, "the newer stored snapshot stays in place");
});

test("a failed cache lookup skips the write and allows a retry", async () => {
  let failLookup = true;
  const puts: string[] = [];
  const writes: Promise<unknown>[] = [];
  const cache = createVersionCache(
    async () => ({
      async match() {
        if (failLookup) throw new Error("synthetic cache outage");
        return undefined;
      },
      async put(key) {
        puts.push(key.url);
      },
    }),
    (work) => writes.push(work),
  );
  const [entry] = catalog;
  assert.ok(entry);
  const checked = {
    checkedAt: NOW,
    release: { latest_version: "1.2.3", published_at: published, release_url: "x" },
  };
  cache.write("https://example.com", entry, checked, NOW);
  await Promise.all(writes);
  assert.deepEqual(puts, [], "an unknown stored entry must not be replaced");
  failLookup = false;
  cache.write("https://example.com", entry, checked, NOW);
  await Promise.all(writes);
  assert.equal(puts.length, 1, "the skipped write is retried later");
});

test("a throwing store never causes an unhandled rejection", async () => {
  let unhandled = 0;
  const onUnhandled = () => {
    unhandled++;
  };
  process.on("unhandledRejection", onUnhandled);
  try {
    const now = NOW + 2 * 3_600_000;
    const store = {
      async read() {
        return { checkedAt: NOW, release: versionFixture() };
      },
      write() {
        throw new Error("synthetic store failure");
      },
    };
    const upstream = deferredUpstream();
    const handle = createHandler(
      { now: () => now, fetch: upstream.fetch },
      undefined,
      undefined,
      () => store as unknown as ReturnType<typeof createVersionCache>,
    );
    assert.equal((await handle(request())).status, 200);
    upstream.complete(Response.json(metricsDocument("1.2.3", new Date(now).toISOString())));
    await new Promise((resolve) => setTimeout(resolve, 20));
    assert.equal(unhandled, 0);
  } finally {
    process.off("unhandledRejection", onUnhandled);
  }
});

test("cache writes keep a newer entry despite body read failures or clock skew", async () => {
  const [entry] = catalog;
  assert.ok(entry);
  const checked = (checkedAt: number) => ({
    checkedAt,
    release: { latest_version: "1.2.3", published_at: published, release_url: "x" },
  });
  let stored: () => Response | undefined = () => undefined;
  let lookups = 0;
  const puts: number[] = [];
  const writes: Promise<unknown>[] = [];
  const cache = createVersionCache(
    async () => ({
      async match() {
        lookups++;
        return stored();
      },
      async put(_key, value) {
        puts.push((await value.json()).checkedAt);
      },
    }),
    (work) => writes.push(work),
  );
  const origin = "https://example.com";
  // The body of the stored entry fails to stream: the write is skipped.
  stored = () =>
    new Response(
      new ReadableStream({
        start(controller) {
          controller.error(new Error("synthetic body failure"));
        },
      }),
    );
  cache.write(origin, entry, checked(NOW - 7_200_000), NOW);
  await Promise.all(writes);
  assert.deepEqual(puts, []);
  // The same snapshot is retried later rather than suppressed as a duplicate.
  stored = () => undefined;
  cache.write(origin, entry, checked(NOW - 7_200_000), NOW);
  await Promise.all(writes);
  assert.equal(lookups, 2);
  assert.deepEqual(puts, [NOW - 7_200_000]);
  // A newer entry slightly ahead of this instance's clock still wins.
  stored = () => Response.json(checked(NOW + 100));
  cache.write(origin, entry, checked(NOW - 3_600_000), NOW);
  await Promise.all(writes);
  assert.equal(lookups, 3);
  assert.deepEqual(puts, [NOW - 7_200_000]);
  // A malformed entry is replaced.
  stored = () => new Response("not json");
  cache.write(origin, entry, checked(NOW - 1_800_000), NOW);
  await Promise.all(writes);
  assert.deepEqual(puts, [NOW - 7_200_000, NOW - 1_800_000]);
});
