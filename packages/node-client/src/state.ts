import { constants } from "node:fs";
import { lstat, mkdir, open, rename, rm, rmdir, utimes } from "node:fs/promises";
import { dirname, join } from "node:path";
import { randomBytes } from "node:crypto";
import { setTimeout as sleep } from "node:timers/promises";
import { canonical, record } from "../../../src/telemetry/contract.ts";
import { eventBatch, type EventBatch } from "../../../src/telemetry/events.ts";
import { hash } from "./context.ts";
import { fail, TrackingError } from "./types.ts";

export const random = () => randomBytes(32).toString("hex");
export const DAY = 86_400_000;
export const MAX_STATE = 4 * 1024 * 1024;
export const hex = /^[a-f0-9]{64}$/;
export function now(): number {
  const value = Date.now();
  if (!Number.isSafeInteger(value) || value < 0 || value >= 253_402_300_800_000) fail("Clock");
  return value;
}
export interface Identity {
  id: string;
  token: string;
  consentedAt: number;
  lastAcceptedAt: number;
}
export interface Pending {
  id: string;
  body: string;
  sha256: string;
  day: number;
}
export interface Job {
  nonce: string;
  generation: number;
  created: number;
  batch: string;
}
export interface AdditionalChoice {
  revision: string;
  enabled: boolean;
  changedAt: number;
  confirmed: boolean;
}
export interface State {
  onlineServicesV1?: import("./types.ts").OnlineServices;
  profile?: import("./profile.ts").ProfileChoice;
  history?: AdditionalChoice;
  publicUsage?: AdditionalChoice;
  schemaVersion: 1 | 2;
  scope: string;
  optIn: boolean | null;
  optInScope: string | null;
  lastPermissionPromptAt?: number;
  identity: Identity | null;
  disabled: boolean;
  deleting: boolean;
  generation: number;
  queueEpoch: number;
  open: Record<string, Record<string, unknown>>;
  batches: Pending[];
  job: Job | null;
  failures: number;
  nextAttempt: number;
  dropped: number;
}
export function empty(scope: string): State {
  return {
    schemaVersion: 1,
    scope,
    optIn: null,
    optInScope: null,
    identity: null,
    disabled: false,
    deleting: false,
    generation: 0,
    queueEpoch: 0,
    open: {},
    batches: [],
    job: null,
    failures: 0,
    nextAttempt: 0,
    dropped: 0,
  };
}
function privateMode(mode: number) {
  if (process.platform !== "win32" && (mode & 0o077) !== 0) fail("State");
}
export async function directory(path: string, create: boolean): Promise<boolean> {
  try {
    if (create) await mkdir(path, { recursive: true, mode: 0o700 });
    const meta = await lstat(path);
    if (meta.isSymbolicLink() || !meta.isDirectory()) fail("State");
    privateMode(meta.mode);
    return true;
  } catch (error) {
    if (!create && (error as NodeJS.ErrnoException).code === "ENOENT") return false;
    if (error instanceof TrackingError) throw error;
    fail("State");
  }
}

const LOCK_STALE_MS = 30_000;
const LOCK_RENEW_MS = 5_000;
const TRANSIENT_FS_CODES = new Set(["EPERM", "EBUSY", "EACCES"]);
const FS_RETRY_DELAYS_MS = [5, 10, 20, 40, 80];

export async function renameWithRetry(
  from: string,
  to: string,
  renameOp: (a: string, b: string) => Promise<void> = rename,
): Promise<void> {
  for (let attempt = 0; ; attempt++) {
    try {
      await renameOp(from, to);
      return;
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (attempt < FS_RETRY_DELAYS_MS.length && code && TRANSIENT_FS_CODES.has(code)) {
        await sleep(FS_RETRY_DELAYS_MS[attempt]);
        continue;
      }
      throw error;
    }
  }
}

async function rmdirWithRetry(path: string): Promise<void> {
  for (let attempt = 0; ; attempt++) {
    try {
      await rmdir(path);
      return;
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (attempt < FS_RETRY_DELAYS_MS.length && code && TRANSIENT_FS_CODES.has(code)) {
        await sleep(FS_RETRY_DELAYS_MS[attempt]);
        continue;
      }
      throw error;
    }
  }
}

