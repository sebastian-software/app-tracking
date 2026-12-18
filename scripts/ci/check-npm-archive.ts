// Checks a packed npm release archive before the privileged publish job hands
// it to npm. The archive comes from an unprivileged build job, so it must have
// the plain `npm pack` layout and a manifest that matches the release tag.

import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";

// npm normalizes archive paths when it reads them (it strips the first
// component, separators, and drive prefixes, among other rules). Accepting only
// conservative path segments keeps every validated name equal to the name npm
// uses, so no second entry can stand in for the checked manifest.
const SEGMENT = /^[A-Za-z0-9_@+-][A-Za-z0-9._@+-]*$/;
const MANIFEST = "package/package.json";

interface Manifest {
  name?: unknown;
  version?: unknown;
  private?: unknown;
  publishConfig?: unknown;
  [field: string]: unknown;
}

export function validateArchiveLayout(entries: readonly string[], types: readonly string[]): void {
  if (entries.length === 0 || types.length !== entries.length) {
    throw new Error("The npm archive listing is empty or inconsistent");
  }
  const seen = new Set<string>();
  for (const [index, entry] of entries.entries()) {
    const type = types[index];
    if (type !== "-" && type !== "d") {
      throw new Error(`The npm archive contains a non-regular entry: ${JSON.stringify(entry)}`);
    }
    const path = type === "d" ? entry.replace(/\/$/, "") : entry;
    const [root, ...segments] = path.split("/");
    if (
      root !== "package" ||
      segments.length === 0 ||
      segments.some((segment) => !SEGMENT.test(segment) || /^\.+$/.test(segment))
    ) {
      throw new Error(`The npm archive contains an unexpected path: ${JSON.stringify(entry)}`);
    }
    const key = path.toLowerCase();
    if (seen.has(key)) {
      throw new Error(`The npm archive contains a duplicate path: ${JSON.stringify(entry)}`);
    }
    seen.add(key);
  }
  if (!entries.includes(MANIFEST) || types[entries.indexOf(MANIFEST)] !== "-") {
    throw new Error("The npm archive has no package manifest");
  }
}

export function validatePackedManifest(packed: Manifest, source: Manifest): void {
  // publishConfig can change the registry and other publish settings, so it
  // must match the tagged source exactly.
  const publishConfig = (manifest: Manifest) => JSON.stringify(manifest.publishConfig ?? null);
  if (
    typeof packed.name !== "string" ||
    packed.name !== source.name ||
    typeof packed.version !== "string" ||
    packed.version !== source.version ||
    packed.private !== undefined ||
    publishConfig(packed) !== publishConfig(source)
  ) {
    throw new Error("The npm archive manifest does not match the release tag");
  }
}

function lines(output: string): string[] {
  return output.split("\n").filter((line) => line !== "");
}

function main(): void {
  const archive = process.argv[2];
  if (!archive || archive.startsWith("--")) throw new Error("Pass the packed npm archive path");
  const tar = (...args: string[]) =>
    execFileSync("tar", [...args, archive], { encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
  validateArchiveLayout(
    lines(tar("-tzf")),
    lines(tar("-tvzf")).map((line) => line[0] ?? ""),
  );
  validatePackedManifest(
    JSON.parse(
      execFileSync("tar", ["-xzOf", archive, MANIFEST], {
        encoding: "utf8",
        maxBuffer: 16 * 1024 * 1024,
      }),
    ),
    JSON.parse(readFileSync("packages/node-client/package.json", "utf8")),
  );
  console.log("The npm archive layout and manifest match the release tag");
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) main();
