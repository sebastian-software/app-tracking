import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { runInNewContext } from "node:vm";
import { metricsDocument, NOW, path, request, versionFixture } from "../test/helpers.ts";

type Handler = (request: Request) => Promise<Response>;
let handle: Handler | undefined;
let requests = 0;
const environment = new Map<string, string>();
let databaseRequests = 0;
const background: Promise<unknown>[] = [];
const cachedVersions = new Map<string, Response>();
const diagnostics: string[] = [];
const bundle = await readFile("dist/edge.js", "utf8");
let clock = NOW;
let upstreamDown = false;
// Each call starts a new isolate that shares the edge cache with the others.
const startIsolate = () =>
  runInNewContext(bundle, {
    Bunny: {
      v1: {
        waitUntil(work: Promise<unknown>) {
          background.push(work);
        },
        serve(value: Handler) {
          handle = value;
        },
      },
    },
    caches: {
      async open(name: string) {
        assert.equal(name, "app-tracking-version-v1");
        return {
          async match(key: Request) {
            return cachedVersions.get(key.url)?.clone();
          },
          async put(key: Request, response: Response) {
            cachedVersions.set(key.url, response.clone());
          },
        };
      },
    },
    console: {
      warn(value: string) {
        diagnostics.push(value);
      },
    },
    Request,
    Response,
    Headers,
    URL,
    TextEncoder,
    TextDecoder,
    btoa,
    atob,
    CryptoKey,
    structuredClone,
    AbortController,
    AbortSignal,
    URLSearchParams,
    performance,
    Deno: { env: { get: (name: string) => environment.get(name) } },
    crypto,
    setTimeout,
    clearTimeout,
    Date: class extends Date {
      static now() {
        return clock;
      }
    },
    fetch: async (input: RequestInfo | URL) => {
      if (String(input).includes("fixture.pg.psdb.cloud")) {
        databaseRequests++;
        throw new Error("synthetic database outage");
      }
      requests++;
      if (upstreamDown) throw new TypeError("synthetic upstream outage");
      return Response.json(metricsDocument());
    },
  });
