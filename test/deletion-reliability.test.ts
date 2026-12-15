import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { Client } from "../packages/node-client/src/client.ts";
import {
  classifyDeletionResponse,
  statePath,
  type State,
} from "../packages/node-client/src/state.ts";
import { createEventHandler } from "../src/telemetry/events.ts";

function sampleBatch() {
  return {
    schema_version: 1,
    tool_id: "ferriki",
    batch_id: "a".repeat(64),
    collection: "opt_in",
    mode: "local",
    installation_id: "b".repeat(64),
    consented_at: Date.now(),
    rows: [
      {
        day: Math.floor(Date.now() / 86400000),
        metric: "resource.download",
        collection: "opt_in",
        tool_version: "2.0.0",
        dimensions: { kind: "grammar" },
        system: { os: "macos", os_version: "26.1", arch: "aarch64", cpu_family: "apple_m4" },
        count: 1,
      },
    ],
  };
}

test("Node deletion classifier distinguishes generic 404 and 503 from confirmed deletion", () => {
  for (const [label, status, cacheControl, retryAfter, body] of [
    ["HTML 404", 404, "no-store", undefined, "<html>404 Not Found</html>"],
    ["empty 404", 404, "no-store", undefined, ""],
    ["malformed JSON 404", 404, "no-store", undefined, "{not-json"],
    [
      "routing not_found 404",
      404,
      "no-store",
      undefined,
      '{"schema_version":1,"error":{"code":"not_found"}}',
    ],
    [
      "installation_not_found without Cache-Control",
      404,
      undefined,
      undefined,
      '{"schema_version":1,"error":{"code":"installation_not_found"}}',
    ],
    [
      "installation_not_found with public Cache-Control",
      404,
      "public, max-age=60",
      undefined,
      '{"schema_version":1,"error":{"code":"installation_not_found"}}',
    ],
    ["204 with non-empty body", 204, "no-store", undefined, "unexpected"],
  ] as const) {
    assert.deepEqual(
      classifyDeletionResponse(status, cacheControl, retryAfter, body),
      { kind: "failed", retryAfterMs: undefined },
      label,
    );
  }

  assert.deepEqual(
    classifyDeletionResponse(
      503,
      "no-store",
      "60",
      '{"schema_version":1,"error":{"code":"service_unavailable"}}',
    ),
    { kind: "failed", retryAfterMs: 60_000 },
  );

  assert.deepEqual(
    classifyDeletionResponse(
      404,
      "no-store",
      undefined,
      '{"schema_version":1,"error":{"code":"installation_not_found"}}',
    ),
    { kind: "complete" },
  );

  assert.deepEqual(classifyDeletionResponse(204, "no-store", undefined, ""), {
    kind: "complete",
  });
});

