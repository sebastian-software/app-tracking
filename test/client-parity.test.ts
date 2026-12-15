import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import {
  cpuFamily,
  discoverRepositoryContext,
  projectIdentity,
} from "../packages/node-client/src/context.ts";
import { endpoint } from "../packages/node-client/src/transport.ts";

test("cpuFamily aligns arm64 Linux unknown model strings with Rust", () => {
  assert.equal(cpuFamily(""), "unknown");
  assert.equal(cpuFamily("   "), "unknown");
  assert.equal(cpuFamily("unknown"), "unknown");
  assert.equal(cpuFamily("Unknown"), "unknown");
  assert.equal(cpuFamily("Apple M4 Max"), "apple_m4");
  assert.equal(cpuFamily("Intel(R) Core(TM) i7"), "intel");
  assert.equal(cpuFamily("AMD Ryzen 9"), "amd");
  assert.equal(cpuFamily("ARM Neoverse N1"), "other");
});

test("projectIdentity and discoverRepositoryContext strip UTF-8 BOM from package.json", async () => {
  const plainJson = JSON.stringify({
    name: "example",
    repository: "github:example-org/bom-repo",
  });
  const bomJson = `\uFEFF${plainJson}`;
  const expected = projectIdentity({ origin: null, packageJson: plainJson });
  assert.match(expected ?? "", /^[a-f0-9]{64}$/);
  assert.equal(projectIdentity({ origin: null, packageJson: bomJson }), expected);

  const dir = await mkdtemp(join(tmpdir(), "app-tracking-bom-"));
  try {
    await writeFile(join(dir, "package.json"), bomJson, "utf8");
    const ctx = await discoverRepositoryContext(dir);
    assert.equal(projectIdentity(ctx), expected);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("transport endpoint rejects shortened and encoded IPv4 loopback forms", () => {
  assert.equal(endpoint("http://127.0.0.1:8787", true).origin, "http://127.0.0.1:8787");
  assert.equal(endpoint("http://[::1]:8787", true).origin, "http://[::1]:8787");
  for (const invalid of [
    "http://127.1:8787",
    "http://127.0.1:8787",
    "http://0177.0.0.1:8787",
    "http://2130706433:8787",
    "http://localhost:8787",
    "https://example.com\\path",
  ]) {
    assert.throws(() => endpoint(invalid, true), { code: "Configuration" }, invalid);
  }
});
