import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { createHash } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import { psql, quote, type PsqlOptions } from "./psql.ts";

export type MigrateQuery = (url: string, sql: string, options?: PsqlOptions) => Promise<string>;

export interface MigrateOptions {
  dir?: string;
  owner?: string;
  query?: MigrateQuery;
  statementTimeoutMs?: number;
  timeoutMs?: number;
  lockTimeoutMs?: number;
  lockRetryDelaysMs?: readonly number[];
  sleep?: (ms: number) => Promise<unknown>;
}

export const MIGRATION_STATEMENT_TIMEOUT_MS = 60_000;
export const MIGRATION_PROCESS_TIMEOUT_MS = 120_000;
// A migration waits at most this long for any single lock. Queuing behind a
// long transaction would otherwise block every later reader and writer of the
// same table for the whole wait.
export const MIGRATION_LOCK_TIMEOUT_MS = 2_000;
// Lock and deadlock failures roll back the whole file, so it is retried as a unit.
export const MIGRATION_LOCK_RETRY_DELAYS_MS: readonly number[] = [1_000, 2_000, 4_000, 8_000];
// Opt-in marker for statements PostgreSQL refuses inside a transaction block,
// such as CREATE INDEX CONCURRENTLY. It must appear in the leading comment block.
export const NO_TRANSACTION_DIRECTIVE = "-- app-tracking:no-transaction";

const RETRYABLE_SQLSTATE = /\((55P03|40P01)\)$/; // lock_not_available, deadlock_detected

export function isRetryableMigrationError(error: unknown): boolean {
  return error instanceof Error && RETRYABLE_SQLSTATE.test(error.message);
}

export function runsOutsideTransaction(source: string): boolean {
  for (const line of source.split("\n")) {
    const trimmed = line.trim();
    if (trimmed === NO_TRANSACTION_DIRECTIVE) return true;
    if (trimmed !== "" && !trimmed.startsWith("--")) return false;
  }
  return false;
}