test("event handler maps tombstone-backed 404, retryable 503, and revoked 410 responses", async () => {
  const token = "c".repeat(64);
  const id = "b".repeat(64);
  const deleteRequest = () =>
    new Request(`https://tracking.example/v1/event-installations/${id}`, {
      method: "DELETE",
      headers: { Authorization: `Bearer ${token}`, "App-Tracking-Tool": "ferriki" },
    });

  const cappedHandler = createEventHandler({
    submitEvents: async () => ({ result: { error: "installation_revoked" } }),
    deleteEvents: async () => ({ result: { error: "service_unavailable" } }),
  });
  const capped = await cappedHandler(deleteRequest());
  assert.equal(capped.status, 503);
  assert.equal(capped.headers.get("cache-control"), "no-store");
  assert.equal(capped.headers.get("retry-after"), "60");
  assert.deepEqual(await capped.json(), {
    schema_version: 1,
    error: { code: "service_unavailable" },
  });

  const tombstonedHandler = createEventHandler({
    submitEvents: async () => ({ result: { error: "installation_revoked" } }),
    deleteEvents: async () => ({ result: { error: "installation_not_found" } }),
  });
  const notFound = await tombstonedHandler(deleteRequest());
  assert.equal(notFound.status, 404);
  assert.equal(notFound.headers.get("cache-control"), "no-store");
  assert.deepEqual(await notFound.json(), {
    schema_version: 1,
    error: { code: "installation_not_found" },
  });

  const delayedUpload = await tombstonedHandler(
    new Request("https://tracking.example/v1/event-batches", {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` },
      body: JSON.stringify(sampleBatch()),
    }),
  );
  assert.equal(delayedUpload.status, 410);
  assert.equal(delayedUpload.headers.get("cache-control"), "no-store");
  assert.deepEqual(await delayedUpload.json(), {
    schema_version: 1,
    error: { code: "installation_revoked" },
  });
});

const CLEAN_LOCAL_ENV_KEYS = [
  "CI",
  "CONTINUOUS_INTEGRATION",
  "GITHUB_ACTIONS",
  "GITLAB_CI",
  "BUILDKITE",
  "CIRCLECI",
  "JENKINS_URL",
  "TF_BUILD",
  "DO_NOT_TRACK",
  "APP_TRACKING_TELEMETRY",
  "APP_TRACKING_CI",
] as const;

async function withCleanLocalEnv<T>(run: () => Promise<T>): Promise<T> {
  const saved = new Map<string, string | undefined>();
  for (const key of CLEAN_LOCAL_ENV_KEYS) {
    saved.set(key, process.env[key]);
    delete process.env[key];
  }
  try {
    return await run();
  } finally {
    for (const [key, value] of saved) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
}

test("Node client worker retains credentials on generic 404 and 503 until confirmed tombstoned 404", async () => {
  await withCleanLocalEnv(async () => {
    const responses: { status: number; headers: Record<string, string>; body: string }[] = [
      {
        status: 404,
        headers: { "Cache-Control": "no-store", "Content-Type": "text/html" },
        body: "<html>404 Not Found</html>",
      },
      {
        status: 404,
        headers: { "Cache-Control": "no-store", "Content-Type": "application/json" },
        body: JSON.stringify({ schema_version: 1, error: { code: "not_found" } }),
      },
      {
        status: 404,
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ schema_version: 1, error: { code: "installation_not_found" } }),
      },
      {
        status: 503,
        headers: {
          "Cache-Control": "no-store",
          "Retry-After": "60",
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ schema_version: 1, error: { code: "service_unavailable" } }),
      },
      {
        status: 404,
        headers: { "Cache-Control": "no-store", "Content-Type": "application/json" },
        body: JSON.stringify({ schema_version: 1, error: { code: "installation_not_found" } }),
      },
    ];
    let requestCount = 0;
    const server = createServer((req, res) => {
      assert.equal(req.method, "DELETE");
      assert.match(req.url ?? "", /^\/v1\/event-installations\/[0-9a-f]{64}$/);
      const next = responses[requestCount++];
      assert.ok(next, "unexpected extra DELETE request");
      res.writeHead(next.status, next.headers);
      res.end(next.body);
    });
    const root = await mkdtemp(join(tmpdir(), "app-tracking-del-reliability-"));
    const stateRoot = join(root, "private");
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    try {
      const address = server.address();
      assert.ok(address && typeof address !== "string");
      const origin = `http://127.0.0.1:${address.port}`;
      const originHash = createHash("sha256").update(origin).digest("hex");
      const file = statePath(join(stateRoot, originHash, "ferriki", "node-events-v1"));
      const client = new Client({
        origin,
        stateRoot,
        tool: "ferriki",
        version: "1.2.3",
        interaction: "never",
        policy: { offline: false, ci: false },
      });
      await client.setOptIn(true);
      await client.delete();

      const readState = async (): Promise<State> => JSON.parse(await readFile(file, "utf8"));
      const initial = await readState();
      assert.ok(initial.identity);
      assert.equal(initial.deleting, true);

      const runDeleteAttempt = async () => {
        const state = await readState();
        const nonce = randomBytes(32).toString("hex");
        state.job = {
          nonce,
          generation: state.generation,
          created: Date.now(),
          batch: "delete",
        };
        state.nextAttempt = 0;
        await writeFile(file, JSON.stringify(state), "utf8");
        return client.runBackgroundWorker(nonce);
      };

      // First four attempts (generic 404s, missing Cache-Control, and 503) must stay retryable.
      for (let attempt = 1; attempt <= 4; attempt++) {
        assert.equal(await runDeleteAttempt(), false, `attempt ${attempt} must not complete`);
        const after = await readState();
        assert.deepEqual(after.identity, initial.identity, `attempt ${attempt} must keep identity`);
        assert.equal(after.deleting, true, `attempt ${attempt} must keep deleting flag`);
        assert.equal(after.failures, attempt, `attempt ${attempt} must increment failure count`);
        assert.equal((await client.status()).deletionPending, true);
      }

      // Contract-valid 404 installation_not_found with Cache-Control: no-store completes deletion.
      assert.equal(await runDeleteAttempt(), true);
      const finalState = await readState();
      assert.equal(finalState.identity, null);
      assert.equal(finalState.deleting, false);
      assert.equal(finalState.failures, 0);
      assert.equal((await client.status()).deletionPending, false);
      assert.equal(requestCount, responses.length);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
      await rm(root, { recursive: true, force: true });
    }
  });
});
