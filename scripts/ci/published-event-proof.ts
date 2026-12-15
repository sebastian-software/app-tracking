// Two-phase published Rust event-client proof:
//   --build  builds the published-crate consumer WITHOUT database secrets so
//            third-party crate build scripts never run in a secret-bearing step.
//   --verify executes the already-built binary and checks owned rows in
//            Postgres without invoking cargo.

import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { access, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { promisify } from "node:util";
import { psql, quote } from "../storage/psql.ts";
import { cleanupEventProbe, EVENT_PROBE_BASE, saveEventProbe } from "../verify-events.ts";

const execute = promisify(execFile);

interface ProbeState {
  identity: { id: string; token: string; last_accepted_at: number } | null;
  open: Record<string, unknown>;
  batches: unknown[];
  next_attempt: number;
  deleting: boolean;
}

const VERSION_PATTERN = /^\d+\.\d+\.\d+$/;
const OWNER_PATTERN = /^[a-z][a-z0-9_]{0,62}$/;

export function isDatabaseSecretEnvKey(key: string): boolean {
  return key.endsWith("_DATABASE_URL") || key === "DATABASE_URL" || key === "MIGRATION_OWNER_ROLE";
}

export function assertBuildHasNoDatabaseSecrets(env: NodeJS.ProcessEnv): void {
  const leaked = Object.keys(env).filter((key) => isDatabaseSecretEnvKey(key) && env[key]);
  if (leaked.length > 0) {
    throw new Error(
      `Refusing to build third-party crates while database environment variables are present: ${leaked.sort().join(", ")}`,
    );
  }
}

export function stripDatabaseEnv(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const clean: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(env)) {
    if (!isDatabaseSecretEnvKey(key)) clean[key] = value;
  }
  return clean;
}

export function consumerManifest(version: string): string {
  assert.match(version, VERSION_PATTERN);
  return `[package]\nname = "published-event-consumer"\nversion = "0.0.0"\nedition = "2024"\n[workspace]\n[dependencies]\napp-tracking = "=${version}"\n`;
}

export function consumerBinaryPath(directory: string): string {
  return join(directory, "target", "debug", "published-event-consumer");
}

export async function buildPublishedConsumer(options: {
  version: string;
  directory: string;
  env?: NodeJS.ProcessEnv;
}): Promise<string> {
  const env = options.env ?? process.env;
  assertBuildHasNoDatabaseSecrets(env);
  assert.match(options.version, VERSION_PATTERN);
  const directory = resolve(options.directory);
  const msrv = /^rust-version = "([0-9.]+)"$/m.exec(await readFile("Cargo.toml", "utf8"))?.[1];
  assert.ok(msrv, "Missing workspace rust-version");

  await rm(directory, { recursive: true, force: true });
  await mkdir(join(directory, "src"), { recursive: true });
  await writeFile(join(directory, "Cargo.toml"), consumerManifest(options.version));
  await writeFile(
    join(directory, "src", "main.rs"),
    await readFile("crates/app-tracking/examples/unified-client-fixture.rs", "utf8"),
  );

  const cargo = (args: string[]) =>
    execute("cargo", [`+${msrv}`, ...args, "--manifest-path", join(directory, "Cargo.toml")], {
      timeout: 240_000,
      env,
      maxBuffer: 1024 * 1024,
    });

  await cargo(["build"]);
  const metadata = JSON.parse((await cargo(["metadata", "--format-version", "1"])).stdout) as {
    packages: { name: string; version: string; source?: string }[];
  };
  const dependency = metadata.packages.find((pkg) => pkg.name === "app-tracking");
  assert.ok(dependency?.version === options.version && dependency.source?.startsWith("registry+"));

  const executable = consumerBinaryPath(directory);
  await access(executable);
  return executable;
}