export type Lease = (() => Promise<void>) & { check(): void };

// How long a future-dated lock must stay unchanged before it counts as abandoned.
const FUTURE_LOCK_EVIDENCE_MS = 2 * LOCK_RENEW_MS;

type LockIdentity = string | undefined;
async function lockIdentity(path: string): Promise<LockIdentity> {
  try {
    const meta = await lstat(path, { bigint: true });
    return `${meta.dev}:${meta.ino}:${meta.mtimeNs}`;
  } catch {
    return undefined;
  }
}

/** One reclaimer at a time: a lock directory changes identity only when a
 * reclaimer renames it or its holder releases it, so the identity checked
 * under this guard still describes the directory that gets renamed. The guard
 * is held only across a few local calls; one older than the stale window was
 * left by a crashed reclaimer. */
async function withReclaimGuard<T>(lockDir: string, action: () => Promise<T>): Promise<T> {
  const guard = `${lockDir}.reclaim`;
  try {
    await mkdir(guard, { mode: 0o700 });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") fail("Busy");
    const meta = await lstat(guard, { bigint: true }).catch(() => undefined);
    if (meta && Math.abs(Date.now() - Number(meta.mtimeMs)) >= LOCK_STALE_MS) {
      // Remove only the abandoned guard: another contender may already have
      // removed it and a new reclaimer created a fresh one at the same path.
      const identity: LockIdentity = `${meta.dev}:${meta.ino}:${meta.mtimeNs}`;
      const abandoned = `${guard}.${random()}.abandoned`;
      if (
        await rename(guard, abandoned).then(
          () => true,
          () => false,
        )
      ) {
        if ((await lockIdentity(abandoned)) === identity)
          await rmdirWithRetry(abandoned).catch(() => {});
        else await rename(abandoned, guard).catch(() => {});
      }
    }
    fail("Busy");
  }
  try {
    return await action();
  } finally {
    await rmdirWithRetry(guard).catch(() => {});
  }
}

async function futureLockOutcome(
  lockDir: string,
  identity: LockIdentity,
  signal?: AbortSignal,
): Promise<"renewed" | "released" | "abandoned"> {
  const deadline = performance.now() + FUTURE_LOCK_EVIDENCE_MS;
  while (performance.now() < deadline) {
    if (signal?.aborted) return "renewed";
    await sleep(100);
    const current = await lockIdentity(lockDir);
    if (current === undefined) return "released";
    if (current !== identity) return "renewed";
  }
  return "abandoned";
}
export async function lock(path: string, signal?: AbortSignal): Promise<Lease> {
  const lockDir = `${path}.lock`;
  let acquired = false;
  for (let attempt = 0; attempt < 2 && !acquired; attempt++) {
    try {
      await mkdir(lockDir, { mode: 0o700 });
      acquired = true;
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      // On Windows NTFS, mkdir on a lock directory concurrently being removed
      // (STATUS_DELETE_PENDING) or scanned can return EPERM/EACCES/EBUSY
      // instead of EEXIST. Treat those transient races as retryable Busy.
      if (process.platform === "win32" && code && TRANSIENT_FS_CODES.has(code)) fail("Busy");
      if (code !== "EEXIST") fail("State");
      // Age and identity come from one stat of one directory.
      let meta;
      try {
        meta = await lstat(lockDir, { bigint: true });
      } catch (statError) {
        const statCode = (statError as NodeJS.ErrnoException).code;
        if (statCode === "ENOENT" && attempt === 0) continue;
        fail("Busy");
      }
      const identity: LockIdentity = `${meta.dev}:${meta.ino}:${meta.mtimeNs}`;
      const age = Date.now() - Number(meta.mtimeMs);
      if (age < LOCK_STALE_MS) {
        if (age > -LOCK_STALE_MS) fail("Busy");
        // An mtime far in the future predates a backward clock correction. A
        // live holder renews it with the corrected clock within LOCK_RENEW_MS,
        // so reclaim it only once it has stopped changing, instead of
        // blocking until the clock catches up.
        const outcome = await futureLockOutcome(lockDir, identity, signal);
        if (outcome === "released" && attempt === 0) continue;
        if (outcome !== "abandoned") fail("Busy");
      }
      const staleDir = `${lockDir}.${random()}.stale`;
      await withReclaimGuard(lockDir, async () => {
        // Claim only the directory judged stale: another contender may already
        // have reclaimed it and created a fresh lock at the same path.
        if ((await lockIdentity(lockDir)) !== identity) fail("Busy");
        // Atomically claim the expired directory before removing it so two
        // contenders cannot delete each other's newly created lock.
        try {
          await rename(lockDir, staleDir);
        } catch {
          fail("Busy");
        }
        if ((await lockIdentity(staleDir)) !== identity) {
          // Defensive: never keep a directory other than the stale one.
          await rename(staleDir, lockDir).catch(() => {});
          fail("Busy");
        }
      });
      await rmdirWithRetry(staleDir).catch(() => {});
    }
  }
  if (!acquired) fail("Busy");

  let compromised = false;
  let released = false;
  let expectedMtime = 0;
  try {
    expectedMtime = (await lstat(lockDir)).mtimeMs;
  } catch {
    await rmdirWithRetry(lockDir).catch(() => {});
    fail("State");
  }

  let renewing = false;
  const timer = setInterval(() => {
    if (released || compromised || renewing) return;
    renewing = true;
    void (async () => {
      try {
        const current = await lstat(lockDir);
        if (Math.abs(current.mtimeMs - expectedMtime) > 1000) {
          compromised = true;
          clearInterval(timer);
          return;
        }
        const nowDate = new Date();
        await utimes(lockDir, nowDate, nowDate);
        expectedMtime = (await lstat(lockDir)).mtimeMs;
      } catch {
        compromised = true;
        clearInterval(timer);
      } finally {
        renewing = false;
      }
    })();
  }, LOCK_RENEW_MS);
  timer.unref();

  return Object.assign(
    async () => {
      if (released) return;
      released = true;
      clearInterval(timer);
      if (compromised) fail("State");
      try {
        await rmdirWithRetry(lockDir);
      } catch {
        fail("State");
      }
    },
    {
      check: () => {
        if (compromised) fail("State");
      },
    },
  );
}

