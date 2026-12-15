import assert from "node:assert/strict";
import test from "node:test";
import { createProofHandler } from "../src/storage/proof-handler.ts";

test("proof handler enforces constant-time bearer verification and rejects invalid tokens", async () => {
  const secret = "0123456789abcdef".repeat(4);
  const originalFetch = globalThis.fetch;
  let dbCalls = 0;
  globalThis.fetch = async () => {
    dbCalls++;
    return Response.json({
      fields: [{ name: "result", dataTypeID: 3802 }],
      rows: [[JSON.stringify({ status: "accepted" })]],
      rowCount: 1,
      command: "SELECT",
      rowAsArray: true,
    });
  };
  try {
    const handle = createProofHandler(
      "postgresql://synthetic:synthetic@fixture.pg.psdb.cloud/postgres",
      secret,
    );
    const body = JSON.stringify({
      id: "synthetic",
      token_hash: "b".repeat(64),
      batch_id: "synthetic",
      content_hash: "c".repeat(64),
      rows: [],
    });

    const invalidAuthorizations: (string | undefined)[] = [
      undefined,
      "",
      "Bearer ",
      `bearer ${secret}`,
      `Token ${secret}`,
      `Bearer ${secret.slice(0, -1)}`,
      `Bearer ${secret}0`,
      `Bearer f${secret.slice(1)}`,
      `Bearer ${secret.slice(0, 32)}f${secret.slice(33)}`,
      `Bearer ${secret.slice(0, -1)}0`,
    ];
    for (const authorization of invalidAuthorizations) {
      const headers: Record<string, string> = { "content-type": "application/json" };
      if (authorization !== undefined) headers.authorization = authorization;
      const response = await handle(
        new Request("https://example.test/proof/submit", { method: "POST", headers, body }),
      );
      assert.equal(response.status, 401, `expected 401 for ${String(authorization)}`);
      assert.equal(response.headers.get("cache-control"), "no-store");
    }

    const withQuery = await handle(
      new Request("https://example.test/proof/submit?extra=1", {
        method: "POST",
        headers: { authorization: `Bearer ${secret}`, "content-type": "application/json" },
        body,
      }),
    );
    assert.equal(withQuery.status, 401);
    assert.equal(dbCalls, 0);

    const authorized = await handle(
      new Request("https://example.test/proof/submit", {
        method: "POST",
        headers: { authorization: `Bearer ${secret}`, "content-type": "application/json" },
        body,
      }),
    );
    assert.equal(authorized.status, 200);
    assert.equal(dbCalls, 1);
  } finally {
    globalThis.fetch = originalFetch;
  }
});
