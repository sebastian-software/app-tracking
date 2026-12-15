// Verifies that crates.io and npm both serve the exact released version after
// publish.yml runs, failing loudly with recovery instructions on divergence.

import { existsSync, readFileSync } from "node:fs";
import { setTimeout as delay } from "node:timers/promises";
import { DEFAULT_PACKAGE_NAME, parseSemVer } from "./npm-dist-tag.ts";

const CRATE_NAME = "app-tracking";
const TAG_PATTERN = /^app-tracking-v(\d+\.\d+\.\d+)$/;

export type RegistryState =
  | { status: "published" }
  | { status: "missing" }
  | { status: "yanked" }
  | { status: "deprecated" }
  | { status: "error"; detail: string };

export interface ParityResult {
  version: string;
  cratesIo: RegistryState;
  npm: RegistryState | { status: "skipped" };
  attempts: number;
}

export interface ParityOptions {
  requireNpm?: boolean;
  packageName?: string;
  request?: typeof fetch;
  wait?: (milliseconds: number) => Promise<void>;
  now?: () => number;
  timeoutMs?: number;
  intervalMs?: number;
}

export function parseTagVersion(tag: string): string {
  const match = TAG_PATTERN.exec(tag);
  if (!match) {
    throw new Error(`Invalid release tag: ${tag || "(empty)"}`);
  }
  const version = match[1]!;
  parseSemVer(version);
  return version;
}

function formatState(state: RegistryState | { status: "skipped" }): string {
  return state.status === "error" ? `error (${state.detail})` : state.status;
}

export async function checkCratesIo(
  version: string,
  request: typeof fetch = fetch,
): Promise<RegistryState> {
  try {
    const response = await request(`https://crates.io/api/v1/crates/${CRATE_NAME}/${version}`, {
      headers: {
        "User-Agent": "app-tracking-release (https://github.com/sebastian-software/app-tracking)",
      },
      redirect: "error",
      signal: AbortSignal.timeout(15_000),
    });
    if (response.status === 404) return { status: "missing" };
    if (response.status !== 200) {
      return { status: "error", detail: `HTTP ${response.status}` };
    }
    const body = (await response.json()) as {
      version?: { num?: string; yanked?: boolean };
    };
    if (body.version?.num !== version) {
      return { status: "error", detail: "unexpected crate version payload" };
    }
    return body.version.yanked === true ? { status: "yanked" } : { status: "published" };
  } catch (error) {
    return {
      status: "error",
      detail: error instanceof Error ? error.message : String(error),
    };
  }
}

export async function checkNpm(
  version: string,
  request: typeof fetch = fetch,
  packageName: string = DEFAULT_PACKAGE_NAME,
): Promise<RegistryState> {
  try {
    const response = await request(
      `https://registry.npmjs.org/${encodeURIComponent(packageName)}/${version}`,
      {
        redirect: "error",
        signal: AbortSignal.timeout(15_000),
      },
    );
    if (response.status === 404) return { status: "missing" };
    if (response.status !== 200) {
      return { status: "error", detail: `HTTP ${response.status}` };
    }
    const body = (await response.json()) as {
      name?: string;
      version?: string;
      deprecated?: string;
    };
    if (body.name !== packageName || body.version !== version) {
      return { status: "error", detail: "unexpected npm package payload" };
    }
    return body.deprecated ? { status: "deprecated" } : { status: "published" };
  } catch (error) {
    return {
      status: "error",
      detail: error instanceof Error ? error.message : String(error),
    };
  }
}

