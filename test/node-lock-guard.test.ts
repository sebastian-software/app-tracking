import assert from "node:assert/strict";
import fs from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { lock } from "../packages/node-client/src/state.ts";

const identity = async (path: string) => {
  const meta = await fs.lstat(path, { bigint: true });
  return `${meta.dev}:${meta.ino}:${meta.mtimeNs}`;
};

async function expiredLockWithAbandonedGuard() {
  const root = await fs.mkdtemp(join(tmpdir(), "app-tracking-lock-guard-"));
  const path = join(root, "state.json");
  const past = new Date(Date.now() - 60 * 60 * 1000);
  for (const dir of [`${path}.lock`, `${path}.lock.reclaim`]) {
    await fs.mkdir(dir);
    await fs.utimes(dir, past, past);
  }
  return { root, path, guard: `${path}.lock.reclaim` };
}

test("an abandoned reclaim guard is cleaned up, then the expired lock is reclaimed", async () => {
  const { root, path, guard } = await expiredLockWithAbandonedGuard();
  try {
    await assert.rejects(lock(path), { code: "Busy" });
    await assert.rejects(fs.lstat(guard), { code: "ENOENT" });
    const release = await lock(path);
    await release();
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

test("abandoned-guard cleanup never removes a replacement guard", async () => {
  const { root, path, guard } = await expiredLockWithAbandonedGuard();
  const rename = fs.rename;
  let replacement: string | undefined;
  // Another contender removes the abandoned guard and a new reclaimer creates
  // a fresh one after this contender judged the old one abandoned.
  fs.rename = async (from, to) => {
    if (!replacement && String(from) === guard) {
      await fs.rmdir(guard);
      await fs.mkdir(guard);
      replacement = await identity(guard);
    }
    return rename(from, to);
  };
  syncBuiltinESMExports();
  try {
    await assert.rejects(lock(path), { code: "Busy" });
    assert.ok(replacement);
    assert.equal(await identity(guard), replacement);
  } finally {
    fs.rename = rename;
    syncBuiltinESMExports();
    await fs.rm(root, { recursive: true, force: true });
  }
});
