// Determines the npm dist-tag for a release without moving `latest` backwards
// during recovery of an older release tag.

import { appendFileSync, readFileSync } from "node:fs";

export const DEFAULT_PACKAGE_NAME = "@sebastian-software/app-tracking";

export type NpmDistTag = "latest" | "recovery";

export interface ParsedSemVer {
  major: number;
  minor: number;
  patch: number;
  prerelease: readonly (number | string)[];
}

const SEMVER_PATTERN =
  /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?(?:\+([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?$/;
const NUMERIC_IDENTIFIER = /^(0|[1-9]\d*)$/;
const ALL_DIGITS = /^\d+$/;

export function parseSemVer(version: string): ParsedSemVer {
  const match = SEMVER_PATTERN.exec(version);
  if (!match) {
    throw new Error(`Invalid SemVer version: ${version}`);
  }
  const major = Number(match[1]);
  const minor = Number(match[2]);
  const patch = Number(match[3]);
  if (
    !Number.isSafeInteger(major) ||
    !Number.isSafeInteger(minor) ||
    !Number.isSafeInteger(patch)
  ) {
    throw new Error(`SemVer numeric core out of safe integer range: ${version}`);
  }
  const prerelease: (number | string)[] = [];
  if (match[4] !== undefined) {
    for (const part of match[4].split(".")) {
      if (ALL_DIGITS.test(part)) {
        if (!NUMERIC_IDENTIFIER.test(part)) {
          throw new Error(`Invalid SemVer prerelease identifier with leading zero: ${version}`);
        }
        const numeric = Number(part);
        if (!Number.isSafeInteger(numeric)) {
          throw new Error(`SemVer prerelease identifier out of safe integer range: ${version}`);
        }
        prerelease.push(numeric);
      } else {
        prerelease.push(part);
      }
    }
  }
  return { major, minor, patch, prerelease };
}

/**
 * Compares two SemVer 2.0.0 versions per section 11 precedence rules.
 * Returns -1 if a < b, 0 if a == b, and 1 if a > b. Build metadata is ignored.
 */
export function compareSemVer(a: string, b: string): -1 | 0 | 1 {
  const left = parseSemVer(a);
  const right = parseSemVer(b);

  for (const [l, r] of [
    [left.major, right.major],
    [left.minor, right.minor],
    [left.patch, right.patch],
  ] as const) {
    if (l !== r) return l < r ? -1 : 1;
  }

  const leftHasPre = left.prerelease.length > 0;
  const rightHasPre = right.prerelease.length > 0;
  if (!leftHasPre && !rightHasPre) return 0;
  if (!leftHasPre) return 1;
  if (!rightHasPre) return -1;

  const shared = Math.min(left.prerelease.length, right.prerelease.length);
  for (let i = 0; i < shared; i++) {
    const l = left.prerelease[i]!;
    const r = right.prerelease[i]!;
    if (l === r) continue;
    if (typeof l === "number" && typeof r === "number") return l < r ? -1 : 1;
    if (typeof l === "number") return -1;
    if (typeof r === "number") return 1;
    return l < r ? -1 : 1;
  }

  if (left.prerelease.length !== right.prerelease.length) {
    return left.prerelease.length < right.prerelease.length ? -1 : 1;
  }
  return 0;
}

export function selectNpmDistTag(publishVersion: string, currentLatest: string | null): NpmDistTag {
  parseSemVer(publishVersion);
  if (currentLatest === null) return "latest";
  return compareSemVer(publishVersion, currentLatest) >= 0 ? "latest" : "recovery";
}

export async function fetchCurrentLatest(
  packageName: string = DEFAULT_PACKAGE_NAME,
  request: typeof fetch = fetch,
): Promise<string | null> {
  const response = await request(
    `https://registry.npmjs.org/-/package/${encodeURIComponent(packageName)}/dist-tags`,
    {
      redirect: "error",
      signal: AbortSignal.timeout(15_000),
    },
  );
  if (response.status === 404) return null;
  if (response.status !== 200) {
    throw new Error(`npm dist-tags lookup failed for ${packageName}: HTTP ${response.status}`);
  }
  const body = (await response.json()) as unknown;
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    throw new Error(`Unexpected npm dist-tags payload for ${packageName}`);
  }
  const latest = (body as Record<string, unknown>).latest;
  if (latest === undefined) return null;
  if (typeof latest !== "string") {
    throw new Error(`Invalid npm latest dist-tag for ${packageName}`);
  }
  parseSemVer(latest);
  return latest;
}

export async function resolveNpmDistTag(
  publishVersion: string,
  {
    packageName = DEFAULT_PACKAGE_NAME,
    request = fetch,
  }: { packageName?: string; request?: typeof fetch } = {},
): Promise<{ tag: NpmDistTag; currentLatest: string | null }> {
  parseSemVer(publishVersion);
  const currentLatest = await fetchCurrentLatest(packageName, request);
  return { tag: selectNpmDistTag(publishVersion, currentLatest), currentLatest };
}

async function main(): Promise<void> {
  const packageName = process.env.NPM_PACKAGE_NAME || DEFAULT_PACKAGE_NAME;
  const argVersion = process.argv[2];
  const publishVersion =
    argVersion && !argVersion.startsWith("--")
      ? argVersion
      : (
          JSON.parse(readFileSync("packages/node-client/package.json", "utf8")) as {
            version?: string;
          }
        ).version;
  if (!publishVersion) {
    throw new Error("Missing publish version (pass a SemVer argument or package manifest)");
  }

  const { tag, currentLatest } = await resolveNpmDistTag(publishVersion, { packageName });
  if (process.env.GITHUB_OUTPUT) {
    appendFileSync(process.env.GITHUB_OUTPUT, `tag=${tag}\n`);
  }
  console.log(
    `npm dist-tag for ${packageName} ${publishVersion}: ${tag} (registry latest: ${currentLatest ?? "none"})`,
  );
}

if (import.meta.main) await main();
