import assert from "node:assert/strict";
import { test } from "node:test";
import {
  classifyAdvisories,
  isIgnoredBunnyDevAdvisory,
  parsePnpmAuditOutput,
  type AuditAdvisory,
} from "../scripts/ci/audit-deps.ts";

function makeAdvisory(overrides: Partial<AuditAdvisory> = {}): AuditAdvisory {
  return {
    id: 1,
    github_advisory_id: "GHSA-test-0000-0001",
    module_name: "hono",
    severity: "moderate",
    title: "Test advisory",
    url: "https://github.com/advisories/GHSA-test-0000-0001",
    findings: [
      {
        version: "4.13.13",
        paths: [
          ".>@bunny.net/edgescript-sdk>@hono/node-server>hono",
          ".>@bunny.net/edgescript-sdk>hono",
        ],
        dev: true,
      },
    ],
    ...overrides,
  };
}

test("ignores documented dev-only hono and @hono/node-server advisories under @bunny.net/edgescript-sdk", () => {
  const hono = makeAdvisory();
  const nodeServer = makeAdvisory({
    id: 2,
    module_name: "@hono/node-server",
    findings: [
      {
        version: "1.19.17",
        paths: [".>@bunny.net/edgescript-sdk>@hono/node-server"],
        dev: true,
      },
    ],
  });
  assert.equal(isIgnoredBunnyDevAdvisory(hono), true);
  assert.equal(isIgnoredBunnyDevAdvisory(nodeServer), true);

  const result = classifyAdvisories({
    advisories: { "1": hono, "2": nodeServer },
    metadata: {},
  });
  assert.equal(result.actionable.length, 0);
  assert.equal(result.ignored.length, 2);
});

test("flags any other module or non-bunny path or non-dev finding as actionable", () => {
  const jose = makeAdvisory({
    id: 3,
    module_name: "jose",
    findings: [{ version: "6.3.1", paths: [".>jose"], dev: true }],
  });
  const directHono = makeAdvisory({
    id: 4,
    module_name: "hono",
    findings: [
      {
        version: "4.13.13",
        paths: [".>@bunny.net/edgescript-sdk>hono", ".>hono"],
        dev: true,
      },
    ],
  });
  const prodHono = makeAdvisory({
    id: 5,
    module_name: "hono",
    findings: [
      {
        version: "4.13.13",
        paths: [".>@bunny.net/edgescript-sdk>hono"],
        dev: false,
      },
    ],
  });
  const bunnyItself = makeAdvisory({
    id: 6,
    module_name: "@bunny.net/edgescript-sdk",
    findings: [
      {
        version: "0.13.0",
        paths: [".>@bunny.net/edgescript-sdk"],
        dev: true,
      },
    ],
  });

  for (const advisory of [jose, directHono, prodHono, bunnyItself]) {
    assert.equal(isIgnoredBunnyDevAdvisory(advisory), false);
  }
  const result = classifyAdvisories({
    advisories: { "3": jose, "4": directHono, "5": prodHono, "6": bunnyItself },
    metadata: {},
  });
  assert.equal(result.actionable.length, 4);
  assert.equal(result.ignored.length, 0);
});

test("parsePnpmAuditOutput fails closed on invalid JSON, error payloads, or unexplained non-zero exit", () => {
  assert.throws(() => parsePnpmAuditOutput("not json", 1, "network error"), /valid JSON/);
  assert.throws(
    () => parsePnpmAuditOutput(JSON.stringify({ error: { code: "ERR" } }), 1),
    /pnpm audit failed/,
  );
  assert.throws(
    () => parsePnpmAuditOutput(JSON.stringify({ advisories: {}, metadata: {} }), 1, "registry 500"),
    /exited with status 1 without reporting advisories/,
  );

  const clean = parsePnpmAuditOutput(JSON.stringify({ advisories: {}, metadata: {} }), 0);
  assert.deepEqual(clean.advisories, {});
});
