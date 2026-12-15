import assert from "node:assert/strict";
import { test } from "node:test";
import type { BunnyApi } from "../scripts/bunny.ts";
import { resolveBunnyTarget } from "../scripts/ci/resolve-bunny-target.ts";

test("resolveBunnyTarget discovers the existing target using GET requests only", async () => {
  const calls: { method: string; path: string }[] = [];
  const api: BunnyApi = async <T>(method: string, path: string): Promise<T> => {
    calls.push({ method, path });
    assert.equal(method, "GET", `unexpected mutating ${method} call to ${path}`);
    if (path.startsWith("/compute/script?")) {
      return {
        Items: [
          { Id: 10, Name: "other-script" },
          { Id: 42, Name: "app-tracking" },
        ],
      } as T;
    }
    if (path === "/compute/script/42") {
      return {
        Id: 42,
        Name: "app-tracking",
        LinkedPullZones: [{ Id: 99, PullZoneName: "sebastian-app-tracking" }],
      } as T;
    }
    assert.fail(`unexpected Bunny API call: ${method} ${path}`);
  };

  const target = await resolveBunnyTarget(api, "app-tracking", "sebastian-app-tracking");
  assert.deepEqual(target, {
    scriptId: 42,
    zoneId: 99,
    base: "https://sebastian-app-tracking.b-cdn.net",
  });
  assert.equal(calls.length, 2);
});

test("resolveBunnyTarget fails cleanly when the target script or zone is missing or ambiguous", async () => {
  const emptyApi: BunnyApi = async <T>(): Promise<T> => ({ Items: [] }) as T;
  await assert.rejects(
    resolveBunnyTarget(emptyApi, "app-tracking", "sebastian-app-tracking"),
    /does not exist for rollback/,
  );

  const ambiguousApi: BunnyApi = async <T>(): Promise<T> =>
    ({
      Items: [
        { Id: 1, Name: "app-tracking" },
        { Id: 2, Name: "app-tracking" },
      ],
    }) as T;
  await assert.rejects(
    resolveBunnyTarget(ambiguousApi, "app-tracking", "sebastian-app-tracking"),
    /Ambiguous deployment target/,
  );

  const wrongZoneApi: BunnyApi = async <T>(_method: string, path: string): Promise<T> => {
    if (path.startsWith("/compute/script?")) {
      return { Items: [{ Id: 42, Name: "app-tracking" }] } as T;
    }
    return { Id: 42, Name: "app-tracking", LinkedPullZones: [] } as T;
  };
  await assert.rejects(
    resolveBunnyTarget(wrongZoneApi, "app-tracking", "sebastian-app-tracking"),
    /Linked zone does not match/,
  );
});

test("resolveBunnyTarget rejects invalid deployment identifiers", async () => {
  const unusedApi: BunnyApi = async () => assert.fail("should not call Bunny API");
  await assert.rejects(
    resolveBunnyTarget(unusedApi, "../bad", "sebastian-app-tracking"),
    /Invalid deployment name/,
  );
});
