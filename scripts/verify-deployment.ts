import assert from "node:assert/strict";
import { catalog, versionPath } from "../src/catalog.ts";
import { record } from "../src/contract.ts";
import { FRESH_SECONDS, MAX_AGE_SECONDS } from "../src/resolver.ts";

/**
 * Backoff before each retry of a version probe that hit a transient upstream failure.
 * A cold isolate without a stored last eligible result answers `503 release_unavailable`
 * when its first upstream fetch fails, even though the new bundle is already serving.
 * About 30 seconds in total keeps the probe bounded while riding out a short upstream
 * hiccup. A stored result answers with `stale: true` instead, which the probe accepts.
 */
export const VERSION_RETRY_DELAYS_MS: readonly number[] = [1_000, 2_000, 4_000, 8_000, 15_000];

function isNetworkError(error: unknown) {
  // fetch() rejects with a TypeError on connection failures; AbortSignal.timeout() rejects
  // with a TimeoutError. Assertion failures (for example a wrong revision) stay fatal.
  return (
    error instanceof TypeError ||
    (error instanceof DOMException && ["TimeoutError", "AbortError"].includes(error.name))
  );
}

export async function verifyDeployment(
  base: string,
  revision: string,
  fetcher: typeof fetch = fetch,
  telemetryEnabled = false,
  reportingEnabled = false,
  eventsSupported = true,
  preCache = false,
  retryDelaysMs: readonly number[] = VERSION_RETRY_DELAYS_MS,
) {
  const url = new URL(base);
  assert.equal(url.protocol, "https:");
  assert.equal(url.pathname, "/");
  assert.equal(url.search, "");
  assert.equal(url.username + url.password, "");
  const get = async (path: string, headers?: HeadersInit) => {
    const requestHeaders = new Headers(headers);
    requestHeaders.set("DNT", "1");
    const response = await fetcher(new URL(path, base), {
      headers: requestHeaders,
      redirect: "error",
      signal: AbortSignal.timeout(10_000),
    });
    assert.equal(
      response.headers.get("x-app-revision"),
      revision,
      "Unexpected deployed revision (or stale CDN cache)",
    );
    return response;
  };
  // Version routes depend on upstream release sources. Retry only a transient
  // `503 release_unavailable` or a network error; every other result is checked strictly.
  const getVersion = async (path: string, headers?: HeadersInit) => {
    const attempts = retryDelaysMs.length + 1;
    for (let attempt = 1; ; attempt++) {
      let reason: string;
      try {
        const response = await get(path, headers);
        if (response.status !== 503) return response;
        const code = record(
          record(
            await response
              .clone()
              .json()
              .catch(() => undefined),
          )?.error,
        )?.code;
        if (code !== "release_unavailable") return response;
        await response.body?.cancel();
        reason = "503 release_unavailable";
      } catch (error) {
        if (!isNetworkError(error)) throw error;
        reason = `network error (${error instanceof Error ? error.message : String(error)})`;
      }
      if (attempt >= attempts) {
        throw new Error(
          `Upstream release data stayed unavailable for ${path} after ${attempts} attempts ` +
            `(last: ${reason}). The deployed revision answered, so this points to an upstream ` +
            "outage rather than a broken deployment.",
        );
      }
      const delay = retryDelaysMs[attempt - 1]!;
      console.warn(
        `Transient ${reason} for ${path} (attempt ${attempt}/${attempts}); retrying in ${delay} ms`,
      );
      await new Promise((resolve) => setTimeout(resolve, delay));
    }
  };
  for (const path of ["/admin", "/v1/admin/usage"]) {
    for (let n = 0; n < 2; n++) {
      const response = await get(path);
      assert.equal(response.status, reportingEnabled ? (path === "/admin" ? 200 : 401) : 404);
      assert.match(response.headers.get("cache-control") ?? "", /no-store/);
      assert.notEqual(response.headers.get("cdn-cache")?.toUpperCase(), "HIT");
      await response.body?.cancel();
    }
  }
  if (reportingEnabled) {
    const login = await fetcher(new URL("/admin/login", base), {
      redirect: "manual",
      signal: AbortSignal.timeout(10_000),
    });
    assert.equal(login.headers.get("x-app-revision"), revision);
    assert.equal(login.status, 303);
    assert.match(login.headers.get("cache-control") ?? "", /private.*no-store/);
    assert.notEqual(login.headers.get("cdn-cache")?.toUpperCase(), "HIT");
    const cookies = login.headers.getSetCookie();
    // Assert booleans only: a failed live probe must never print cookie values.
    assert.ok(
      cookies.length === 1 &&
        cookies[0]!.startsWith("__Host-app-tracking-login=") &&
        cookies[0]!.includes("; Path=/; Secure; HttpOnly; SameSite=Lax; Max-Age=600") &&
        !/;\s*domain=/i.test(cookies[0]!),
      "The CDN removed or changed the secure login cookie",
    );
    await login.body?.cancel();
    const logout = await fetcher(new URL("/admin/logout", base), {
      method: "POST",
      headers: { Origin: new URL(base).origin, "X-App-Tracking-Action": "logout" },
      redirect: "error",
      signal: AbortSignal.timeout(10_000),
    });
    assert.equal(logout.headers.get("x-app-revision"), revision);
    assert.equal(logout.status, 200);
    const cleared = logout.headers.getSetCookie();
    assert.ok(
      cleared.length === 2 &&
        ["__Host-app-tracking-login=", "__Host-app-tracking-session="].every((name) =>
          cleared.some((value) => value.startsWith(name) && value.includes("Max-Age=0")),
        ),
      "The CDN removed or combined session-cookie deletion headers",
    );
    await logout.body?.cancel();
  }
  for (const entry of catalog) {
    const path = versionPath(entry);
    let hit = false;
    let stale = false;
    for (let n = 0; n < 8; n++) {
      const response = await getVersion(path);
      assert.equal(response.status, 200);
      const data = record(await response.json());
      assert.ok(data);
      assert.equal(data.tool_id, entry.tool);
      assert.equal(data.distribution, entry.distribution);
      const age = Date.now() - Date.parse(String(data.checked_at));
      assert.ok(age >= -300_000 && age < MAX_AGE_SECONDS * 1_000, "Version result expired");
      assert.equal(typeof data.stale, "boolean");
      stale = data.stale === true;
      assert.ok(stale || age < FRESH_SECONDS * 1_000, "Old snapshot was labeled fresh");
      if (stale) {
        // The deployment serves; release data is merely retained (for example
        // a cold isolate's stored result during an upstream hiccup).
        assert.ok(age >= FRESH_SECONDS * 1_000 - 5_000, "Fresh snapshot was labeled stale");
        assert.equal(response.headers.get("cache-control"), "no-store");
        assert.notEqual(response.headers.get("cdn-cache")?.toUpperCase(), "HIT");
        console.warn(
          `${path} answered with a retained stale result (checked_at ${String(data.checked_at)}); accepted`,
        );
        break;
      }
      const tag = response.headers.get("etag");
      assert.ok(tag);
      if (preCache) {
        assert.match(response.headers.get("cache-control") ?? "", /\bno-cache\b/);
        assert.notEqual(response.headers.get("cdn-cache")?.toUpperCase(), "HIT");
        assert.match(response.headers.get("x-app-version-cache") ?? "", /^(HIT|MISS)$/);
      }
      hit ||=
        response.headers.get(preCache ? "x-app-version-cache" : "cdn-cache")?.toUpperCase() ===
        "HIT";
      if (hit) {
        const conditional = await getVersion(path, { "If-None-Match": tag });
        if (preCache) assert.notEqual(conditional.headers.get("cdn-cache")?.toUpperCase(), "HIT");
        if (conditional.status === 200) {
          assert.notEqual(
            conditional.headers.get("etag"),
            tag,
            "An unchanged cached response must honor its validator",
          );
          hit = false;
        } else {
          assert.equal(conditional.status, 304);
          assert.equal(await conditional.text(), "");
          break;
        }
      }
      await new Promise((r) => setTimeout(r, 500));
    }
    assert.ok(
      stale || hit,
      preCache
        ? "No script cache HIT was observed within the bounded probe"
        : "No CDN cache HIT was observed within the bounded probe",
    );
    for (const invalid of [path + "?unexpected=1"]) {
      const response = await get(invalid);
      assert.equal(response.status, 400, "The cache served an invalid query");
      assert.equal(response.headers.get("cache-control"), "no-store");
      assert.notEqual(response.headers.get("cdn-cache")?.toUpperCase(), "HIT");
    }
  }
  for (const path of ["/health", "/v1/usage-batches", "/v1/event-batches"]) {
    for (let n = 0; n < 2; n++) {
      const response = await get(path);
      const enabled = telemetryEnabled && (path !== "/v1/event-batches" || eventsSupported);
      assert.equal(response.status, path === "/health" ? 200 : enabled ? 405 : 404);
      assert.equal(response.headers.get("cache-control"), "no-store");
      assert.notEqual(response.headers.get("cdn-cache")?.toUpperCase(), "HIT");
    }
  }
  if (telemetryEnabled) {
    for (const [method, path] of [
      ["PUT", "/v1/installations/00000000-0000-7000-8000-000000000001"],
      ["DELETE", "/v1/installations/00000000-0000-7000-8000-000000000001"],
      ["POST", "/v1/usage-batches"],
      ...(eventsSupported ? [["DELETE", `/v1/event-installations/${"0".repeat(64)}`]] : []),
    ]) {
      for (let n = 0; n < 2; n++) {
        const response = await fetcher(new URL(path, base), {
          method,
          headers: { "Content-Type": "application/json", "App-Tracking-Tool": "palamedes" },
          ...(method === "DELETE" ? {} : { body: "{}" }),
          redirect: "error",
          signal: AbortSignal.timeout(10_000),
        });
        assert.equal(response.headers.get("x-app-revision"), revision);
        assert.equal(response.status, 401);
        assert.equal(response.headers.get("cache-control"), "no-store");
        assert.notEqual(response.headers.get("cdn-cache")?.toUpperCase(), "HIT");
        assert.deepEqual(await response.json(), {
          schema_version: 1,
          error: { code: "unauthorized" },
        });
      }
    }
  }
  console.log("Deployment revision, version age/cache policy, and private cache bypass passed.");
}
export async function waitForRevision(
  base: string,
  revision: string,
  fetcher: typeof fetch = fetch,
) {
  let ready = false;
  for (let attempt = 0; attempt < 30; attempt++) {
    try {
      const health = await fetcher(new URL("/health", base), {
        redirect: "error",
        signal: AbortSignal.timeout(10_000),
      });
      ready = health.status === 200 && health.headers.get("x-app-revision") === revision;
      await health.body?.cancel();
      if (ready) break;
    } catch {
      /* Publication propagation can temporarily leave an unavailable edge. */
    }
    await new Promise((resolve) => setTimeout(resolve, 1000));
  }
  assert.ok(ready, "The expected published revision did not become ready within the bounded wait");
}
if (import.meta.main) {
  const base = process.env.DEPLOYMENT_BASE;
  const revision = process.env.RELEASE_REVISION;
  if (!base || !revision) throw new Error("DEPLOYMENT_BASE and RELEASE_REVISION are required");
  await waitForRevision(base, revision);
  await verifyDeployment(
    base,
    revision,
    fetch,
    process.env.TELEMETRY_ENABLED === "1",
    process.env.REPORTING_ENABLED === "1",
    true,
    process.env.SERVICE_METRICS_ENABLED === "1",
  );
}
