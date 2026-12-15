import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { createHash } from "node:crypto";
import { psql, quote, type PsqlOptions } from "./psql.ts";

export type MigrateQuery = (url: string, sql: string, options?: PsqlOptions) => Promise<string>;

export interface MigrateOptions {
  dir?: string;
  owner?: string;
  query?: MigrateQuery;
  statementTimeoutMs?: number;
  timeoutMs?: number;
}

export const MIGRATION_STATEMENT_TIMEOUT_MS = 60_000;
export const MIGRATION_PROCESS_TIMEOUT_MS = 120_000;

export async function migrate(url: string, options?: MigrateOptions): Promise<number> {
  const dir = options?.dir ?? "db/migrations";
  const query = options?.query ?? psql;
  const statementTimeoutMs = options?.statementTimeoutMs ?? MIGRATION_STATEMENT_TIMEOUT_MS;
  const timeoutMs = options?.timeoutMs ?? MIGRATION_PROCESS_TIMEOUT_MS;
  const files = (await readdir(dir)).filter((f) => /^\d{4}-[a-z-]+\.sql$/.test(f)).sort();
  const owner = options?.owner ?? process.env.MIGRATION_OWNER_ROLE ?? "postgres";
  if (!/^[a-z][a-z0-9_]{0,62}$/.test(owner)) throw new Error("Invalid migration owner role");

  const entries = await Promise.all(
    files.map(async (file) => {
      const source = await readFile(join(dir, file), "utf8");
      const hash = createHash("sha256").update(source).digest("hex");
      return { file, source, hash };
    }),
  );

  // Bootstrap and read the migration journal in one short transaction, then
  // apply and commit each pending migration in its own transaction so DDL locks
  // are released per file and committed progress survives a later failure.
  const inspectOutput = await query(
    url,
    [
      `BEGIN; SET LOCAL ROLE "${owner}"; SELECT pg_advisory_xact_lock(741391605);`,
      "CREATE TABLE IF NOT EXISTS public.app_tracking_migrations (version text PRIMARY KEY, sha256 text NOT NULL);",
      "REVOKE ALL ON public.app_tracking_migrations FROM PUBLIC;",
      "SELECT version || ':' || sha256 FROM public.app_tracking_migrations ORDER BY version;",
      "COMMIT;",
    ].join("\n"),
    { statementTimeoutMs, timeoutMs },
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
    // Re-check under the advisory lock inside each file's transaction so concurrent
    // deploy runners remain idempotent and checksum-verified.
    const sql = [
      `BEGIN; SET LOCAL ROLE "${owner}"; SELECT pg_advisory_xact_lock(741391605);`,
      `SELECT EXISTS(SELECT FROM public.app_tracking_migrations WHERE version=${quote(entry.file)}) AS applied \\gset`,
      `\\if :applied`,
      `DO $check$ BEGIN IF NOT EXISTS (SELECT FROM public.app_tracking_migrations WHERE version=${quote(entry.file)} AND sha256=${quote(entry.hash)}) THEN RAISE EXCEPTION 'migration_checksum_mismatch'; END IF; END $check$;`,
      `\\else`,
      entry.source,
      `INSERT INTO public.app_tracking_migrations VALUES (${quote(entry.file)}, ${quote(entry.hash)});`,
      `\\endif`,
      "COMMIT;",
    ].join("\n");
    await query(url, sql, { statementTimeoutMs, timeoutMs });
  }

  return entries.length;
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
