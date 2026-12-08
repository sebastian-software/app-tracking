import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { machineId, repositoryDevicePair } from "../packages/node-client/src/repository-device.ts";
import { UpdateClient } from "../packages/node-client/src/update.ts";

test("Node matches the shared repository-device digest fixtures", async () => {
  const cases = JSON.parse(
    readFileSync(new URL("../contracts/repository-device.fixture.json", import.meta.url), "utf8"),
  );
  for (const { name, origin, machine, digest } of cases) {
    assert.equal(
      await repositoryDevicePair(origin, async () => machine ?? undefined),
      digest ?? undefined,
      name,
    );
  }
  assert.equal(
    await repositoryDevicePair(null, async () => assert.fail("machine ID read without an origin")),
    undefined,
  );
});

test("the Node update client sends the combined hash as a header", async (t) => {
  const repository = "git@github.com:example-org/test-repository.git";
  const pair = await repositoryDevicePair(repository, () => machineId().catch(() => undefined));
  if (pair === undefined) return t.skip("No OS machine ID on this host");
  const checkedAt = new Date();
  const server = createServer((request, response) => {
    receivedPair = request.headers["app-tracking-repository-device"] === pair;
    rawUrlSent = JSON.stringify(request.headers).includes(repository);
    response.setHeader("Content-Type", "application/json");
    response.end(
      JSON.stringify({
        schema_version: 1,
        tool_id: "palamedes",
        distribution: "github",
        channel: "stable",
        latest_version: "2.0.0",
        published_at: checkedAt.toISOString(),
        checked_at: checkedAt.toISOString(),
        release_url: "https://github.com/example-org/test-repository/releases/2.0.0",
        stale: false,
      }),
    );
  });
  let receivedPair = false;
  let rawUrlSent = false;
  const root = await mkdtemp(join(tmpdir(), "app-tracking-repository-device-"));
  try {
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const { port } = server.address() as AddressInfo;
    const client = new UpdateClient({
      origin: "http://127.0.0.1:" + port,
      cacheRoot: root,
      tool: "palamedes",
      version: "1.0.0",
      distribution: "github",
    });
    const checked = await client.check("enabled", { repositoryOrigin: () => repository });
    assert.equal(checked?.latestVersion, "2.0.0");
    assert.ok(receivedPair, "Only the combined digest should reach the update service");
    assert.equal(rawUrlSent, false);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await rm(root, { force: true, recursive: true });
  }
});
