import assert from "node:assert/strict";
import { test } from "node:test";
import { parseTagVersion, verifyRegistryParity } from "../scripts/ci/verify-registry-parity.ts";

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

function createClock() {
  let current = 0;
  const waits: number[] = [];
  return {
    now: () => current,
    wait: async (ms: number) => {
      waits.push(ms);
      current += ms;
    },
    waits,
  };
}

test("parseTagVersion accepts stable release tags and rejects malformed tags", () => {
  assert.equal(parseTagVersion("app-tracking-v0.11.2"), "0.11.2");
  for (const bad of [
    "",
    "v0.11.2",
    "0.11.2",
    "app-tracking-v0.11.2-rc.1",
    "app-tracking-v01.0.0",
  ]) {
    assert.throws(() => parseTagVersion(bad));
  }
});

test("verifyRegistryParity succeeds when both crates.io and npm publish the version", async () => {
  const clock = createClock();
  const result = await verifyRegistryParity("0.11.2", {
    ...clock,
    request: async (input) => {
      const url = String(input);
      if (url.startsWith("https://crates.io/")) {
        return jsonResponse({ version: { num: "0.11.2", yanked: false } });
      }
      if (url.startsWith("https://registry.npmjs.org/")) {
        return jsonResponse({ name: "@sebastian-software/app-tracking", version: "0.11.2" });
      }
      assert.fail(`unexpected URL: ${url}`);
    },
  });
  assert.equal(result.version, "0.11.2");
  assert.equal(result.cratesIo.status, "published");
  assert.equal(result.npm.status, "published");
  assert.equal(result.attempts, 1);
  assert.deepEqual(clock.waits, []);
});

test("verifyRegistryParity retries transient indexing propagation delays before succeeding", async () => {
  const clock = createClock();
  let npmCalls = 0;
  const result = await verifyRegistryParity("0.11.2", {
    ...clock,
    timeoutMs: 30_000,
    intervalMs: 10_000,
    request: async (input) => {
      const url = String(input);
      if (url.startsWith("https://crates.io/")) {
        return jsonResponse({ version: { num: "0.11.2", yanked: false } });
      }
      npmCalls++;
      if (npmCalls < 3) return new Response("Not Found", { status: 404 });
      return jsonResponse({ name: "@sebastian-software/app-tracking", version: "0.11.2" });
    },
  });
  assert.equal(result.attempts, 3);
  assert.deepEqual(clock.waits, [10_000, 10_000]);
});

test("verifyRegistryParity fails loudly when crates.io is published but npm is missing", async () => {
  const clock = createClock();
  await assert.rejects(
    verifyRegistryParity("0.11.2", {
      ...clock,
      timeoutMs: 20_000,
      intervalMs: 10_000,
      request: async (input) => {
        const url = String(input);
        if (url.startsWith("https://crates.io/")) {
          return jsonResponse({ version: { num: "0.11.2", yanked: false } });
        }
        return new Response("Not Found", { status: 404 });
      },
    }),
    /Registry divergence for app-tracking 0\.11\.2: crates\.io has 0\.11\.2 published, but npm \(@sebastian-software\/app-tracking\) is missing it\. Re-run Release with recover_tag=app-tracking-v0\.11\.2\./,
  );
  assert.deepEqual(clock.waits, [10_000, 10_000]);
});

test("verifyRegistryParity fails loudly when npm is published but crates.io is missing", async () => {
  const clock = createClock();
  await assert.rejects(
    verifyRegistryParity("0.11.2", {
      ...clock,
      timeoutMs: 10_000,
      intervalMs: 10_000,
      request: async (input) => {
        const url = String(input);
        if (url.startsWith("https://crates.io/")) {
          return new Response("Not Found", { status: 404 });
        }
        return jsonResponse({ name: "@sebastian-software/app-tracking", version: "0.11.2" });
      },
    }),
    /Registry divergence for app-tracking 0\.11\.2: npm \(@sebastian-software\/app-tracking\) has 0\.11\.2 published, but crates\.io is missing it\. Re-run Release with recover_tag=app-tracking-v0\.11\.2\./,
  );
});

test("verifyRegistryParity fails loudly when both registries are missing", async () => {
  const clock = createClock();
  await assert.rejects(
    verifyRegistryParity("0.11.2", {
      ...clock,
      timeoutMs: 0,
      request: async () => new Response("Not Found", { status: 404 }),
    }),
    /Registry publication missing for app-tracking 0\.11\.2: neither crates\.io nor npm/,
  );
});

test("verifyRegistryParity fails immediately on yanked crate or deprecated npm version", async () => {
  const clock = createClock();
  await assert.rejects(
    verifyRegistryParity("0.11.2", {
      ...clock,
      timeoutMs: 60_000,
      intervalMs: 10_000,
      request: async (input) => {
        const url = String(input);
        if (url.startsWith("https://crates.io/")) {
          return jsonResponse({ version: { num: "0.11.2", yanked: true } });
        }
        return jsonResponse({ name: "@sebastian-software/app-tracking", version: "0.11.2" });
      },
    }),
    /crates\.io=yanked, npm=published/,
  );
  assert.deepEqual(clock.waits, []);

  await assert.rejects(
    verifyRegistryParity("0.11.2", {
      ...clock,
      timeoutMs: 60_000,
      intervalMs: 10_000,
      request: async (input) => {
        const url = String(input);
        if (url.startsWith("https://crates.io/")) {
          return jsonResponse({ version: { num: "0.11.2", yanked: false } });
        }
        return jsonResponse({
          name: "@sebastian-software/app-tracking",
          version: "0.11.2",
          deprecated: "broken build",
        });
      },
    }),
    /crates\.io=published, npm=deprecated/,
  );
  assert.deepEqual(clock.waits, []);
});

test("verifyRegistryParity supports legacy crate-only releases without querying npm", async () => {
  const clock = createClock();
  const result = await verifyRegistryParity("0.5.0", {
    ...clock,
    requireNpm: false,
    request: async (input) => {
      const url = String(input);
      assert.ok(url.startsWith("https://crates.io/"), `expected only crates.io, got ${url}`);
      return jsonResponse({ version: { num: "0.5.0", yanked: false } });
    },
  });
  assert.equal(result.cratesIo.status, "published");
  assert.equal(result.npm.status, "skipped");
});
