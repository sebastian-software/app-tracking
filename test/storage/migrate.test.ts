import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createHash } from "node:crypto";
import {
  migrate,
  MIGRATION_PROCESS_TIMEOUT_MS,
  MIGRATION_STATEMENT_TIMEOUT_MS,
  type MigrateQuery,
} from "../../scripts/storage/migrate.ts";
import type { PsqlOptions } from "../../scripts/storage/psql.ts";

const url = "postgresql://synthetic@localhost/synthetic";

async function withMigrationsDir(
  files: Record<string, string>,
  run: (dir: string) => Promise<void>,
) {
  const dir = await mkdtemp(join(tmpdir(), "app-tracking-migrate-"));
  try {
    for (const [name, content] of Object.entries(files)) {
      await writeFile(join(dir, name), content, "utf8");
    }
    await run(dir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

const sha256 = (text: string) => createHash("sha256").update(text).digest("hex");

test("migrate commits each pending migration in its own transaction with sized timeouts", async () => {
  const files = {
    "0001-first.sql": "CREATE TABLE app_tracking.t1(id int);\n",
    "0002-second.sql": "CREATE TABLE app_tracking.t2(id int);\n",
    "README.md": "ignored",
  };
  await withMigrationsDir(files, async (dir) => {
    const calls: { sql: string; options?: PsqlOptions }[] = [];
    const query: MigrateQuery = async (_url, sql, options) => {
      calls.push({ sql, options });
      if (calls.length === 1) return "";
      return "";
    };
    const count = await migrate(url, { dir, owner: "app_tracking_owner", query });
    assert.equal(count, 2);
    // 1 inspection transaction + 1 dedicated transaction per pending migration file.
    assert.equal(calls.length, 3);
    assert.match(calls[0]!.sql, /CREATE TABLE IF NOT EXISTS public\.app_tracking_migrations/);
    assert.equal(calls[0]!.options?.statementTimeoutMs, MIGRATION_STATEMENT_TIMEOUT_MS);
    assert.equal(calls[0]!.options?.timeoutMs, MIGRATION_PROCESS_TIMEOUT_MS);

    assert.match(calls[1]!.sql, /^BEGIN; SET LOCAL ROLE "app_tracking_owner";/);
    assert.match(calls[1]!.sql, /CREATE TABLE app_tracking\.t1/);
    assert.doesNotMatch(calls[1]!.sql, /CREATE TABLE app_tracking\.t2/);
    assert.match(
      calls[1]!.sql,
      /INSERT INTO public\.app_tracking_migrations VALUES \('0001-first\.sql'/,
    );
    assert.match(calls[1]!.sql, /COMMIT;$/);

    assert.match(calls[2]!.sql, /^BEGIN; SET LOCAL ROLE "app_tracking_owner";/);
    assert.match(calls[2]!.sql, /CREATE TABLE app_tracking\.t2/);
    assert.doesNotMatch(calls[2]!.sql, /CREATE TABLE app_tracking\.t1/);
    assert.match(
      calls[2]!.sql,
      /INSERT INTO public\.app_tracking_migrations VALUES \('0002-second\.sql'/,
    );
    assert.match(calls[2]!.sql, /COMMIT;$/);
  });
});

test("migrate skips already-applied files and only runs pending migrations", async () => {
  const first = "CREATE TABLE app_tracking.t1(id int);\n";
  const second = "CREATE TABLE app_tracking.t2(id int);\n";
  await withMigrationsDir({ "0001-first.sql": first, "0002-second.sql": second }, async (dir) => {
    const calls: string[] = [];
    const query: MigrateQuery = async (_url, sql) => {
      calls.push(sql);
      if (calls.length === 1) return `0001-first.sql:${sha256(first)}`;
      return "";
    };
    const count = await migrate(url, { dir, owner: "app_tracking_owner", query });
    assert.equal(count, 2);
    assert.equal(calls.length, 2);
    assert.match(calls[1]!, /0002-second\.sql/);
    assert.doesNotMatch(calls[1]!, /0001-first\.sql/);
  });
});

test("migrate rejects tampered applied migrations before executing pending files", async () => {
  const first = "CREATE TABLE app_tracking.t1(id int);\n";
  const second = "CREATE TABLE app_tracking.t2(id int);\n";
  await withMigrationsDir({ "0001-first.sql": first, "0002-second.sql": second }, async (dir) => {
    const calls: string[] = [];
    const query: MigrateQuery = async (_url, sql) => {
      calls.push(sql);
      return `0001-first.sql:${"0".repeat(64)}`;
    };
    await assert.rejects(
      migrate(url, { dir, owner: "app_tracking_owner", query }),
      /migration_checksum_mismatch/,
    );
    assert.equal(calls.length, 1);
  });
});

test("migrate leaves earlier committed migrations intact when a later migration fails", async () => {
  const files = {
    "0001-first.sql": "SELECT 1;\n",
    "0002-second.sql": "SELECT 2;\n",
  };
  await withMigrationsDir(files, async (dir) => {
    const committed: string[] = [];
    const query: MigrateQuery = async (_url, sql) => {
      if (sql.includes("SELECT version || ':' || sha256")) return "";
      if (sql.includes("0001-first.sql")) {
        committed.push("0001-first.sql");
        return "";
      }
      throw new Error("Database operation failed (42601)");
    };
    await assert.rejects(
      migrate(url, { dir, owner: "app_tracking_owner", query }),
      /Database operation failed/,
    );
    assert.deepEqual(committed, ["0001-first.sql"]);
  });
});
