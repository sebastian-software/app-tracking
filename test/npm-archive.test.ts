import assert from "node:assert/strict";
import { test } from "node:test";
import { validateArchiveLayout, validatePackedManifest } from "../scripts/ci/check-npm-archive.ts";

const packed = [
  "package/LICENSE-APACHE",
  "package/dist/index.cjs",
  "package/dist/types/index.d.ts",
  "package/examples/cli-tool.mjs",
  "package/THIRD_PARTY_NOTICES.md",
  "package/package.json",
];

function files(entries: readonly string[]): void {
  validateArchiveLayout(
    entries,
    entries.map(() => "-"),
  );
}

test("the plain npm pack layout is accepted", () => {
  files(packed);
  validateArchiveLayout(["package/dist/", ...packed], ["d", ...packed.map(() => "-")]);
});

test("paths npm could normalize onto another entry are rejected", () => {
  for (const extra of [
    "other/package.json",
    "package/C:/package.json",
    "package/C:package.json",
    "package/dist\\package.json",
    "package//package.json",
    "package/./package.json",
    "package/../package.json",
    "package/dist/../package.json",
    "/package/package.json",
    "package/...",
    "package",
  ]) {
    assert.throws(() => files([...packed, extra]), /unexpected path/, extra);
  }
});

test("duplicate and case-colliding paths are rejected", () => {
  assert.throws(() => files([...packed, "package/package.json"]), /duplicate path/);
  assert.throws(() => files([...packed, "package/Package.json"]), /duplicate path/);
  assert.throws(
    () => validateArchiveLayout(["package/dist/", "package/dist"], ["d", "-"]),
    /duplicate path/,
  );
});

test("links, special files, missing manifests, and inconsistent listings are rejected", () => {
  assert.throws(
    () => validateArchiveLayout(packed, [...packed.slice(1).map(() => "-"), "l"]),
    /non-regular/,
  );
  assert.throws(
    () => validateArchiveLayout(packed, ["h", ...packed.slice(1).map(() => "-")]),
    /non-regular/,
  );
  assert.throws(
    () => files(packed.filter((entry) => entry !== "package/package.json")),
    /manifest/,
  );
  assert.throws(() => validateArchiveLayout(packed, ["-"]), /inconsistent/);
  assert.throws(() => validateArchiveLayout([], []), /empty/);
});

test("the packed manifest must match the tagged name, version, and publishConfig", () => {
  const source = {
    name: "@sebastian-software/app-tracking",
    version: "0.12.1",
    publishConfig: { access: "public" },
  };
  validatePackedManifest({ ...source, description: "built" }, source);
  for (const change of [
    { name: "@sebastian-software/other" },
    { version: "99.0.0" },
    { private: true },
    { publishConfig: { access: "public", registry: "https://registry.example.invalid/" } },
    { publishConfig: undefined },
  ]) {
    assert.throws(
      () => validatePackedManifest({ ...source, ...change }, source),
      /does not match/,
      JSON.stringify(change),
    );
  }
});