export async function verifyRegistryParity(
  version: string,
  {
    requireNpm = true,
    packageName = DEFAULT_PACKAGE_NAME,
    request = fetch,
    wait = delay,
    now = () => performance.now(),
    timeoutMs = 120_000,
    intervalMs = 10_000,
  }: ParityOptions = {},
): Promise<ParityResult> {
  parseSemVer(version);
  const deadline = now() + timeoutMs;
  let attempts = 0;
  let cratesIo: RegistryState = { status: "missing" };
  let npm: RegistryState | { status: "skipped" } = requireNpm
    ? { status: "missing" }
    : { status: "skipped" };

  for (;;) {
    attempts++;
    if (requireNpm) {
      [cratesIo, npm] = await Promise.all([
        checkCratesIo(version, request),
        checkNpm(version, request, packageName),
      ]);
    } else {
      cratesIo = await checkCratesIo(version, request);
      npm = { status: "skipped" };
    }

    const crateReady = cratesIo.status === "published";
    const npmReady = !requireNpm || npm.status === "published";
    if (crateReady && npmReady) {
      return { version, cratesIo, npm, attempts };
    }

    // Yanked or deprecated versions will not clear by waiting.
    if (cratesIo.status === "yanked" || npm.status === "deprecated") {
      break;
    }

    const remaining = deadline - now();
    if (remaining <= 0) break;
    const sleepMs = Math.min(intervalMs, remaining);
    console.log(
      `Waiting for registry parity for ${CRATE_NAME} ${version} ` +
        `(crates.io=${formatState(cratesIo)}, npm=${formatState(npm)}); ` +
        `retrying in ${Math.ceil(sleepMs / 1000)}s`,
    );
    await wait(sleepMs);
  }

  const tag = `${CRATE_NAME}-v${version}`;
  if (!requireNpm) {
    throw new Error(
      `crates.io publication check failed for legacy release ${CRATE_NAME} ${version}: ` +
        `crates.io=${formatState(cratesIo)}. Re-run Release with recover_tag=${tag}.`,
    );
  }

  if (cratesIo.status === "published" && npm.status === "missing") {
    throw new Error(
      `Registry divergence for ${CRATE_NAME} ${version}: crates.io has ${version} published, ` +
        `but npm (${packageName}) is missing it. Re-run Release with recover_tag=${tag}.`,
    );
  }
  if (npm.status === "published" && cratesIo.status === "missing") {
    throw new Error(
      `Registry divergence for ${CRATE_NAME} ${version}: npm (${packageName}) has ${version} ` +
        `published, but crates.io is missing it. Re-run Release with recover_tag=${tag}.`,
    );
  }
  if (cratesIo.status === "missing" && npm.status === "missing") {
    throw new Error(
      `Registry publication missing for ${CRATE_NAME} ${version}: neither crates.io nor npm ` +
        `(${packageName}) serves ${version}. Re-run Release with recover_tag=${tag}.`,
    );
  }
  throw new Error(
    `Registry parity check failed for ${CRATE_NAME} ${version}: ` +
      `crates.io=${formatState(cratesIo)}, npm=${formatState(npm)}. ` +
      `Re-run Release with recover_tag=${tag} after resolving the failure.`,
  );
}

function detectNodePackageEligible(manifestPath = "packages/node-client/package.json"): boolean {
  if (!existsSync(manifestPath)) return false;
  const manifest = JSON.parse(readFileSync(manifestPath, "utf8")) as { private?: boolean };
  return manifest.private !== true;
}

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  const positional = args.find((arg) => !arg.startsWith("--"));
  const tag = positional ?? process.env.TAG_NAME ?? "";
  const version = parseTagVersion(tag);

  let requireNpm: boolean;
  if (args.includes("--crate-only")) {
    requireNpm = false;
  } else if (args.includes("--require-npm")) {
    requireNpm = true;
  } else {
    requireNpm = detectNodePackageEligible();
  }

  const rawTimeout = process.env.PARITY_TIMEOUT_MS;
  const timeoutMs = rawTimeout ? Number(rawTimeout) : 120_000;
  if (!Number.isFinite(timeoutMs) || timeoutMs < 0) {
    throw new Error(`Invalid PARITY_TIMEOUT_MS: ${rawTimeout}`);
  }

  const result = await verifyRegistryParity(version, { requireNpm, timeoutMs });
  console.log(
    JSON.stringify({
      parity: true,
      version: result.version,
      crates_io: result.cratesIo.status,
      npm: result.npm.status,
      attempts: result.attempts,
    }),
  );
}

if (import.meta.main) await main();