export async function migrate(url: string, options?: MigrateOptions): Promise<number> {
  const dir = options?.dir ?? "db/migrations";
  const query = options?.query ?? psql;
  const statementTimeoutMs = options?.statementTimeoutMs ?? MIGRATION_STATEMENT_TIMEOUT_MS;
  const timeoutMs = options?.timeoutMs ?? MIGRATION_PROCESS_TIMEOUT_MS;
  const lockTimeoutMs = options?.lockTimeoutMs ?? MIGRATION_LOCK_TIMEOUT_MS;
  const retryDelays = options?.lockRetryDelaysMs ?? MIGRATION_LOCK_RETRY_DELAYS_MS;
  const sleep = options?.sleep ?? delay;
  if (!Number.isInteger(lockTimeoutMs) || lockTimeoutMs < 1)
    throw new Error("Invalid migration lock timeout");
  const files = (await readdir(dir)).filter((f) => /^\d{4}-[a-z-]+\.sql$/.test(f)).sort();
  const owner = options?.owner ?? process.env.MIGRATION_OWNER_ROLE ?? "postgres";
  if (!/^[a-z][a-z0-9_]{0,62}$/.test(owner)) throw new Error("Invalid migration owner role");

  const entries = await Promise.all(
    files.map(async (file) => {
      const source = await readFile(join(dir, file), "utf8");
      const hash = createHash("sha256").update(source).digest("hex");
      return { file, source, hash, transactional: !runsOutsideTransaction(source) };
    }),
  );

  // The advisory lock serializes concurrent deploy runners and is taken before
  // lock_timeout applies, so a second runner waits for the first instead of failing.
  const lockTimeout = `SET LOCAL lock_timeout='${lockTimeoutMs}ms';`;

  // Bootstrap and read the migration journal in one short transaction, then
  // apply and commit each pending migration in its own transaction so DDL locks
  // are released per file and committed progress survives a later failure.
  const inspectOutput = await withLockRetry(retryDelays, sleep, () =>
    query(
      url,
      [
        `BEGIN; SET LOCAL ROLE "${owner}"; SELECT pg_advisory_xact_lock(741391605);`,
        lockTimeout,
        "CREATE TABLE IF NOT EXISTS public.app_tracking_migrations (version text PRIMARY KEY, sha256 text NOT NULL);",
        "REVOKE ALL ON public.app_tracking_migrations FROM PUBLIC;",
        "SELECT version || ':' || sha256 FROM public.app_tracking_migrations ORDER BY version;",
        "COMMIT;",
      ].join("\n"),
      { statementTimeoutMs, timeoutMs },
    ),
  );

  const applied = new Map<string, string>();
  for (const line of inspectOutput.split("\n")) {
    if (!line) continue;
    const separator = line.indexOf(":");
    if (separator <= 0) throw new Error("Invalid migration journal entry");
    applied.set(line.slice(0, separator), line.slice(separator + 1));
  }

  const pending: typeof entries = [];
  for (const entry of entries) {
    const recorded = applied.get(entry.file);
    if (recorded !== undefined) {
      if (recorded !== entry.hash) throw new Error("migration_checksum_mismatch");
    } else {
      pending.push(entry);
    }
  }

  for (const entry of pending) {
    const journalCheck = [
      `SELECT EXISTS(SELECT FROM public.app_tracking_migrations WHERE version=${quote(entry.file)}) AS applied \\gset`,
      `\\if :applied`,
      `DO $check$ BEGIN IF NOT EXISTS (SELECT FROM public.app_tracking_migrations WHERE version=${quote(entry.file)} AND sha256=${quote(entry.hash)}) THEN RAISE EXCEPTION 'migration_checksum_mismatch'; END IF; END $check$;`,
      `\\else`,
    ];
    const record = `INSERT INTO public.app_tracking_migrations VALUES (${quote(entry.file)}, ${quote(entry.hash)});`;
    // Re-check under the advisory lock so concurrent deploy runners remain
    // idempotent and checksum-verified.
    const sql = entry.transactional
      ? [
          `BEGIN; SET LOCAL ROLE "${owner}"; SELECT pg_advisory_xact_lock(741391605);`,
          lockTimeout,
          ...journalCheck,
          entry.source,
          record,
          `\\endif`,
          "COMMIT;",
        ].join("\n")
      : // Autocommit statements cannot be rolled back as a unit. The file must be
        // safe to re-run after a partial failure, and an invalid index left by a
        // failed concurrent build blocks the journal entry.
        [
          `SET ROLE "${owner}"; SELECT pg_advisory_lock(741391605);`,
          `SET lock_timeout='${lockTimeoutMs}ms';`,
          ...journalCheck,
          entry.source,
          `DO $check$ BEGIN IF EXISTS (SELECT FROM pg_index i JOIN pg_class c ON c.oid=i.indexrelid JOIN pg_namespace n ON n.oid=c.relnamespace WHERE n.nspname='app_tracking' AND NOT i.indisvalid) THEN RAISE EXCEPTION 'migration_invalid_index'; END IF; END $check$;`,
          record,
          `\\endif`,
          "SELECT pg_advisory_unlock(741391605);",
        ].join("\n");
    await withLockRetry(retryDelays, sleep, () =>
      query(url, sql, { statementTimeoutMs, timeoutMs }),
    );
  }

  return entries.length;
}

async function withLockRetry<T>(
  delays: readonly number[],
  sleep: (ms: number) => Promise<unknown>,
  attempt: () => Promise<T>,
): Promise<T> {
  for (let retry = 0; ; retry++) {
    try {
      return await attempt();
    } catch (error) {
      const wait = delays[retry];
      if (wait === undefined || !isRetryableMigrationError(error)) throw error;
      await sleep(wait);
    }
  }
}

if (import.meta.main) {
  try {
    const url = process.env.MIGRATION_DATABASE_URL;
    if (!url) throw new Error("MIGRATION_DATABASE_URL is required");
    console.log(JSON.stringify({ migrations: await migrate(url) }));
  } catch {
    console.error(
      "Migration failed; inspect the database privately. No provider details were logged.",
    );
    process.exitCode = 1;
  }
}