async function readPrivateText(path: string, limit: number): Promise<string> {
  let file;
  try {
    const meta = await lstat(path);
    if (!meta.isFile() || meta.isSymbolicLink() || meta.size > limit) fail("State");
    privateMode(meta.mode);
    file = await open(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
    const actual = await file.stat();
    if (meta.ino !== actual.ino || meta.dev !== actual.dev || actual.size > limit) fail("State");
    return await file.readFile("utf8");
  } finally {
    await file?.close();
  }
}

async function readPrivateJson(path: string, limit: number): Promise<unknown> {
  return JSON.parse(await readPrivateText(path, limit));
}

interface QueueFile {
  schemaVersion: 1;
  scope: string;
  generation: number;
  queueEpoch: number;
  optInScope: string | null;
  open: Record<string, Record<string, unknown>>;
  dropped: number;
}

interface PersistedMeta {
  durableBody?: string;
  queueBody?: string;
  durableDropped: number;
  stateHadEmbeddedOpen: boolean;
  queueFilePresent: boolean;
}

// Per-loaded-state durability metadata for the split `state.json` / `queue.json` store.
const persisted = new WeakMap<State, PersistedMeta>();

function durableSnapshot(state: State, durableDropped: number): string {
  const savedOpen = state.open;
  const savedDropped = state.dropped;
  state.open = {};
  state.dropped = durableDropped;
  try {
    return JSON.stringify(state);
  } finally {
    state.open = savedOpen;
    state.dropped = savedDropped;
  }
}

export const queuePath = (dir: string) => join(dir, "queue.json");

export async function load(
  path: string,
  scope: string,
  tool: string,
  metricScope: string,
): Promise<State> {
  try {
    let state: State;
    let durableBody: string | undefined;
    let stateHadEmbeddedOpen = false;
    try {
      const text = await readPrivateText(path, MAX_STATE);
      const value: unknown = JSON.parse(text);
      if (record(value) && value.onlineServicesV1 !== undefined) {
        const s = value.onlineServicesV1;
        if (
          !record(s) ||
          Object.keys(s).length !== 4 ||
          ![s.updates, s.downloads, s.statistics, s.repositoryDevice].every(
            (v) => typeof v === "boolean",
          ) ||
          (s.statistics && !s.updates) ||
          (s.repositoryDevice && !s.statistics)
        )
          fail("State");
      }
      if (
        !record(value) ||
        (value.schemaVersion !== 1 && value.schemaVersion !== 2) ||
        value.scope !== scope ||
        ![null, true, false].includes(value.optIn as null | boolean) ||
        typeof value.disabled !== "boolean" ||
        typeof value.deleting !== "boolean" ||
        !(value.optInScope === null || typeof value.optInScope === "string") ||
        !record(value.open) ||
        !Array.isArray(value.batches) ||
        Object.keys(value.open).length > 4096 ||
        value.batches.length > 64
      )
        fail("State");
      if (
        ["generation", "failures", "nextAttempt", "dropped"].some(
          (key) => !Number.isSafeInteger(value[key]) || Number(value[key]) < 0,
        )
      )
        fail("State");
      if (
        value.queueEpoch !== undefined &&
        (!Number.isSafeInteger(value.queueEpoch) || Number(value.queueEpoch) < 0)
      )
        fail("State");
      if (value.profile !== undefined) {
        const p = value.profile;
        if (
          !record(p) ||
          Object.keys(p).sort().join() !== "changedAt,confirmed,enabled,profileId,revision" ||
          typeof p.revision !== "string" ||
          !p.revision ||
          p.revision.length > 64 ||
          typeof p.enabled !== "boolean" ||
          typeof p.confirmed !== "boolean" ||
          !Number.isSafeInteger(p.changedAt) ||
          Number(p.changedAt) < 0 ||
          Number(p.changedAt) >= 253402300800000 ||
          (p.enabled
            ? typeof p.profileId !== "string" ||
              !hex.test(p.profileId) ||
              value.identity === null ||
              value.optIn !== true ||
              value.disabled ||
              value.deleting
            : p.profileId !== null)
        )
          fail("State");
      }
      for (const key of ["history", "publicUsage"]) {
        const choice = value[key];
        if (
          choice !== undefined &&
          (!record(choice) ||
            Object.keys(choice).sort().join() !== "changedAt,confirmed,enabled,revision" ||
            typeof choice.revision !== "string" ||
            typeof choice.enabled !== "boolean" ||
            typeof choice.confirmed !== "boolean" ||
            !Number.isSafeInteger(choice.changedAt) ||
            Number(choice.changedAt) < 0 ||
            Number(choice.changedAt) > 253_402_300_799_999 ||
            (key === "publicUsage" && Buffer.byteLength(choice.revision) > 64) ||
            (choice.enabled &&
              (value.identity === null ||
                value.optIn !== true ||
                value.disabled === true ||
                value.deleting === true ||
                (key === "publicUsage" &&
                  (!record(value.history) || value.history.enabled !== true)))))
        )
          fail("State");
      }
      if (
        value.lastPermissionPromptAt !== undefined &&
        (!Number.isSafeInteger(value.lastPermissionPromptAt) ||
          Number(value.lastPermissionPromptAt) < 0 ||
          Number(value.lastPermissionPromptAt) >= 253_402_300_800_000)
      )
        fail("State");
      if (value.identity !== null) {
        if (
          !record(value.identity) ||
          !hex.test(String(value.identity.id)) ||
          !hex.test(String(value.identity.token)) ||
          ![value.identity.consentedAt, value.identity.lastAcceptedAt].every(
            (n) => Number.isSafeInteger(n) && Number(n) >= 0,
          )
        )
          fail("State");
      } else if (value.optIn === true || value.deleting) fail("State");
      if (
        value.job !== null &&
        (!record(value.job) ||
          !hex.test(String(value.job.nonce)) ||
          !Number.isSafeInteger(value.job.generation) ||
          !Number.isSafeInteger(value.job.created) ||
          typeof value.job.batch !== "string")
      )
        fail("State");
      const missingQueueEpoch = value.queueEpoch === undefined;
      state = value as unknown as State;
      state.queueEpoch = missingQueueEpoch ? 0 : Number(value.queueEpoch);
      stateHadEmbeddedOpen = Object.keys(state.open).length > 0;
      durableBody =
        stateHadEmbeddedOpen || missingQueueEpoch ? durableSnapshot(state, state.dropped) : text;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") {
        const fresh = empty(scope);
        persisted.set(fresh, {
          durableDropped: 0,
          stateHadEmbeddedOpen: false,
          queueFilePresent: false,
        });
        return fresh;
      }
      throw error;
    }

    const durableDropped = state.dropped;
    const qPath = queuePath(dirname(path));
    let queueFilePresent = false;
    let queueBody: string | undefined;
    try {
      const qMeta = await lstat(qPath);
      queueFilePresent = true;
      if (!qMeta.isFile() || qMeta.isSymbolicLink() || qMeta.size > MAX_STATE) fail("State");
      privateMode(qMeta.mode);
      const qText = await readPrivateText(qPath, MAX_STATE);
      try {
        const qVal: unknown = JSON.parse(qText);
        const qEpoch = record(qVal) && qVal.queueEpoch !== undefined ? qVal.queueEpoch : 0;
        if (
          record(qVal) &&
          qVal.schemaVersion === 1 &&
          qVal.scope === state.scope &&
          qVal.generation === state.generation &&
          Number.isSafeInteger(qEpoch) &&
          Number(qEpoch) >= 0 &&
          qEpoch === state.queueEpoch &&
          qVal.optInScope === state.optInScope &&
          record(qVal.open) &&
          Object.keys(qVal.open).length <= 4096 &&
          Number.isSafeInteger(qVal.dropped) &&
          Number(qVal.dropped) >= 0
        ) {
          state.open = qVal.open as Record<string, Record<string, unknown>>;
          state.dropped = durableDropped + Number(qVal.dropped);
          queueBody = qText;
        }
      } catch {
        // Truncated or corrupt unsynced queue after power loss is ignored.
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
        if (error instanceof TrackingError) throw error;
        fail("State");
      }
    }

    if (stateHadEmbeddedOpen && queueBody === undefined && Object.keys(state.open).length > 0) {
      queueBody = JSON.stringify({
        schemaVersion: 1,
        scope: state.scope,
        generation: state.generation,
        queueEpoch: state.queueEpoch,
        optInScope: state.optInScope,
        open: state.open,
        dropped: 0,
      } satisfies QueueFile);
    }

    persisted.set(state, {
      durableBody,
      queueBody,
      durableDropped,
      stateHadEmbeddedOpen,
      queueFilePresent,
    });

    // A new catalog must discard old optional payloads before validating them
    // against its changed vocabulary. The saved scope still requires a fresh
    // human grant; an old row cannot make permission/settings unusable.
    if (state.optInScope !== metricScope && !state.deleting) clear(state);
    const batch = (rows: Record<string, unknown>[]): EventBatch => ({
      schema_version: 1,
      tool_id: tool,
      batch_id: "0".repeat(64),
      collection: "opt_in",
      mode: "local",
      installation_id: state.identity?.id ?? "0".repeat(64),
      consented_at: state.identity?.consentedAt ?? 0,
      rows,
    });
    for (const [key, row] of Object.entries(state.open)) {
      let valid = false;
      try {
        eventBatch(batch([row]));
        const { count: _count, ...dimensions } = row;
        valid = key === hash(canonical(dimensions));
      } catch {
        valid = false;
      }
      if (!valid) {
        const count = record(row) && Number.isSafeInteger(row.count) ? Number(row.count) : 0;
        if (count >= 1 && count <= 1_000_000) state.dropped += count;
        delete state.open[key];
      }
    }
    for (const pending of state.batches) {
      if (
        !record(pending) ||
        !hex.test(pending.id) ||
        typeof pending.body !== "string" ||
        Buffer.byteLength(pending.body) > 60_000 ||
        hash(pending.body) !== pending.sha256 ||
        !Number.isSafeInteger(pending.day)
      )
        fail("State");
      const parsed = eventBatch(JSON.parse(pending.body));
      if (
        canonical(parsed) !== pending.body ||
        parsed.tool_id !== tool ||
        parsed.batch_id !== pending.id ||
        parsed.installation_id !== state.identity?.id ||
        parsed.consented_at !== state.identity?.consentedAt
      )
        fail("State");
    }
    return state;
  } catch (error) {
    if (error instanceof TrackingError) throw error;
    return fail("State");
  }
}

