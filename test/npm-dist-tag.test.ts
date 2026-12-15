import assert from "node:assert/strict";
import { test } from "node:test";
import {
  compareSemVer,
  fetchCurrentLatest,
  parseSemVer,
  resolveNpmDistTag,
  selectNpmDistTag,
} from "../scripts/ci/npm-dist-tag.ts";

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

test("compareSemVer follows SemVer 2.0.0 numeric, prerelease, and build precedence", () => {
  assert.equal(compareSemVer("0.10.0", "0.11.0"), -1);
  assert.equal(compareSemVer("0.11.0", "0.10.0"), 1);
  assert.equal(compareSemVer("0.10.0", "0.9.9"), 1);
  assert.equal(compareSemVer("1.0.0", "0.99.99"), 1);
  assert.equal(compareSemVer("0.11.2", "0.11.2"), 0);
  assert.equal(compareSemVer("0.11.2+build.1", "0.11.2+build.2"), 0);

  // SemVer 2.0.0 section 11 ordering chain.
  const ordered = [
    "1.0.0-alpha",
    "1.0.0-alpha.1",
    "1.0.0-alpha.beta",
    "1.0.0-beta",
    "1.0.0-beta.2",
    "1.0.0-beta.11",
    "1.0.0-rc.1",
    "1.0.0",
  ];
  for (let i = 0; i < ordered.length; i++) {
    for (let j = i + 1; j < ordered.length; j++) {
      assert.equal(
        compareSemVer(ordered[i]!, ordered[j]!),
        -1,
        `expected ${ordered[i]} < ${ordered[j]}`,
      );
      assert.equal(
        compareSemVer(ordered[j]!, ordered[i]!),
        1,
        `expected ${ordered[j]} > ${ordered[i]}`,
      );
    }
  }
});

test("parseSemVer rejects malformed versions and leading zeros", () => {
  for (const bad of ["", "v0.11.2", "0.11", "01.0.0", "0.01.0", "0.1.0-01", "0.1.0-", "0.1.0+"]) {
    assert.throws(() => parseSemVer(bad), /Invalid SemVer/);
  }
});

test("selectNpmDistTag returns latest only when publishVersion >= currentLatest", () => {
  assert.equal(selectNpmDistTag("0.6.0", null), "latest");
  assert.equal(selectNpmDistTag("0.11.2", "0.11.2"), "latest");
  assert.equal(selectNpmDistTag("0.12.0", "0.11.2"), "latest");
  assert.equal(selectNpmDistTag("0.6.0", "0.5.0-bootstrap.0"), "latest");
  assert.equal(selectNpmDistTag("0.10.0", "0.11.0"), "recovery");
  assert.equal(selectNpmDistTag("0.11.1", "0.11.2"), "recovery");
  assert.equal(selectNpmDistTag("0.11.2-rc.1", "0.11.2"), "recovery");
});

test("resolveNpmDistTag handles unpublished packages and missing latest tag cleanly", async () => {
  let requestedUrl = "";
  const notFound = await resolveNpmDistTag("0.6.0", {
    request: async (input) => {
      requestedUrl = String(input);
      return new Response("Not Found", { status: 404 });
    },
  });
  assert.equal(
    requestedUrl,
    "https://registry.npmjs.org/-/package/%40sebastian-software%2Fapp-tracking/dist-tags",
  );
  assert.deepEqual(notFound, { tag: "latest", currentLatest: null });

  const bootstrapOnly = await resolveNpmDistTag("0.6.0", {
    request: async () => jsonResponse({ bootstrap: "0.5.0-bootstrap.0" }),
  });
  assert.deepEqual(bootstrapOnly, { tag: "latest", currentLatest: null });
});

test("resolveNpmDistTag returns recovery for older tags and latest for newer tags", async () => {
  const older = await resolveNpmDistTag("0.10.0", {
    request: async () => jsonResponse({ latest: "0.11.2", bootstrap: "0.5.0-bootstrap.0" }),
  });
  assert.deepEqual(older, { tag: "recovery", currentLatest: "0.11.2" });

  const newer = await resolveNpmDistTag("0.12.0", {
    request: async () => jsonResponse({ latest: "0.11.2" }),
  });
  assert.deepEqual(newer, { tag: "latest", currentLatest: "0.11.2" });
});

test("fetchCurrentLatest fails closed on registry errors or invalid dist-tag payloads", async () => {
  await assert.rejects(
    fetchCurrentLatest(
      "@sebastian-software/app-tracking",
      async () => new Response("err", { status: 503 }),
    ),
    /HTTP 503/,
  );
  await assert.rejects(
    fetchCurrentLatest("@sebastian-software/app-tracking", async () =>
      jsonResponse({ latest: 123 }),
    ),
    /Invalid npm latest dist-tag/,
  );
  await assert.rejects(
    fetchCurrentLatest("@sebastian-software/app-tracking", async () =>
      jsonResponse({ latest: "not-semver" }),
    ),
    /Invalid SemVer/,
  );
});
