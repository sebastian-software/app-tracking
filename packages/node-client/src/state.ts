import { constants } from "node:fs";
import { lstat, mkdir, open, rename, rm } from "node:fs/promises";
import { dirname, join } from "node:path";
import { randomBytes } from "node:crypto";
import lockfile from "proper-lockfile";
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

export type Lease = (() => Promise<void>) & { check(): void };
export async function lock(path: string): Promise<Lease> {
  let compromised = false;
  try {
    // One fixed lease policy for all Node readers/writers. A crashed writer's
    // lock expires; active asynchronous operations renew the lease. Local
    // private filesystems are supported; network shares are not a state store.
    const release = await lockfile.lock(path, {
      realpath: false,
      stale: 30_000,
      update: 5000,
      retries: 0,
      onCompromised: () => {
        compromised = true;
      },
    });
    return Object.assign(
      async () => {
        if (compromised) fail("State");
        try {
          await release();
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
  } catch (error) {
    fail((error as NodeJS.ErrnoException).code === "ELOCKED" ? "Busy" : "State");
  }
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

// The state file exactly as each loaded state was last read or written.
const persisted = new WeakMap<State, string>();

/** Counts appended since the last durable save. One line per observation. */
const COUNT_LOG = "counts.log";
/** A full log is folded into the state file by the next count, which bounds
 *  both the replay work and what a power loss can take with it. */
const MAX_LOG_LINES = 64;
const MAX_LOG_BYTES = 256 * 1024;
interface CountLog {
  /** The state that the state file plus the count log already hold. */
  recoverable?: string;
  present: boolean;
  lines: number;
  /** False once the log is stale, damaged, or foreign. Nothing is appended to
   *  such a log; the next count saves durably, which replaces it. */
  usable: boolean;
  /** Extends another state file or was written under another metric catalog.
   *  It is never applied, and the next save removes it. */
  foreign: boolean;
}
const logs = new WeakMap<State, CountLog>();
/** A count applied in memory that may be persisted with one appended line. */
const appendable = new WeakMap<State, string>();
const logHeader = (base: string) => `${JSON.stringify({ base: hash(base) })}\n`;
const serialized = (state: State) => {
  if (state.profile || state.history || state.publicUsage) state.schemaVersion = 2;
  return JSON.stringify(state);
};

function apply(state: State, key: string, row: Record<string, unknown>): boolean {
  const total = Object.values(state.open)
    .filter((open) => open.day === row.day)
    .reduce((sum, open) => sum + Number(open.count), 0);
  if (
    total >= 10_000_000 ||
    Number(state.open[key]?.count ?? 0) >= 1_000_000 ||
    (!Object.hasOwn(state.open, key) && Object.keys(state.open).length >= 4096)
  )
    return false;
  state.open[key] = { ...row, count: Number(state.open[key]?.count ?? 0) + 1 };
  return true;
}

/** Add one observation. A plain count on an otherwise unchanged state is
 *  persisted by `save` with one unsynced log line; expiry, a changed catalog,
 *  or a capacity drop go to the state file. */
export function count(state: State, row: Record<string, unknown>): "counted" | "capacityReached" {
  const line = canonical(row);
  const log = logs.get(state);
  const unchanged = persisted.has(state) && log?.recoverable === serialized(state);
  if (!apply(state, hash(line), row)) {
    state.dropped++;
    return "capacityReached";
  }
  if (unchanged) appendable.set(state, line);
  return "counted";
}

/** Apply the counts logged on top of the loaded state file. The log's first
 *  line names the exact file it extends, so counts can never be applied to a
 *  state that was rewritten after they were logged: any durable save,
 *  including a withdrawal, makes an older log void. */
async function replay(
  path: string,
  state: State,
  base: string,
  currentScope: boolean,
  valid: (row: Record<string, unknown>) => boolean,
): Promise<CountLog> {
  const log: CountLog = {
    present: false,
    lines: 0,
    usable: true,
    foreign: false,
  };
  let text: string | undefined;
  try {
    text = await readPrivateText(join(dirname(path), COUNT_LOG), MAX_LOG_BYTES);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
      // An oversized, foreign, or unreadable log is never applied.
      log.present = true;
      log.usable = false;
    }
  }
  if (text !== undefined) {
    log.present = true;
    log.usable = false;
    const header = logHeader(base);
    if (!currentScope || !text.startsWith(header)) log.foreign = true;
    else {
      const lines = text.slice(header.length);
      // Only complete lines count. A torn tail ends the usable part.
      let intact = lines === "" || lines.endsWith("\n");
      const completeLines = lines.split("\n");
      // The final segment is empty or lacks its terminating newline.
      completeLines.pop();
      for (const line of completeLines) {
        let row: unknown;
        try {
          row = JSON.parse(line);
        } catch {
          row = undefined;
        }
        if (
          !record(row) ||
          canonical(row) !== line ||
          !valid(row) ||
          !apply(state, hash(line), row)
        ) {
          intact = false;
          break;
        }
        log.lines++;
      }
      log.usable = intact;
    }
  }
  return log;
}

async function removeLog(path: string, state: State, durable: boolean): Promise<void> {
  const directory = dirname(path);
  try {
    await rm(join(directory, COUNT_LOG));
    if (durable && process.platform !== "win32") {
      const parent = await open(directory, "r");
      try {
        await parent.sync();
      } finally {
        await parent.close();
      }
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT" && durable) fail("State");
  }
  const log = logs.get(state);
  if (log) Object.assign(log, { present: false, lines: 0, usable: true });
}

export async function load(
  path: string,
  scope: string,
  tool: string,
  metricScope: string,
): Promise<State> {
  try {
    const text = await readPrivateText(path, MAX_STATE);
    const value: unknown = JSON.parse(text);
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
    const state = value as unknown as State;
    persisted.set(state, text);
    // A new catalog must discard old optional payloads before validating them
    // against its changed vocabulary. The saved scope still requires a fresh
    // human grant; an old row cannot make permission/settings unusable.
    const currentScope = state.optInScope === metricScope;
    const discarded =
      !currentScope &&
      !state.deleting &&
      (state.job !== null || Object.keys(state.open).length > 0 || state.batches.length > 0);
    if (discarded) clear(state);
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
      eventBatch(batch([row]));
      const { count: _count, ...dimensions } = row;
      if (key !== hash(canonical(dimensions))) fail("State");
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
    const valid = (row: Record<string, unknown>) => {
      try {
        eventBatch(batch([{ ...row, count: 1 }]));
        return !Object.hasOwn(row, "count");
      } catch {
        return false;
      }
    };
    const log = await replay(path, state, text, currentScope, valid);
    if (!discarded) log.recoverable = serialized(state);
    logs.set(state, log);
    return state;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return empty(scope);
    return fail("State");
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
  const body = serialized(state);
  const line = appendable.get(state);
  appendable.delete(state);
  const log = logs.get(state);
  if (log?.foreign) {
    log.foreign = false;
    await removeLog(path, state, true);
  }
  // Inspection and policy probes usually change nothing. Leaving identical
  // files alone spares them the durable write.
  if (persisted.has(state) && log?.recoverable === body) return;
  if (persisted.get(state) === body) {
    // Back at the durable base, for example after a veto emptied a queue that
    // only the log held. The logged counts must not come back after a power
    // loss, so their removal is synced.
    await removeLog(path, state, true);
    if (log) log.recoverable = body;
    return;
  }
  if (line !== undefined && log && (await append(path, state, log, line, body))) return;
  await writePrivateText(path, body);
  // The new file already contains every logged count, and its changed bytes
  // void the old log even if this removal is lost.
  persisted.set(state, body);
  logs.set(state, {
    recoverable: body,
    present: log?.present ?? false,
    lines: 0,
    usable: true,
    foreign: false,
  });
  await removeLog(path, state, false);
}

/** Unsynced on purpose. A failed append falls back to the durable save. */
async function append(
  path: string,
  state: State,
  log: CountLog,
  line: string,
  body: string,
): Promise<boolean> {
  const base = persisted.get(state);
  if (
    base === undefined ||
    !log.usable ||
    log.lines >= MAX_LOG_LINES ||
    Buffer.byteLength(body) > MAX_STATE
  )
    return false;
  const target = join(dirname(path), COUNT_LOG);
  let file;
  try {
    if (log.present) {
      const meta = await lstat(target);
      if (!meta.isFile() || meta.isSymbolicLink()) return false;
      privateMode(meta.mode);
    }
    file = await open(
      target,
      constants.O_WRONLY | constants.O_APPEND | constants.O_CREAT | (constants.O_NOFOLLOW ?? 0),
      0o600,
    );
    await file.writeFile(`${log.present ? "" : logHeader(base)}${line}\n`);
  } catch {
    log.usable = false;
    return false;
  } finally {
    await file?.close();
  }
  log.present = true;
  log.lines++;
  log.recoverable = body;
  return true;
}

async function writePrivateJson(path: string, value: object): Promise<void> {
  await writePrivateText(path, JSON.stringify(value));
}

async function writePrivateText(path: string, body: string): Promise<void> {
  if (Buffer.byteLength(body) > MAX_STATE) fail("State");
  const temporary = `${path}.${random()}.tmp`;
  let file;
  try {
    file = await open(temporary, "wx", 0o600);
    await file.writeFile(body);
    await file.sync();
    await file.close();
    file = undefined;
    await rename(temporary, path);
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
  const log = logs.get(state);
  // A veto also discards counts that could not be read into memory.
  if (log?.present && !log.usable) log.foreign = true;
  state.open = {};
  state.batches = [];
  state.job = null;
}
export function closeBatch(state: State, tool: string, ci: boolean): void {
  if (!state.identity || !Object.keys(state.open).length || state.batches.length >= 64) return;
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
    day: Math.min(...rows.map((r) => Number(r.day))),
  });
  for (const key of keys) delete state.open[key];
}

export const statePath = (directory: string) => join(directory, "state.json");