/**
 * Load state for privacy-protective controls (`setDisabled(true)`, `delete()`,
 * `setOptIn(false)`). Preserves all filesystem safety checks (no symlinks,
 * private mode, size bound) while salvaging only a valid matching-scope
 * identity and bumped generation if the JSON content is corrupt or from a
 * newer/incompatible schema.
 */
export async function loadForPrivacyControl(
  path: string,
  scope: string,
  tool: string,
  metricScope: string,
): Promise<State> {
  let text: string;
  try {
    text = await readPrivateText(path, MAX_STATE);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return empty(scope);
    return fail("State");
  }
  try {
    return await load(path, scope, tool, metricScope);
  } catch {
    const recovered = empty(scope);
    try {
      const value: unknown = JSON.parse(text);
      if (record(value)) {
        if (Number.isSafeInteger(value.generation) && Number(value.generation) >= 0) {
          recovered.generation = Number(value.generation) + 1;
        }
        if (value.scope === scope && record(value.identity)) {
          const id = value.identity;
          if (
            typeof id.id === "string" &&
            hex.test(id.id) &&
            typeof id.token === "string" &&
            hex.test(id.token) &&
            Number.isSafeInteger(id.consentedAt) &&
            Number(id.consentedAt) >= 0 &&
            Number(id.consentedAt) <= 253_402_300_799_999 &&
            Number.isSafeInteger(id.lastAcceptedAt) &&
            Number(id.lastAcceptedAt) >= 0 &&
            Number(id.lastAcceptedAt) <= 253_402_300_799_999
          ) {
            recovered.identity = {
              id: id.id,
              token: id.token,
              consentedAt: Number(id.consentedAt),
              lastAcceptedAt: Number(id.lastAcceptedAt),
            };
          }
        }
      }
    } catch {
      /* corrupt JSON: fall back to fresh state */
    }
    persisted.set(recovered, {
      durableDropped: 0,
      stateHadEmbeddedOpen: false,
      queueFilePresent: true,
    });
    return recovered;
  }
}

