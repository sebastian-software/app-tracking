import assert from "node:assert/strict";
import test from "node:test";
import { catalog, versionPath } from "../src/catalog.ts";
import { checkVersions } from "../scripts/check-versions.ts";
import { NOW, versionFixture } from "./helpers.ts";

test("the operational probe checks every distribution and opts out of statistics", async () => {
  const seen: string[] = [];
  await checkVersions(
    async (input, init) => {
      const path = new URL(String(input)).pathname;
      seen.push(path);
      assert.equal(new Headers(init?.headers).get("dnt"), "1");
      assert.equal(init?.redirect, "error");
      assert.ok(init?.signal);
      const entry = catalog.find((item) => versionPath(item) === path)!;
      return Response.json({
        ...versionFixture(),
        tool_id: entry.tool,
        distribution: entry.distribution,
      });
    },
    () => NOW,
  );
  assert.deepEqual(seen, catalog.map(versionPath));
});

test("a single run reports all stale, old, malformed and unavailable routes", async () => {
  let index = 0;
  await assert.rejects(
    checkVersions(
      async () => {
        const entry = catalog[index++];
        const body = { ...versionFixture(), tool_id: entry.tool, distribution: entry.distribution };
        switch (index) {
          case 1:
            throw new Error("private");
          case 2:
            return new Response(null, { status: 503 });
          case 3:
            return Response.json({ ...body, stale: true });
          case 4:
            return Response.json({ ...body, checked_at: new Date(NOW - 7200001).toISOString() });
          case 5:
            return Response.json({ ...body, checked_at: "invalid" });
          case 6:
            return Response.json({ ...body, stale: undefined });
          default:
            return new Response("private");
        }
      },
      () => NOW,
    ),
    (error: Error) => {
      for (const entry of catalog) assert.ok(error.message.includes(versionPath(entry)));
      assert.match(error.message, /HTTP 503/);
      assert.match(error.message, /stale=true/);
      assert.match(error.message, /stale=false/);
      assert.doesNotMatch(error.message, /private/);
      return true;
    },
  );
});