startIsolate();
assert.ok(handle, "The shipped SDK must register the HTTP handler through Bunny.v1.serve");
assert.equal(requests, 0, "Importing the bundle must not start a network request");
const version = await handle(request(path));
assert.equal(version.status, 200);
assert.deepEqual(await version.json(), versionFixture());
assert.equal((await handle(request("/v1/versions/dalo/standalone/stable"))).status, 200);
assert.equal((await handle(request("/health"))).headers.get("cache-control"), "no-store");
assert.equal(requests, 1);
await Promise.all(background);
assert.ok(
  cachedVersions.has("https://example.com" + path),
  "The last eligible result must be stored for cold isolates without service statistics",
);
assert.equal((await handle(request("/v1/usage-batches", { method: "POST" }))).status, 404);
environment.set("APP_TRACKING_TELEMETRY_ENABLED", "1");
environment.set("APP_TRACKING_DATABASE_URL", "synthetic invalid secret");
assert.equal((await handle(request("/v1/usage-batches", { method: "POST" }))).status, 503);
assert.equal((await handle(request(path))).status, 200);
assert.equal((await handle(request("/health"))).status, 200);
assert.equal(requests, 1, "Invalid telemetry configuration must not query storage or versions");
environment.set(
  "APP_TRACKING_DATABASE_URL",
  "postgresql://fixture:fixture@fixture.pg.psdb.cloud/app_tracking",
);
const privatePath = "/v1/installations/00000000-0000-7000-8000-000000000001";
assert.equal((await handle(request(privatePath, { method: "DELETE" }))).status, 401);
const failure = await handle(
  request(privatePath, {
    method: "DELETE",
    headers: { authorization: `Bearer ${"0".repeat(64)}` },
  }),
);
assert.equal(failure.status, 503);
assert.ok(!(await failure.text()).includes("outage"));
assert.equal(databaseRequests, 1);
assert.equal((await handle(request(path))).status, 200);
assert.equal((await handle(request("/health"))).status, 200);
environment.set("APP_TRACKING_TELEMETRY_ENABLED", "0");
assert.equal((await handle(request(privatePath, { method: "DELETE" }))).status, 404);
const reportingPath = "/v1/admin/usage?from=2026-10-01&until=2026-10-28";
assert.equal((await handle(request("/admin"))).status, 404);
environment.set("APP_TRACKING_REPORTING_ENABLED", "1");
assert.equal((await handle(request(reportingPath))).status, 503);
assert.equal((await handle(request("/health"))).status, 200);
environment.set(
  "APP_TRACKING_REPORTING_DATABASE_URL",
  "postgresql://fixture_reporter:fixture@fixture.pg.psdb.cloud/app_tracking",
);
environment.set("APP_TRACKING_WORKOS_CLIENT_ID", "client_fixture");
environment.set("APP_TRACKING_WORKOS_API_KEY", "sk_fixture_key_123");
environment.set("APP_TRACKING_WORKOS_ORGANIZATION_ID", "org_fixture");
environment.set("APP_TRACKING_WORKOS_COOKIE_PASSWORD", "1".repeat(64));
environment.set("APP_TRACKING_WORKOS_ISSUER", "https://api.workos.com");
environment.set("APP_TRACKING_REPORTING_ORIGIN", "https://example.com");
assert.equal((await handle(request("/admin"))).status, 200);
const login = await handle(request("/admin/login"));
assert.equal(login.status, 303);
assert.ok(login.headers.getSetCookie()[0]?.includes("HttpOnly"));
assert.equal(new URL(login.headers.get("location")!).origin, "https://api.workos.com");
assert.equal((await handle(request(reportingPath))).status, 401);
assert.equal(
  databaseRequests,
  1,
  "No unauthenticated reporting request may construct a database query",
);
const report = await handle(
  request(reportingPath, { headers: { authorization: `Bearer at_admin_v1_${"a".repeat(64)}` } }),
);
assert.equal(report.status, 401);
assert.match(report.headers.get("cache-control")!, /no-store/);
assert.ok(!(await report.text()).includes("outage"));
assert.equal(databaseRequests, 1);
assert.equal((await handle(request(path))).status, 200);
environment.set("APP_TRACKING_REPORTING_ENABLED", "0");
assert.equal((await handle(request(reportingPath))).status, 404);
environment.set("APP_TRACKING_SERVICE_METRICS_ENABLED", "1");
const before = databaseRequests;
const writes = background.length;
for (const name of ["DNT", "Sec-GPC"]) {
  const response = await handle(request(path, { headers: { [name]: "1" } }));
  assert.equal(response.status, 200);
  assert.equal(response.headers.get("x-app-version-cache"), "HIT");
  await Promise.all(background);
}
assert.equal(background.length, writes, "Opted-out cache hits schedule no background work");
assert.equal(databaseRequests, before);
const hit = await handle(request(path));
assert.equal(hit.status, 200);
assert.equal(hit.headers.get("x-app-version-cache"), "HIT");
await Promise.all(background);
assert.equal(background.length, writes + 1);
assert.equal(databaseRequests, before + 1);
assert.deepEqual(diagnostics, ["service_statistics_write_failed"]);
assert.equal((await handle(request("/health"))).status, 200);
assert.equal(background.length, writes + 1);
// A cold isolate during an upstream outage serves the stored result as stale
// instead of 503, and keeps refreshing in the background.
environment.set("APP_TRACKING_SERVICE_METRICS_ENABLED", "0");
clock = NOW + 2 * 3_600_000;
upstreamDown = true;
handle = undefined;
startIsolate();
const cold = handle as Handler | undefined;
assert.ok(cold, "The cold isolate must register its handler");
const coldRequests = requests;
const stale = await cold(request(path));
assert.equal(stale.status, 200);
assert.equal(stale.headers.get("cache-control"), "no-store");
assert.deepEqual(await stale.json(), { ...versionFixture(), stale: true });
await Promise.all(background);
assert.match(diagnostics.at(-1)!, /^version_upstream /);
assert.deepEqual(JSON.parse(diagnostics.at(-1)!.slice("version_upstream ".length)), {
  category: "network",
  encoding: "unknown",
  cache: "unknown",
  latencyMs: 0,
});
assert.ok(requests > coldRequests, "The cold isolate must refresh in the background");
console.log(
  "Deployment bundle: SDK registration, version contract, and health passed (local runtime harness).",
);