interface PermissionReminder {
  at: number;
  step: number;
}

export async function loadPermissionReminder(
  directory: string,
): Promise<PermissionReminder | undefined> {
  try {
    const value = await readPrivateJson(join(directory, "permission-reminder.json"), 256);
    if (
      !record(value) ||
      Object.keys(value).sort().join() !== "at,step" ||
      !Number.isSafeInteger(value.at) ||
      !Number.isSafeInteger(value.step) ||
      Number(value.at) < 0 ||
      Number(value.at) >= 253_402_300_800_000 ||
      Number(value.step) < 0
    )
      fail("State");
    return { at: Number(value.at), step: Number(value.step) };
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    return fail("State");
  }
}

export async function savePermissionReminder(
  directory: string,
  reminder: PermissionReminder,
): Promise<void> {
  await writePrivateJson(join(directory, "permission-reminder.json"), reminder);
}

export async function save(path: string, state: State): Promise<void> {
  if (state.profile || state.history || state.publicUsage) state.schemaVersion = 2;
  const meta: PersistedMeta = persisted.get(state) ?? {
    durableDropped: 0,
    stateHadEmbeddedOpen: false,
    queueFilePresent: false,
  };
  const openKeys = Object.keys(state.open);
  let durableDropped = Math.min(meta.durableDropped, state.dropped);
  const durableBody = durableSnapshot(state, durableDropped);

  const needDurableSave =
    meta.durableBody === undefined
      ? durableBody !== JSON.stringify(empty(state.scope)) ||
        openKeys.length > 0 ||
        state.dropped > 0
      : meta.durableBody !== durableBody || (meta.stateHadEmbeddedOpen && openKeys.length === 0);

  if (needDurableSave) {
    durableDropped = state.dropped;
    const folded = durableSnapshot(state, durableDropped);
    await writePrivateText(path, folded, true);
    meta.durableBody = folded;
    meta.durableDropped = durableDropped;
    meta.stateHadEmbeddedOpen = false;
  }

  const queueDropped = Math.max(0, state.dropped - meta.durableDropped);
  const qPath = queuePath(dirname(path));
  if (openKeys.length === 0 && queueDropped === 0) {
    if (meta.queueFilePresent) {
      try {
        const qMeta = await lstat(qPath);
        if (!qMeta.isFile() || qMeta.isSymbolicLink()) fail("State");
        privateMode(qMeta.mode);
        await rm(qPath);
        if (!needDurableSave && process.platform !== "win32") {
          const dir = await open(dirname(path), constants.O_RDONLY);
          try {
            await dir.sync();
          } finally {
            await dir.close();
          }
        }
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
          if (error instanceof TrackingError) throw error;
          fail("State");
        }
      }
      meta.queueFilePresent = false;
      meta.queueBody = undefined;
    }
  } else {
    const queueBody = JSON.stringify({
      schemaVersion: 1,
      scope: state.scope,
      generation: state.generation,
      queueEpoch: state.queueEpoch,
      optInScope: state.optInScope,
      open: state.open,
      dropped: queueDropped,
    } satisfies QueueFile);
    if (meta.queueBody !== queueBody) {
      await writePrivateText(qPath, queueBody, false);
      meta.queueFilePresent = true;
      meta.queueBody = queueBody;
    }
  }
  persisted.set(state, meta);
}