async function verifyPublishedConsumer(options: {
  version: string;
  directory: string;
  database: string;
  owner: string;
  env?: NodeJS.ProcessEnv;
}): Promise<void> {
  let stage = "configuration";
  const directory = resolve(options.directory);
  let cleaned = false;
  try {
    assert.match(options.version, VERSION_PATTERN);
    assert.ok(options.database && OWNER_PATTERN.test(options.owner));
    const executable = consumerBinaryPath(directory);
    await access(executable);

    const childEnv = stripDatabaseEnv(options.env ?? process.env);
    await cleanupEventProbe();

    const stateRoot = join(directory, "profile");
    const statePath = join(
      stateRoot,
      createHash("sha256").update(EVENT_PROBE_BASE).digest("hex"),
      "ferriki/events-v1/ci/state.json",
    );
    const env: NodeJS.ProcessEnv = {
      ...childEnv,
      APP_TRACKING_FIXTURE_ORIGIN: EVENT_PROBE_BASE,
      APP_TRACKING_FIXTURE_ROOT: stateRoot,
      APP_TRACKING_FIXTURE_CI: "1",
    };

    const invoke = (operation: string) =>
      execute(executable, [operation], { env, timeout: 15_000, maxBuffer: 8192 });
    const state = async (): Promise<ProbeState> => JSON.parse(await readFile(statePath, "utf8"));

    stage = "permission-boundary";
    assert.equal((await invoke("permission")).stdout.trim(), "Unavailable");
    await assert.rejects(access(statePath));
    await invoke("baseline");
    await invoke("record");
    const declined = await state();
    assert.ok(
      declined.identity === null &&
        Object.keys(declined.open).length === 0 &&
        declined.batches.length === 0,
    );
    await invoke("enable");
    const identity = (await state()).identity;
    assert.ok(
      identity && /^[0-9a-f]{64}$/.test(identity.id) && /^[0-9a-f]{64}$/.test(identity.token),
    );
    await saveEventProbe({
      id: identity.id,
      token: identity.token,
      tool: "ferriki",
      base: EVENT_PROBE_BASE,
    });

    stage = "verified-resource";
    const response = await fetch(new URL("/health", EVENT_PROBE_BASE), {
      redirect: "error",
      signal: AbortSignal.timeout(10_000),
    });
    assert.equal(response.status, 200);
    const resource = await response.text();
    assert.equal(resource, JSON.stringify({ status: "ok" }));
    env.APP_TRACKING_FIXTURE_RESOURCE_URL = `${EVENT_PROBE_BASE}/health`;
    env.APP_TRACKING_FIXTURE_RESOURCE_BYTES = String(Buffer.byteLength(resource));
    env.APP_TRACKING_FIXTURE_RESOURCE_SHA256 = createHash("sha256").update(resource).digest("hex");
    await invoke("exercise");

    const wait = async (predicate: (value: ProbeState) => boolean) => {
      const deadline = Date.now() + 180_000;
      while (Date.now() < deadline) {
        try {
          const snapshot = await state();
          if (predicate(snapshot)) return;
          if (Date.now() >= snapshot.next_attempt) await invoke("flush");
        } catch {
          /* Atomic replacement or a bounded network lock can be transient. */
        }
        await new Promise((resolveDelay) => setTimeout(resolveDelay, 500));
      }
      throw new Error("Published client acknowledgement deadline exceeded");
    };

    stage = "background-upload";
    await wait(
      (snapshot) =>
        (snapshot.identity?.last_accepted_at ?? 0) > 0 &&
        snapshot.batches.length === 0 &&
        Object.keys(snapshot.open).length === 0,
    );

    // Exact owned identifiers only. No real traffic or aggregate statistics are read.
    const sql = (query: string) => psql(options.database, `SET ROLE "${options.owner}"; ${query}`);
    const owned = `FROM app_tracking.event_counts_v1 c JOIN app_tracking.event_batches_v1 b USING(tool_id,batch_id) WHERE b.tool_id='ferriki' AND b.installation_id=${quote(identity.id)}`;

    stage = "stored-counts";
    const counts = JSON.parse(
      await sql(
        `SELECT coalesce(jsonb_object_agg(metric,total),'{}'::jsonb) FROM (SELECT c.metric,sum(c.count) AS total ${owned} GROUP BY c.metric) t`,
      ),
    );
    assert.deepEqual(counts, { "language.use": 1, "resource.download": 1 });

    stage = "client-deletion";
    await invoke("delete");
    await wait((snapshot) => snapshot.identity === null && snapshot.deleting === false);
    assert.equal(await sql(`SELECT count(*) ${owned}`), "0");
    assert.equal(
      await sql(
        `SELECT count(*) FROM app_tracking.event_batches_v1 WHERE tool_id='ferriki' AND installation_id=${quote(identity.id)}`,
      ),
      "0",
    );

    console.log(
      JSON.stringify({
        client_version: options.version,
        published_registry_dependency: true,
        noninteractive_permission: true,
        declined_collection: false,
        verified_download: true,
        background_upload: true,
        exact_owned_counts: true,
        authenticated_client_deletion: true,
        remaining_usage_rows: 0,
      }),
    );
  } catch {
    console.error(
      `Published event-client proof failed at ${stage}; no credentials, identifiers, reports, or provider details were logged.`,
    );
    process.exitCode = 1;
  } finally {
    try {
      await cleanupEventProbe();
      cleaned = true;
    } finally {
      if (cleaned) await rm(directory, { recursive: true, force: true });
    }
  }
}

async function main(): Promise<void> {
  const mode = process.argv[2];
  const version = process.env.APP_TRACKING_CLIENT_VERSION ?? "";
  const directory = process.env.PUBLISHED_CONSUMER_DIR ?? "";
  if (!directory) throw new Error("PUBLISHED_CONSUMER_DIR is required");

  if (mode === "--build") {
    await buildPublishedConsumer({ version, directory });
    console.log(JSON.stringify({ built_client_version: version }));
    return;
  }
  if (mode === "--verify") {
    await verifyPublishedConsumer({
      version,
      directory,
      database: process.env.MIGRATION_DATABASE_URL ?? "",
      owner: process.env.MIGRATION_OWNER_ROLE ?? "",
    });
    return;
  }
  throw new Error("Usage: node scripts/ci/published-event-proof.ts <--build|--verify>");
}

if (import.meta.main) await main();
