import assert from "node:assert/strict";
import { createServer, type RequestListener } from "node:http";
import { once } from "node:events";
import test, { type TestContext } from "node:test";
import { createHandler } from "../src/handler.ts";
import { MAX_UPSTREAM_BYTES } from "../src/upstream.ts";
import { metricsDocument, NOW, request } from "./helpers.ts";

async function serverFor(t: TestContext, listener: RequestListener) {
  const server = createServer(listener);
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(async () => {
    const closed = once(server, "close");
    server.closeAllConnections();
    server.close();
    await closed;
  });
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  return `http://127.0.0.1:${address.port}`;
}

test("the real HTTP transport parses metrics JSON without forwarding incoming headers", async (t) => {
  const base = await serverFor(t, (req, res) => {
    assert.equal(req.url, "/v1/metrics.json");
    assert.equal(req.headers.authorization, undefined);
    assert.equal(req.headers.cookie, undefined);
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify(metricsDocument()));
  });
  const handle = createHandler({
    now: () => NOW,
    fetch: (url, init) => {
      const upstream = new URL(String(url));
      return fetch(base + upstream.pathname, init);
    },
  });
  const response = await handle(
    request(undefined, { headers: { authorization: "Bearer synthetic", cookie: "synthetic=1" } }),
  );
  assert.equal(response.status, 200);
  assert.equal((await response.json()).latest_version, "1.2.3");
});

test("redirects cannot fetch another location", async (t) => {
  let redirectsFollowed = 0;
  const base = await serverFor(t, (req, res) => {
    if (req.url === "/trap") {
      redirectsFollowed++;
      res.end("forbidden");
      return;
    }
    res.writeHead(302, { Location: "/trap" });
    res.end();
  });
  const handle = createHandler({
    now: () => NOW,
    retryDelayMs: 0,
    fetch: (_url, init) => fetch(base, init),
  });
  assert.equal((await handle(request())).status, 503);
  assert.equal(redirectsFollowed, 0);
});

for (const phase of ["headers", "body"]) {
  test(`timeout aborts a real HTTP request stalled at ${phase} and bounds retries`, async (t) => {
    const base = await serverFor(t, (_req, res) => {
      if (phase === "body") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.write('{"name":');
      }
    });
    const signals: AbortSignal[] = [];
    const handle = createHandler({
      now: () => NOW,
      timeoutMs: 100,
      retryDelayMs: 0,
      fetch: (_url, init) => {
        assert.ok(init?.signal);
        signals.push(init.signal);
        return fetch(base, init);
      },
    });
    assert.equal((await handle(request())).status, 503);
    assert.equal(signals.length, 2);
    assert.ok(signals.every((signal) => signal.aborted));
  });
}

test("the streamed body limit applies without trusting Content-Length", async () => {
  let cancelled = false;
  let chunks = 0;
  let calls = 0;
  const handle = createHandler({
    now: () => NOW,
    fetch: async () => {
      calls++;
      return new Response(
        new ReadableStream({
          pull(controller) {
            chunks++;
            controller.enqueue(new Uint8Array(65_536));
          },
          cancel() {
            cancelled = true;
          },
        }),
        { headers: { "Content-Type": "application/json" } },
      );
    },
  });
  assert.equal((await handle(request())).status, 503);
  assert.equal(calls, 1);
  assert.equal(cancelled, true);
  assert.ok(
    chunks <= MAX_UPSTREAM_BYTES / 65_536 + 2,
    "Reading must stop at the bound plus stream buffering",
  );
});

test("oversized declarations, non-JSON, truncated JSON, and invalid UTF-8 are rejected without retry", async () => {
  const responses = [
    new Response("{}", {
      headers: {
        "Content-Type": "application/json",
        "Content-Length": String(MAX_UPSTREAM_BYTES + 1),
      },
    }),
    new Response("<html>not registry metadata</html>", {
      headers: { "Content-Type": "text/html" },
    }),
    new Response('{"name":', { headers: { "Content-Type": "application/json" } }),
    new Response(new Uint8Array([0xff]), { headers: { "Content-Type": "application/json" } }),
  ];
  for (const upstream of responses) {
    let calls = 0;
    const handle = createHandler({
      now: () => NOW,
      fetch: async () => {
        calls++;
        return upstream;
      },
    });
    assert.equal((await handle(request())).status, 503);
    assert.equal(calls, 1);
  }
});

test("upstream diagnostics distinguish failures without copying arbitrary fields", async () => {
  for (const [category, response] of [
    ["content_type", () => new Response("private")],
    ["http", () => new Response(null, { status: 503 })],
    ["parse", () => new Response("private", { headers: { "Content-Type": "application/json" } })],
    [
      "network",
      () => {
        throw new Error("private");
      },
    ],
    [
      "timeout",
      (_: unknown, init?: RequestInit) =>
        new Promise<Response>((_, reject) => {
          init!.signal!.addEventListener("abort", () => reject(new Error("private")));
        }),
    ],
  ] as const) {
    const events: unknown[] = [];
    const handle = createHandler({
      now: () => NOW,
      timeoutMs: 10,
      retryDelayMs: 0,
      fetch: async (url, init) => response(url, init),
      onDiagnostic: (event) => events.push(event),
    });
    assert.equal((await handle(request())).status, 503);
    assert.deepEqual(events, [
      {
        category,
        status:
          category === "http"
            ? 503
            : category === "network" || category === "timeout"
              ? undefined
              : 200,
        generatedAt: undefined,
        encoding: "unknown",
        cache: "unknown",
        latencyMs: 0,
      },
    ]);
  }
});