async function writePrivateJson(path: string, value: object): Promise<void> {
  await writePrivateText(path, JSON.stringify(value), true);
}

async function writePrivateText(path: string, body: string, sync: boolean): Promise<void> {
  if (Buffer.byteLength(body) > MAX_STATE) fail("State");
  try {
    const existing = await lstat(path);
    if (!existing.isFile() || existing.isSymbolicLink()) fail("State");
    privateMode(existing.mode);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
      if (error instanceof TrackingError) throw error;
      fail("State");
    }
  }
  const temporary = `${path}.${random()}.tmp`;
  let file;
  try {
    file = await open(temporary, "wx", 0o600);
    await file.writeFile(body);
    if (sync) await file.sync();
    await file.close();
    file = undefined;
    await renameWithRetry(temporary, path);
    if (sync && process.platform !== "win32") {
      const dir = await open(dirname(path), constants.O_RDONLY);
      try {
        await dir.sync();
      } finally {
        await dir.close();
      }
    }
  } catch {
    fail("State");
  } finally {
    await file?.close();
    await rm(temporary, { force: true }).catch(() => {});
  }
}

export function prune(state: State, timestamp: number): void {
  const day = Math.floor(timestamp / DAY);
  for (const [key, row] of Object.entries(state.open))
    if (Number(row.day) < day - 6 || Number(row.day) > day) delete state.open[key];
  state.batches = state.batches.filter((batch) => batch.day >= day - 6 && batch.day <= day);
}
export function clear(state: State) {
  state.open = {};
  state.batches = [];
  state.job = null;
}
export function closeBatch(state: State, tool: string, ci: boolean): void {
  if (!state.identity || !Object.keys(state.open).length || state.batches.length >= 64) return;
  const targetDay = Math.min(...Object.values(state.open).map((row) => Number(row.day)));
  const id = random();
  const rows: Record<string, unknown>[] = [];
  const keys: string[] = [];
  let total = 0;
  const encode = () =>
    canonical(
      eventBatch({
        schema_version: 1,
        tool_id: tool,
        batch_id: id,
        collection: "opt_in",
        mode: ci ? "ci" : "local",
        installation_id: state.identity!.id,
        consented_at: state.identity!.consentedAt,
        rows,
      }),
    );
  for (const [key, row] of Object.entries(state.open)
    .filter(([, row]) => Number(row.day) === targetDay)
    .sort(([a], [b]) => a.localeCompare(b))
    .slice(0, 64)) {
    if (total + Number(row.count) > 10_000_000) break;
    rows.push(row);
    if (Buffer.byteLength(encode()) > 60_000) {
      rows.pop();
      break;
    }
    keys.push(key);
    total += Number(row.count);
  }
  if (!rows.length) fail("State");
  const body = encode();
  state.batches.push({
    id,
    body,
    sha256: hash(body),
    day: targetDay,
  });
  for (const key of keys) delete state.open[key];
  state.queueEpoch = (state.queueEpoch ?? 0) + 1;
}

