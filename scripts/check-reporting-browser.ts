import { profileFixture } from "../test/fixtures/profiles.ts";
import { historyFixture } from "../test/fixtures/history.ts";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { readFile, mkdir } from "node:fs/promises";
import { chromium } from "playwright";
import { createReportingHandler } from "../src/reporting/handler.ts";
import { eventFixture } from "../test/fixtures/events.ts";
import { usageFixture } from "../test/fixtures/reporting.ts";
import { workosBrowserFixture } from "../test/fixtures/workos-browser.ts";
import type { ReportingStorage } from "../src/reporting/storage.ts";

let requests = 0;
let handle: ReturnType<typeof createReportingHandler>;
/* The handler is initialized after the ephemeral port is known. */
const storage: () => ReportingStorage = () => ({
  async serviceRequests(query) {
    requests++;
    return {
      schema_version: 1,
      period: { from: query.from, until: query.until, covered_from: query.from },
      scope: { tool: query.tool },
      coverage: { unit: "origin_version_requests", retained_from: "2025-01-01", clipped: false },
      repository_devices: ["all", "palamedes"].includes(query.tool)
        ? [{ tool_id: "palamedes", count: "7" }]
        : [],
      versions: ["all", "palamedes"].includes(query.tool)
        ? [{ tool_id: "palamedes", version: "2.1.1", count: "12" }]
        : [],
      platforms: ["all", "palamedes"].includes(query.tool)
        ? [{ platform: "linux-ubuntu/24.4", count: "9" }]
        : [],
      context: ["all", "palamedes"].includes(query.tool)
        ? [
            { context: "ci/yes", count: "2" },
            { context: "nodejs/24", count: "4" },
          ]
        : [],
      rows:
        query.tool === "ardo"
          ? []
          : [
              {
                day: query.from,
                tool_id: "palamedes",
                distribution: "github",
                channel: "stable",
                status: 304,
                stale_count: "7",
                count: "42",
              },
            ],
    };
  },
  async profiles(query) {
    requests++;
    return profileFixture(query);
  },
  async history(query) {
    requests++;
    return historyFixture(query);
  },
  async events(query) {
    requests++;
    return eventFixture(query);
  },
  async usage(query) {
    requests++;
    return usageFixture(query);
  },
});
const server = createServer((incoming, outgoing) => {
  void (async () => {
    const fixtureURL = new URL(incoming.url!, `http://127.0.0.1:${port}`);
    if (
      fixtureURL.pathname === "/__workos-fixture/authorize" ||
      fixtureURL.pathname === "/__workos-fixture/logout"
    ) {
      const target = new URL(
        fixtureURL.searchParams.get(
          fixtureURL.pathname.endsWith("authorize") ? "redirect_uri" : "return_to",
        )!,
      );
      assert.equal(target.origin, `http://127.0.0.1:${port}`);
      if (fixtureURL.pathname.endsWith("authorize")) {
        target.searchParams.set("code", "fixture-code");
        target.searchParams.set("state", fixtureURL.searchParams.get("state")!);
      }
      outgoing.writeHead(303, { Location: target.href });
      outgoing.end();
      return;
    }
    const headers = new Headers();
    for (const [key, value] of Object.entries(incoming.headers))
      if (typeof value === "string") headers.set(key, value);
    const request = new Request(`http://127.0.0.1:${port}${incoming.url}`, {
      method: incoming.method,
      headers,
    });
    incoming.resume();
    const response = await handle(request);
    const responseHeaders = Object.fromEntries(response.headers),
      location = responseHeaders.location;
    function localProvider(value: string) {
      const url = new URL(value, `http://127.0.0.1:${port}`);
      if (url.origin !== "https://api.workos.com") return value;
      url.pathname = url.pathname.endsWith("authorize")
        ? "/__workos-fixture/authorize"
        : "/__workos-fixture/logout";
      return `http://127.0.0.1:${port}` + url.pathname + url.search;
    }
    if (location) responseHeaders.location = localProvider(location);
    let body = new Uint8Array(await response.arrayBuffer());
    if (fixtureURL.pathname === "/admin/logout" && response.status === 200) {
      const result = JSON.parse(new TextDecoder().decode(body));
      result.location = localProvider(result.location);
      body = new TextEncoder().encode(JSON.stringify(result));
    }
    outgoing.writeHead(response.status, {
      ...responseHeaders,
      "set-cookie": response.headers.getSetCookie(),
    });
    outgoing.end(body);
  })().catch(() => {
    outgoing.writeHead(500);
    outgoing.end();
  });
});
await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
const port = (server.address() as { port: number }).port;
const provider = await workosBrowserFixture(`http://127.0.0.1:${port}`);
handle = createReportingHandler(storage, provider.auth);
// Firefox and desktop Safari have no month picker: they keep `type=month` as the attribute but
// treat the field as plain text. Emulate that in Chromium so the fallback stays covered; WebKit
// itself cannot keep the secure session cookie over this plain-HTTP loopback fixture.
async function checkMonthTextFallback(errors: string[]) {
  const context = await browser.newContext({ viewport: { width: 1440, height: 1100 } });
  await context.addInitScript(() => {
    const type = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "type")!;
    Object.defineProperty(HTMLInputElement.prototype, "type", {
      ...type,
      set(value: string) {
        type.set!.call(this, value === "month" ? "x-unsupported-month" : value);
      },
    });
  });
  try {
    const page = await context.newPage();
    page.on("pageerror", (error) => errors.push(error.message));
    await page.route("**/*", (route) => {
      const url = new URL(route.request().url());
      return url.origin === `http://127.0.0.1:${port}` ? route.continue() : route.abort();
    });
    await page.goto(`http://127.0.0.1:${port}/admin`);
    await page.getByRole("link", { name: "Continue with WorkOS" }).click();
    await page.getByText("23,514", { exact: true }).waitFor();
    await page.getByLabel("Report", { exact: true }).selectOption("history");
    const loaded = page.getByText(
      "Monthly summaries loaded. Gaps and withheld groups are not zeroes.",
    );
    await loaded.waitFor();
    const through = page.getByLabel("Through (UTC)", { exact: true });
    assert.equal(await through.evaluate((input: HTMLInputElement) => input.type), "text");
    assert.equal(await through.getAttribute("placeholder"), "YYYY-MM");
    const defaultThrough = await through.inputValue();
    assert.match(defaultThrough, /^\d{4}-\d{2}$/);
    // Count browser requests: the handler rejects malformed queries before storage runs.
    let historyRequests = 0;
    page.on("request", (request) => {
      if (new URL(request.url()).pathname === "/v1/admin/history") historyRequests++;
    });
    for (const value of ["Nov 2026", "2026-1", "11/2026", "2026-13", "2026-02-01", "0000-01"]) {
      await through.fill(value);
      const before = historyRequests;
      await page.getByRole("button", { name: "Apply filters" }).click();
      await page.getByText("Enter a valid Through month (YYYY-MM).", { exact: true }).waitFor();
      assert.equal(historyRequests, before, value);
      assert.equal(await page.locator("#months").innerText(), "", value);
      assert.equal(await through.getAttribute("aria-invalid"), "true", value);
      assert.equal(await page.locator("#retry").isVisible(), false, value);
    }
    await page.evaluate(axe);
    const audit = await page.evaluate(async () =>
      (
        window as unknown as {
          axe: { run(options: unknown): Promise<{ violations: { id: string }[] }> };
        }
      ).axe.run({ runOnly: { type: "tag", values: ["wcag2a", "wcag2aa", "wcag21aa"] } }),
    );
    assert.deepEqual(
      audit.violations.map((item) => item.id),
      [],
    );
    await page.screenshot({
      path: "dist/reporting-evidence/history-text-fallback.png",
      fullPage: true,
    });
    const customFrom = new Date(defaultThrough + "-01T00:00:00Z");
    customFrom.setUTCMonth(customFrom.getUTCMonth() - 2);
    const from = customFrom.toISOString().slice(0, 7);
    await page.getByLabel("From (UTC)", { exact: true }).fill(from);
    await through.fill(defaultThrough);
    await page.getByRole("button", { name: "Apply filters" }).click();
    await loaded.waitFor();
    assert.equal(await through.getAttribute("aria-invalid"), null);
    assert.equal(await page.locator("#period").innerText(), from + " — " + defaultThrough);
    // Changing the stream must keep a typed range instead of resetting it to the preset.
    await page.getByLabel("History stream", { exact: true }).selectOption("events");
    await loaded.waitFor();
    assert.equal(await page.getByLabel("From (UTC)", { exact: true }).inputValue(), from);
    assert.equal(await page.locator("#period").innerText(), from + " — " + defaultThrough);
    await page.getByLabel("Report", { exact: true }).selectOption("legacy");
    await page.getByText("23,514", { exact: true }).waitFor();
    assert.equal(await through.evaluate((input: HTMLInputElement) => input.type), "date");
    assert.equal(await through.getAttribute("placeholder"), null);
  } finally {
    await context.close();
  }
}
const axe = await readFile(new URL("../node_modules/axe-core/axe.min.js", import.meta.url), "utf8");
const browser = await chromium.launch({
  headless: true,
  proxy: { server: "http://127.0.0.1:9", bypass: "127.0.0.1,localhost" },
});
try {
  const page = await browser.newPage({ viewport: { width: 1440, height: 1100 } });
  const errors: string[] = [];
  page.on("pageerror", (error) => errors.push(error.message));
  await page.route("**/*", (route) => {
    const url = new URL(route.request().url());
    return url.origin === `http://127.0.0.1:${port}` ? route.continue() : route.abort();
  });
  await page.goto(`http://127.0.0.1:${port}/admin`);
  await page.getByRole("heading", { name: "Maintainer access" }).waitFor();
  assert.equal(requests, 0);
  await page.getByText("Sign in to view usage statistics.", { exact: true }).waitFor();
  await mkdir("dist/reporting-evidence", { recursive: true });
  await page.screenshot({ path: "dist/reporting-evidence/login.png", fullPage: true });
  await page.getByRole("link", { name: "Continue with WorkOS" }).click();
  await page.getByText("23,514", { exact: true }).waitFor();
  assert.equal(requests, 1);
  assert.equal(await page.evaluate(() => localStorage.length + sessionStorage.length), 0);
  const cookies = await page.context().cookies();
  assert.ok(
    cookies.some(
      (cookie) =>
        cookie.name === "__Host-app-tracking-session" &&
        cookie.httpOnly &&
        cookie.secure &&
        cookie.sameSite === "Lax",
    ),
  );
  assert.ok(!(await page.content()).includes("fixture-refresh"));
  await page.evaluate(axe);
  const audit = await page.evaluate(async () => {
    const axe = (
      window as unknown as {
        axe: { run(options: unknown): Promise<{ violations: { id: string }[] }> };
      }
    ).axe;
    return axe.run({ runOnly: { type: "tag", values: ["wcag2a", "wcag2aa", "wcag21aa"] } });
  });
  assert.deepEqual(
    audit.violations.map((item) => item.id),
    [],
  );
  await mkdir("dist/reporting-evidence", { recursive: true });
  await page.screenshot({ path: "dist/reporting-evidence/desktop.png", fullPage: true });
  await page.getByLabel("Report", { exact: true }).selectOption("events");
  await page.getByLabel("Tool", { exact: true }).selectOption("ardo");
  await page.getByRole("button", { name: "Apply filters" }).click();
  await page.locator("#commands").getByText("ardo", { exact: true }).waitFor();
  assert.match(await page.locator("#commands").innerText(), /command: build/);
  await page.screenshot({ path: "dist/reporting-evidence/ardo.png", fullPage: true });
  const ardoServiceResponse = page.waitForResponse(
    (response) => new URL(response.url()).pathname === "/v1/admin/service-requests",
  );
  await page.getByLabel("Report", { exact: true }).selectOption("service");
  const ardoServiceQuery = new URL((await ardoServiceResponse).url()).searchParams;
  assert.equal(ardoServiceQuery.get("tool"), "ardo");
  assert.equal(ardoServiceQuery.has("mode"), false);
  assert.equal(ardoServiceQuery.has("metric"), false);
  await page.getByText("No version request counts are available for this period.").waitFor();
  assert.equal(await page.locator("#service-total").innerText(), "");
  assert.equal(await page.locator("#mode-filter").isVisible(), false);
  assert.equal(await page.locator("#detail-report").isVisible(), false);
  assert.equal(await page.locator("#ferrolex-option").getAttribute("disabled"), null);
  await page.getByLabel("Tool", { exact: true }).selectOption("palamedes");
  await page.getByRole("button", { name: "Apply filters" }).click();
  await page.getByText("42 requests", { exact: true }).waitFor();
  assert.match(await page.locator("#service-rows").innerText(), /palamedes \/ github \/ stable/);
  assert.deepEqual(await page.locator("#service-rows .number").allTextContents(), ["7", "42"]);
  await page.getByRole("region", { name: "Running version counts" }).getByText("2.1.1").waitFor();
  assert.equal(await page.locator("#service-versions").innerText(), "2.1.1\t12");
  await page
    .getByRole("region", { name: "Operating system counts" })
    .getByText("Linux / ubuntu 24.04")
    .waitFor();
  assert.equal(await page.locator("#service-platforms").innerText(), "Linux / ubuntu 24.04\t9");
  await page
    .getByRole("region", { name: "CI and Node.js request counts" })
    .getByText("Node.js 24")
    .waitFor();
  assert.equal(await page.locator("#service-context").innerText(), "CI detected\t2\nNode.js 24\t4");
  await page
    .getByRole("region", { name: "Repository–device pair counts" })
    .getByText("palamedes")
    .waitFor();
  assert.equal(await page.locator("#service-repository-devices").innerText(), "palamedes\t7");
  assert.match(
    await page.locator("#service-repository-devices-panel").innerText(),
    /last 30 UTC days/,
  );
  await page.setViewportSize({ width: 390, height: 844 });
  assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
  assert.ok(
    await page
      .locator("#service-table")
      .evaluate((region) => region.scrollWidth <= region.clientWidth),
  );
  await page.screenshot({
    path: "dist/reporting-evidence/version-requests-mobile.png",
    fullPage: true,
  });
  await page.setViewportSize({ width: 1440, height: 1100 });
  await page.screenshot({
    path: "dist/reporting-evidence/version-requests-desktop.png",
    fullPage: true,
  });
  await page.getByLabel("Tool", { exact: true }).selectOption("ardo");
  await page.getByLabel("Report", { exact: true }).selectOption("legacy");
  assert.equal(await page.locator("#tool").inputValue(), "all");
  assert.notEqual(await page.locator("#ardo-option").getAttribute("disabled"), null);
  assert.notEqual(await page.locator("#ferrolex-option").getAttribute("disabled"), null);
  await page.getByLabel("Report", { exact: true }).selectOption("events");
  await page.getByLabel("Metric", { exact: true }).selectOption("language.use");
  await page.getByText("source: dependency", { exact: false }).waitFor();
  await page.locator("#through").fill("");
  const beforeInvalidDay = requests;
  await page.getByLabel("Metric", { exact: true }).selectOption("resource.download");
  await page.getByText("Enter a valid Through date.").waitFor();
  assert.equal(requests, beforeInvalidDay);
  assert.equal(await page.locator("#invocations").innerText(), "—");
  await page.getByRole("button", { name: "30 days" }).click();
  await page
    .getByText("Loaded. Recent seven days are provisional; today may be partial.")
    .waitFor();
  await page.getByLabel("Tool", { exact: true }).selectOption("dalo");
  const beforeUnsupported = requests;
  await page.getByRole("button", { name: "Apply filters" }).click();
  await page
    .getByText(
      "This tool has no registered measurements for the selected metric. Choose another tool or metric.",
    )
    .waitFor();
  assert.equal(requests, beforeUnsupported);
  assert.equal(await page.locator("#invocations").innerText(), "—");
  await page.getByLabel("Tool", { exact: true }).selectOption("all");
  await page.getByLabel("Metric", { exact: true }).selectOption("language.use");
  await page.getByText("source: dependency", { exact: false }).waitFor();
  await page.getByLabel("Tool", { exact: true }).selectOption("ferriki");
  await page.getByRole("button", { name: "Apply filters" }).click();
  await page.getByText("source: explicit", { exact: false }).waitFor();
  assert.equal(await page.locator("#count-label").innerText(), "Language-use observations");
  await page.getByLabel("Breakdown", { exact: true }).selectOption("cpu_family");
  assert.equal(await page.locator("#systems td").first().innerText(), "unknown");
  await page.evaluate(axe);
  const eventAudit = await page.evaluate(async () => {
    return (
      window as unknown as {
        axe: { run(options: unknown): Promise<{ violations: { id: string }[] }> };
      }
    ).axe.run({ runOnly: { type: "tag", values: ["wcag2a", "wcag2aa", "wcag21aa"] } });
  });
  assert.deepEqual(
    eventAudit.violations.map((item) => item.id),
    [],
  );
  await page.screenshot({ path: "dist/reporting-evidence/events-desktop.png", fullPage: true });
  await page.setViewportSize({ width: 390, height: 844 });
  assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth));
  await page.screenshot({ path: "dist/reporting-evidence/events-mobile.png", fullPage: true });
  await page.route("**/v1/admin/events?**", (route) =>
    route.fulfill({
      status: 503,
      contentType: "application/json",
      body: JSON.stringify({ error: "service_unavailable" }),
    }),
  );
  await page.getByRole("button", { name: "Apply filters" }).click();
  await page
    .getByText("Statistics are unavailable. No zero values have been substituted.")
    .waitFor();
  assert.equal(await page.locator("#systems").innerText(), "");
  await page.unroute("**/v1/admin/events?**");
  await page.getByRole("button", { name: "Try again" }).click();
  await page.getByText("source: explicit", { exact: false }).waitFor();
  await page.getByLabel("Report", { exact: true }).selectOption("legacy");
  await page.getByText("23,514", { exact: true }).waitFor();
  assert.equal(await page.getByLabel("Tool", { exact: true }).inputValue(), "all");
  assert.equal(await page.locator("#systems-panel").isVisible(), false);
  await page.setViewportSize({ width: 1440, height: 1100 });
  await page.getByLabel("Report", { exact: true }).selectOption("history");
  await page
    .getByText("Monthly summaries loaded. Gaps and withheld groups are not zeroes.")
    .waitFor();
  assert.equal(await page.locator("#detail-report").isVisible(), false);
  assert.equal(await page.locator("#from").getAttribute("type"), "month");
  await page.getByLabel("History stream", { exact: true }).selectOption("events");
  await page
    .getByText("Monthly summaries loaded. Gaps and withheld groups are not zeroes.")
    .waitFor();
  await page.locator("#through").fill("");
  const beforeInvalidMonth = requests;
  await page.getByLabel("Metric", { exact: true }).selectOption("resource.download");
  await page.getByText("Enter a valid Through month (YYYY-MM).").waitFor();
  assert.equal(requests, beforeInvalidMonth);
  assert.equal(await page.locator("#months").innerText(), "");
  await page.getByRole("button", { name: "12 months" }).click();
  await page
    .getByText("Monthly summaries loaded. Gaps and withheld groups are not zeroes.")
    .waitFor();
  assert.ok((await page.locator("#months").innerText()).includes("Incomplete"));
  assert.ok((await page.locator("#months").innerText()).includes("Withheld"));
  assert.ok(
    (await page.locator("#history-breakdowns").innerText()).includes("version_family: 2.0"),
  );
  await page.evaluate(axe);
  const historyAudit = await page.evaluate(async () =>
    (
      window as unknown as {
        axe: { run(options: unknown): Promise<{ violations: { id: string }[] }> };
      }
    ).axe.run({ runOnly: { type: "tag", values: ["wcag2a", "wcag2aa", "wcag21aa"] } }),
  );
  assert.deepEqual(
    historyAudit.violations.map((item) => item.id),
    [],
  );
  await page.screenshot({ path: "dist/reporting-evidence/history-desktop.png", fullPage: true });
  await page.setViewportSize({ width: 390, height: 844 });
  assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
  await page.screenshot({ path: "dist/reporting-evidence/history-mobile.png", fullPage: true });
  await page.getByLabel("Report", { exact: true }).selectOption("profiles");
  await page
    .getByText("Overlap loaded for the complete selected period.", { exact: true })
    .waitFor();
  assert.equal(await page.locator("#tool-filter").isVisible(), false);
  assert.equal(await page.locator("#mode-filter").isVisible(), false);
  assert.ok((await page.locator("#profiles").innerText()).includes("dalo + palamedes"));
  assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
  await page.evaluate(axe);
  const profileAudit = await page.evaluate(async () =>
    (
      window as unknown as {
        axe: { run(options: unknown): Promise<{ violations: { id: string }[] }> };
      }
    ).axe.run({ runOnly: { type: "tag", values: ["wcag2a", "wcag2aa", "wcag21aa"] } }),
  );
  assert.deepEqual(
    profileAudit.violations.map((item) => item.id),
    [],
  );
  await page.screenshot({ path: "dist/reporting-evidence/profiles-mobile.png", fullPage: true });
  await page.setViewportSize({ width: 1440, height: 1100 });
  await page.screenshot({ path: "dist/reporting-evidence/profiles-desktop.png", fullPage: true });
  await page.getByLabel("Report", { exact: true }).selectOption("legacy");
  await page.getByText("23,514", { exact: true }).waitFor();
  await page.setViewportSize({ width: 1440, height: 1100 });
  await page.getByRole("button", { name: "7 days", exact: true }).click();
  await page
    .getByText("Loaded. Recent seven days are provisional; today may be partial.")
    .waitFor();
  assert.ok(requests >= 2);
  await page.route("**/v1/admin/usage?**", async (route) => {
    const response = await route.fetch(),
      body = await response.json();
    body.versions[0].tool_version = '<img src=x onerror="globalThis.leaked=true">';
    await route.fulfill({ response, json: body });
  });
  await page.getByRole("button", { name: "Apply filters" }).click();
  await page.waitForFunction(() =>
    document
      .querySelector("#versions td")
      ?.textContent?.includes('<img src=x onerror="globalThis.leaked=true">'),
  );
  assert.equal(await page.locator("#versions img").count(), 0);
  assert.equal(
    await page.evaluate(() => (window as unknown as { leaked?: boolean }).leaked),
    undefined,
  );
  await page.unroute("**/v1/admin/usage?**");
  await page.route("**/v1/admin/usage?**", (route) =>
    route.fulfill({
      status: 503,
      contentType: "application/json",
      body: JSON.stringify({ error: "service_unavailable" }),
    }),
  );
  await page.getByRole("button", { name: "Apply filters" }).click();
  await page
    .getByText("Statistics are unavailable. No zero values have been substituted.")
    .waitFor();
  assert.equal(await page.locator("#invocations").innerText(), "—");
  await page.unroute("**/v1/admin/usage?**");
  await page.getByRole("button", { name: "Try again" }).click();
  await page.getByText("23,514", { exact: true }).waitFor();
  // Gateways and CDNs can answer with HTML; that must not surface a JSON parser error.
  await page.route("**/v1/admin/usage?**", (route) =>
    route.fulfill({
      status: 502,
      contentType: "text/html",
      body: "<!doctype html><html><body>Bad gateway</body></html>",
    }),
  );
  await page.getByRole("button", { name: "Apply filters" }).click();
  await page
    .getByText("Statistics are unavailable. No zero values have been substituted.")
    .waitFor();
  assert.equal(await page.locator("#invocations").innerText(), "—");
  await page.unroute("**/v1/admin/usage?**");
  await page.route("**/v1/admin/usage?**", (route) => route.abort("failed"));
  await page.getByRole("button", { name: "Apply filters" }).click();
  await page.getByText("Statistics are unavailable. Try again.", { exact: true }).waitFor();
  await page.unroute("**/v1/admin/usage?**");
  // Other engines word network failures differently ("Load failed", "NetworkError when ...").
  for (const message of ["Load failed", "NetworkError when attempting to fetch resource."]) {
    await page.evaluate((text) => {
      const original = window.fetch;
      window.fetch = () => {
        window.fetch = original;
        return Promise.reject(new TypeError(text));
      };
    }, message);
    await page.getByRole("button", { name: "Apply filters" }).click();
    await page.getByText("Statistics are unavailable. Try again.", { exact: true }).waitFor();
    assert.equal(
      await page.locator("#status").innerText(),
      "Statistics are unavailable. Try again.",
    );
  }
  await page.route("**/v1/admin/usage?**", (route) =>
    route.fulfill({
      status: 422,
      contentType: "application/json",
      body: JSON.stringify({ error: "outside_retention", retained_from: "2026-09-18" }),
    }),
  );
  await page.getByRole("button", { name: "Apply filters" }).click();
  await page
    .getByText(
      "This period is outside the 90-day detail window. Data is available from 2026-09-18 (UTC). Choose a period that starts on or after that day.",
    )
    .waitFor();
  await page.unroute("**/v1/admin/usage?**");
  await page.getByRole("button", { name: "Try again" }).click();
  await page.getByText("23,514", { exact: true }).waitFor();
  for (const path of ["/admin/", "/admin?utm_source=newsletter", "/admin/?utm_source=newsletter"]) {
    const response = await page.request.get(`http://127.0.0.1:${port}${path}`, {
      maxRedirects: 0,
    });
    assert.equal(response.status(), 303, path);
    assert.equal(response.headers().location, "/admin", path);
  }
  await page.setViewportSize({ width: 390, height: 844 });
  await page.waitForFunction(
    () =>
      Number(document.querySelector("#chart svg")?.getAttribute("viewBox")?.split(" ")[2]) < 600,
  );
  assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth));
  await page.screenshot({ path: "dist/reporting-evidence/mobile.png", fullPage: true });
  await page.route("**/v1/admin/usage?**", async (route) => {
    const response = await route.fetch(),
      body = await response.json();
    body.coverage.has_observations = false;
    for (const key of Object.keys(body.totals)) body.totals[key] = "0";
    for (const row of body.daily)
      for (const key of ["invocations", "active_installations", "active_projects"]) row[key] = "0";
    body.daily = body.daily.slice(0, 1);
    body.commands = [];
    body.versions = [];
    await route.fulfill({ response, json: body });
  });
  await page.getByRole("button", { name: "Apply filters" }).click();
  await page.getByText("No reports have been received for this period.").waitFor();
  assert.equal(await page.locator("#invocations").innerText(), "0");
  assert.equal(await page.locator("#unknown").innerText(), "—");
  assert.equal(await page.locator("#chart circle").count(), 1);
  assert.equal(await page.locator("#chart circle").getAttribute("cy"), "170");
  assert.equal(await page.locator("#chart tbody tr").count(), 1);
  await page.unroute("**/v1/admin/usage?**");
  await page.route("**/admin/logout", (route) =>
    route.fulfill({
      status: 503,
      contentType: "application/json",
      body: JSON.stringify({ error: "service_unavailable" }),
    }),
  );
  await page.getByRole("button", { name: "Sign out" }).click();
  await page.getByText("Could not sign out. Use Sign out to try again.").waitFor();
  assert.equal(await page.locator("#workspace").isVisible(), false);
  assert.equal(await page.locator("#retry").isVisible(), false);
  await page.unroute("**/admin/logout");
  await Promise.all([
    page.waitForEvent("framenavigated"),
    page.getByRole("button", { name: "Sign out" }).click(),
  ]);
  await page.getByRole("heading", { name: "Maintainer access" }).waitFor();
  assert.equal(await page.locator("#commands").innerText(), "");
  assert.equal(
    (await page.context().cookies()).filter(
      (cookie) => cookie.name === "__Host-app-tracking-session",
    ).length,
    0,
  );
  await page.reload();
  await page.getByRole("heading", { name: "Maintainer access" }).waitFor();
  await checkMonthTextFallback(errors);
  assert.deepEqual(errors, []);
  console.log(
    "Reporting browser: WorkOS callback/PKCE, secure cookies, access, filters, no token storage, safe text, empty/failure/retry, non-JSON and network errors, month text fallback, logout/reload, responsive layout, and accessibility passed (synthetic provider/data).",
  );
} finally {
  await browser.close();
  provider.restore();
  await new Promise<void>((resolve, reject) =>
    server.close((error) => (error ? reject(error) : resolve())),
  );
}