test("old 200 and 304 responses retain snapshot time and emit bounded cache diagnostics", async () => {
  let now = NOW + 7200000;
  let calls = 0;
  const events: unknown[] = [];
  const work: Promise<unknown>[] = [];
  const handle = createHandler({
    now: () => now,
    waitUntil: (p) => work.push(p),
    fetch: async () => {
      now += 12;
      if (calls++) return new Response(null, { status: 304, headers: { "cdn-cache": "private" } });
      return Response.json(metricsDocument(), {
        headers: { "content-encoding": "br", "cdn-cache": "HIT", etag: '"v1"' },
      });
    },
    onDiagnostic: (event) => {
      events.push(event);
      throw new Error("logger failed");
    },
  });
  assert.equal((await (await handle(request())).json()).stale, true);
  await handle(request());
  assert.equal(events.length, 1);
  now += 60001;
  await handle(request());
  await Promise.all(work);
  const common = {
    category: "stale_upstream",
    generatedAt: new Date(NOW).toISOString(),
    latencyMs: 12,
  };
  assert.deepEqual(events, [
    { ...common, status: 200, encoding: "br", cache: "HIT" },
    { ...common, status: 304, encoding: "unknown", cache: "unknown" },
  ]);
});

test("a cold route joining a background refresh keeps its own foreground deadline", async () => {
  let now = NOW;
  let resolve!: (response: Response) => void;
  let signal: AbortSignal | undefined;
  const work: Promise<unknown>[] = [];
  const handle = createHandler({
    now: () => now,
    timeoutMs: 15,
    retryDelayMs: 0,
    backgroundTimeoutMs: 1000,
    waitUntil: (p) => work.push(p),
    fetch: async (_, init) => {
      if (now === NOW) return new Response(null, { status: 503 });
      signal = init?.signal ?? undefined;
      return new Promise<Response>((done) => {
        resolve = done;
      });
    },
  });
  assert.equal((await handle(request())).status, 503);
  now += 60_000;
  // The first route starts a lookup that outlives its foreground budget.
  assert.equal((await handle(request())).status, 503);
  const other = "/v1/versions/ardo/npm/stable";
  const started = performance.now();
  assert.equal((await handle(request(other))).status, 503);
  assert.ok(performance.now() - started < 500);
  assert.equal(signal?.aborted, false);
  resolve(Response.json(metricsDocument("1.2.4", new Date(now).toISOString())));
  await Promise.all(work);
  assert.equal((await (await handle(request(other))).json()).stale, false);
});

test("a cold route answers from the stale document while another route refreshes it", async () => {
  let now = NOW;
  let resolve!: (response: Response) => void;
  let signal: AbortSignal | undefined;
  const work: Promise<unknown>[] = [];
  const handle = createHandler({
    now: () => now,
    timeoutMs: 15,
    retryDelayMs: 0,
    backgroundTimeoutMs: 1000,
    waitUntil: (p) => work.push(p),
    fetch: async (_, init) => {
      if (now === NOW) return Response.json(metricsDocument());
      signal = init?.signal ?? undefined;
      return new Promise<Response>((done) => {
        resolve = done;
      });
    },
  });
  await handle(request());
  now += 7200000;
  assert.equal((await (await handle(request())).json()).stale, true);
  const other = "/v1/versions/ardo/npm/stable";
  const answered = await handle(request(other));
  assert.equal(answered.status, 200);
  assert.equal((await answered.json()).stale, true);
  assert.equal(signal?.aborted, false);
  resolve(Response.json(metricsDocument("1.2.4", new Date(now).toISOString())));
  await Promise.all(work);
  assert.equal((await (await handle(request(other))).json()).stale, false);
});

test("an edge fallback extends the in-flight fetch through body streaming but still times out", async () => {
  const work: Promise<unknown>[] = [];
  const notices: string[] = [];
  const now = NOW + 7200000;
  let calls = 0;
  let signal: AbortSignal | undefined;
  const handle = createHandler(
    {
      now: () => now,
      timeoutMs: 20,
      backgroundTimeoutMs: 100,
      retryDelayMs: 0,
      onDiagnostic: (event) => notices.push(event.category),
      waitUntil: (p) => work.push(p),
      fetch: async (_, init) => {
        calls++;
        signal = init?.signal ?? undefined;
        return new Response(new ReadableStream(), {
          headers: { "content-type": "application/json" },
        });
      },
    },
    undefined,
    () => ({
      read: async () => ({
        checkedAt: NOW,
        release: {
          latest_version: "1.2.3",
          published_at: "2026-10-21T08:00:00Z",
          release_url: "https://github.com/sebastian-software/dalo/releases/tag/dalo-v1.2.3",
        },
      }),
      write: () => {},
    }),
  );
  assert.equal((await (await handle(request())).json()).stale, true);
  await new Promise((resolve) => setTimeout(resolve, 35));
  assert.equal(signal?.aborted, false);
  await Promise.all(work);
  assert.equal(signal?.aborted, true);
  assert.equal(calls, 1);
  assert.deepEqual(notices, ["timeout"]);
});