export const BACKOFF_SECONDS = [60, 300, 1800, 3600, 21600, 86400] as const;
const MIN_RETRY_AFTER_SECONDS = 60;
const MAX_RETRY_AFTER_SECONDS = 86_400;

export type DeletionOutcome =
  | { kind: "complete" }
  | { kind: "pending"; retryAfterMs?: number }
  | { kind: "failed"; retryAfterMs?: number };

export type UploadOutcome =
  | { kind: "accepted" }
  | { kind: "drop_batch" }
  | { kind: "retry"; retryAfterMs?: number };

export function parseRetryAfterMs(
  status: number | undefined,
  header: string | string[] | undefined,
): number | undefined {
  if (status !== 202 && status !== 429 && status !== 503) return undefined;
  const raw = Array.isArray(header) ? header[0] : header;
  if (typeof raw !== "string") return undefined;
  const trimmed = raw.trim();
  if (!/^[0-9]+$/.test(trimmed)) return undefined;
  const parsed = Number.parseInt(trimmed, 10);
  const seconds = Number.isFinite(parsed)
    ? Math.min(Math.max(parsed, MIN_RETRY_AFTER_SECONDS), MAX_RETRY_AFTER_SECONDS)
    : MAX_RETRY_AFTER_SECONDS;
  return seconds * 1000;
}

export function classifyDeletionResponse(
  status: number | undefined,
  cacheControl: string | string[] | undefined,
  retryAfter: string | string[] | undefined,
  body: string,
): DeletionOutcome {
  const retryAfterMs = parseRetryAfterMs(status, retryAfter);
  if (cacheControl !== "no-store") return { kind: "failed", retryAfterMs };
  if (status === 204 && body === "") return { kind: "complete" };
  if (status === 404) {
    try {
      if (JSON.parse(body)?.error?.code === "installation_not_found") return { kind: "complete" };
    } catch {
      /* invalid JSON body */
    }
    return { kind: "failed", retryAfterMs };
  }
  if (status === 202) {
    try {
      if (JSON.parse(body)?.status === "pending") return { kind: "pending", retryAfterMs };
    } catch {
      /* invalid JSON body */
    }
    return { kind: "failed", retryAfterMs };
  }
  return { kind: "failed", retryAfterMs };
}

export function classifyUploadResponse(
  status: number | undefined,
  cacheControl: string | string[] | undefined,
  retryAfter: string | string[] | undefined,
  body: string,
  batchId: string,
  payloadSha256: string,
): UploadOutcome {
  if (status === undefined) return { kind: "retry" };
  const retryAfterMs = parseRetryAfterMs(status, retryAfter);
  if (cacheControl !== "no-store") return { kind: "retry", retryAfterMs };
  if (status === 200) {
    try {
      const receipt: unknown = JSON.parse(body);
      if (
        record(receipt) &&
        Object.keys(receipt).sort().join() === "batch_id,payload_sha256" &&
        receipt.batch_id === batchId &&
        receipt.payload_sha256 === payloadSha256
      )
        return { kind: "accepted" };
    } catch {
      /* invalid JSON body */
    }
    return { kind: "retry", retryAfterMs };
  }
  if (status === 400) {
    try {
      const parsed: unknown = JSON.parse(body);
      if (record(parsed) && record(parsed.error) && parsed.error.code === "count_limit")
        return { kind: "drop_batch" };
    } catch {
      /* invalid JSON body */
    }
    return { kind: "retry", retryAfterMs };
  }
  return { kind: "retry", retryAfterMs };
}

export function batchRowCount(body: string): number {
  try {
    const parsed: unknown = JSON.parse(body);
    if (!record(parsed) || !Array.isArray(parsed.rows)) return 0;
    return parsed.rows.reduce(
      (sum, row) =>
        sum +
        (record(row) && Number.isSafeInteger(row.count) && Number(row.count) > 0
          ? Number(row.count)
          : 0),
      0,
    );
  } catch {
    return 0;
  }
}

export function applyFailureDelay(
  state: Pick<State, "failures" | "nextAttempt">,
  timestamp: number,
  retryAfterMs?: number,
): void {
  state.failures++;
  const backoffMs = BACKOFF_SECONDS[Math.min(state.failures - 1, 5)] * 1000;
  const delayMs = retryAfterMs !== undefined ? Math.max(backoffMs, retryAfterMs) : backoffMs;
  state.nextAttempt = timestamp + delayMs;
}

export const statePath = (directory: string) => join(directory, "state.json");
