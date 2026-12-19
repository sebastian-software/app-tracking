import { spawn } from "node:child_process";
import { constants as fsConstants } from "node:fs";
import { access } from "node:fs/promises";
import { isAbsolute, join } from "node:path";
import { isMainThread } from "node:worker_threads";
import { setTimeout as delay } from "node:timers/promises";
import catalog from "../../../contracts/event-catalog.json" with { type: "json" };
import schema from "../../../contracts/telemetry-v1.schema.json" with { type: "json" };
import { canonical, record as object } from "../../../src/telemetry/contract.ts";
import { eventBatch, type EventCatalog } from "../../../src/telemetry/events.ts";
import { strictJSON } from "../../../src/telemetry/json.ts";
import {
  cachedProjectIdentity,
  hash,
  projectIdentity,
  removeProjectCache,
  systemContext,
} from "./context.ts";
import { downloadWithOffline, downloadSignedWithOffline } from "./download.ts";
import { withProfile } from "./profile.ts";
import { CI_CONSENT_REVISION, reportingVeto, resolvePolicy } from "./policy.ts";
import {
  formatAdditionalPrompt,
  formatUsageReportingPrompt,
  HOSTED_REPORTING_NOTICE,
  HOSTED_REPORTING_ORIGIN,
  hostedReportingReminderMessage,
  HISTORY_CONSENT_REVISION,
  PROFILE_CONSENT_REVISION,
  promptTerminalAnswer,
  promptOnlineServices,
  PUBLIC_USAGE_CONSENT_REVISION,
} from "./permissions.ts";
import { endpoint, readBody, request } from "./transport.ts";
import {
  applyFailureDelay,
  batchRowCount,
  classifyDeletionResponse,
  classifyUploadResponse,
  clear,
  closeBatch,
  DAY,
  directory,
  empty,
  lock,
  load,
  loadForPrivacyControl,
  loadPermissionReminder,
  now,
  prune,
  random,
  save,
  savePermissionReminder,
  statePath,
  type DeletionOutcome,
  type Job,
  type Lease,
  type UploadOutcome,
  type State,
} from "./state.ts";
import {
  fail,
  TrackingError,
  type ClientOptions,
  type Dimensions,
  type DownloadOptions,
  type PermissionOutcome,
  type Recorded,
  type OnceRecorded,
  type Resource,
  type SignedResource,
  type Status,
  type AdditionalPermissionStatus,
  type UsageBlock,
} from "./types.ts";

const WORKER_ENV_ALLOWLIST = [
  "PATH",
  "SystemRoot",
  "WINDIR",
  "TEMP",
  "TMP",
  "TMPDIR",
  "NODE_EXTRA_CA_CERTS",
  "NODE_USE_SYSTEM_CA",
  "NODE_USE_ENV_PROXY",
  "HTTPS_PROXY",
  "https_proxy",
  "HTTP_PROXY",
  "http_proxy",
  "NO_PROXY",
  "no_proxy",
  "SSL_CERT_FILE",
  "SSL_CERT_DIR",
] as const;

/** @internal */
export function buildWorkerEnvironment(
  sourceEnv: Record<string, string | undefined> = process.env,
  versions: Record<string, string | undefined> = process.versions,
): Record<string, string | undefined> {
  const environment: Record<string, string | undefined> = {};
  for (const key of WORKER_ENV_ALLOWLIST) {
    if (sourceEnv[key] !== undefined) environment[key] = sourceEnv[key];
  }
  if (typeof versions.electron === "string") {
    environment.ELECTRON_RUN_AS_NODE = "1";
  }
  return environment;
}

function isSingleExecutable(): boolean {
  try {
    const sea = (
      process as unknown as {
        getBuiltinModule?: (id: string) => { isSea?: () => boolean } | undefined;
      }
    ).getBuiltinModule?.("node:sea");
    return sea?.isSea?.() === true;
  } catch {
    return false;
  }
}

declare const __WORKER_PATH__: string;
const definitions: EventCatalog = catalog.tools;
const MAX_SESSION_COUNTS = 4096;

function validDimensions(
  allowedDimensions: EventCatalog[string][string]["dimensions"],
  dimensions: Dimensions,
) {
  return (
    object(dimensions) &&
    Object.keys(dimensions).length === Object.keys(allowedDimensions).length &&
    Object.entries(allowedDimensions).every(
      ([key, allowed]) => typeof dimensions[key] === "string" && allowed.includes(dimensions[key]),
    )
  );
}
const bool = (value: unknown) => {
  if (typeof value !== "boolean") fail("Configuration");
  return value;
};
function validReason(reason: unknown): reason is string {
  return (
    typeof reason === "string" &&
    reason.trim().length > 0 &&
    Buffer.byteLength(reason) <= 4096 &&
    !/[\x00-\x08\x0b-\x1f\x7f-\x9f]/.test(reason)
  );
}

const REMINDER_DELAYS = [1, 3, 7, 14, 30, 90] as const;
const LEGACY_REMINDER_STEP = 3;

// Option objects for clients that must act on personal state even in CI.
const personalStateOptions = new WeakSet<ClientOptions>();

interface ReadOnlyInspector {
  status(waitForLock?: boolean): Promise<Status>;
  preview(): Promise<{ open: unknown[]; batches: unknown[] }>;
  usageBlock(): Promise<UsageBlock | null>;
  statusWithBlock(persist: boolean): Promise<{ status: Status; blockedBy: UsageBlock | null }>;
  enableBlock(): Promise<UsageBlock | null>;
}
const readOnlyInspectors = new WeakMap<Client, ReadOnlyInspector>();

/** @internal Inspect client status without writing, pruning, or discarding state on disk. */
export function inspectClientStatusReadOnly(client: Client, waitForLock = false): Promise<Status> {
  const inspector = readOnlyInspectors.get(client);
  if (!inspector) fail("State");
  return inspector.status(waitForLock);
}

/** @internal Explain why opt-in usage reporting is not collecting, without writing state. */
export function inspectUsageBlock(client: Client): Promise<UsageBlock | null> {
  const inspector = readOnlyInspectors.get(client);
  if (!inspector) fail("State");
  return inspector.usageBlock();
}

/** @internal Read status and its block reason from one state snapshot, so they agree. */
export function inspectStatusWithBlock(
  client: Client,
  persist: boolean,
): Promise<{ status: Status; blockedBy: UsageBlock | null }> {
  const inspector = readOnlyInspectors.get(client);
  if (!inspector) fail("State");
  return inspector.statusWithBlock(persist);
}

/**
 * @internal The block an explicit enable can't lift by agreeing. Unlike the
 * status reason, an expired identity wins over a saved refusal or disable,
 * because a new grant needs the old identity deleted first.
 */
export function inspectEnableBlock(client: Client): Promise<UsageBlock | null> {
  const inspector = readOnlyInspectors.get(client);
  if (!inspector) fail("State");
  return inspector.enableBlock();
}

/** @internal Inspect queued payloads without writing, pruning, or discarding state on disk. */
export function inspectClientPreviewReadOnly(
  client: Client,
): Promise<{ open: unknown[]; batches: unknown[] }> {
  const inspector = readOnlyInspectors.get(client);
  if (!inspector) fail("State");
  return inspector.preview();
}

/** @internal Tracks whether the last `record()` observed a due delivery or deletion. */
export const observedFlushDue = new WeakMap<Client, boolean>();

/** @internal Reporting status read by the last `record()` or vetoed invocation observation. */
export const observedStatus = new WeakMap<Client, Status>();

const vetoedObservers = new WeakMap<Client, () => Promise<void>>();

/** @internal Observe a vetoed CLI invocation like Rust's `inspect()`: discard and save
 * unsent usage, and record the status and whether a pending deletion is due. */
export function observeVetoedInvocation(client: Client): Promise<void> {
  const observe = vetoedObservers.get(client);
  if (!observe) fail("State");
  return observe();
}

const LOCK_WAIT_MS = 500;

async function lockWithin(path: string, waitMs: number): Promise<Lease> {
  const deadline = performance.now() + waitMs;
  for (;;) {
    try {
      return await lock(path);
    } catch (error) {
      if (
        !(error instanceof TrackingError) ||
        error.code !== "Busy" ||
        performance.now() >= deadline
      )
        throw error;
      await delay(5);
    }
  }
}

const flushOrClampDue = (timestamp: number, nextAttempt: number) =>
  timestamp >= nextAttempt || nextAttempt > timestamp + DAY;

/** @internal Build a client bound to personal (non-CI) state regardless of CI
 * environment detection. Only for withdrawals, disabling, and deletion. */
export function personalStateClient(options: ClientOptions): Client {
  personalStateOptions.add(options);
  return new Client(options);
}

/**
 * Unified counter reporting, consent management, and verified resource download
 * client with library-owned private local state. Construction performs no I/O or collection.
 */
export class Client {
  #options: ClientOptions;
  #directory: string;
  #scope: string;
  #metricScope: string;
  #sessionCounts = new Map<string, "counted" | Promise<Recorded>>();
  #tail: Promise<unknown> = Promise.resolve();
  #pending = 0;
  #worker = false;
  #system = new Map<string, Promise<Record<string, unknown> | undefined>>();
  #project?: Promise<string | undefined>;
  #settingsGeneration = 0;

  /** Validate configuration only. No collection, filesystem access, or network. */
  constructor(options: ClientOptions) {
    if (
      !options ||
      (options.onlineServices !== undefined && typeof options.onlineServices !== "boolean") ||
      typeof options.stateRoot !== "string" ||
      !isAbsolute(options.stateRoot) ||
      (options.sharedProfileRoot !== undefined &&
        (typeof options.sharedProfileRoot !== "string" ||
          !isAbsolute(options.sharedProfileRoot))) ||
      !Object.hasOwn(definitions, options.tool) ||
      typeof options.version !== "string" ||
      options.version.length > 128 ||
      !new RegExp(schema.$defs.row.properties.tool_version.pattern).test(options.version)
    )
      fail("Configuration");
    const origin = endpoint(options.origin, true).origin;
    if (options.interaction !== undefined && !["never", "terminal"].includes(options.interaction))
      fail("Configuration");
    if (options.projectContext !== undefined && typeof options.projectContext !== "function")
      fail("Configuration");
    if (options.projectDirectory !== undefined && typeof options.projectDirectory !== "string")
      fail("Configuration");
    const policy = resolvePolicy(options.policy);
    if (personalStateOptions.has(options)) {
      policy.ci = false;
      policy.isolatedCiState = false;
      policy.ciRevision = undefined;
    }
    this.#options = { ...options, origin, policy, interaction: options.interaction ?? "terminal" };
    this.#scope = `${origin}\n${options.tool}\n${policy.ci ? "ci" : "local"}`;
    this.#metricScope = hash(canonical(definitions[options.tool]));
    this.#directory = join(
      options.stateRoot,
      hash(origin),
      options.tool,
      "node-events-v1",
      ...(policy.ci ? ["ci"] : []),
    );
    readOnlyInspectors.set(this, {
      status: (waitForLock = false) => this.#statusWithSave(false, waitForLock),
      preview: () => this.#previewWithSave(false),
      usageBlock: () =>
        this.#queue(() =>
          this.#state(false, (state) => this.#usageBlock(state), false, false, true),
        ),
      statusWithBlock: (persist) =>
        this.#queue(() =>
          this.#state(
            false,
            (stored) => {
              const state = this.#inspect(stored);
              const blockedBy = this.#usageBlock(state);
              // One eligibility decision, so a clock tick can't split the two.
              return {
                status: { ...this.#statusOf(state), collectOptIn: blockedBy === null },
                blockedBy,
              };
            },
            false,
            false,
            !persist,
          ),
        ),
      enableBlock: () =>
        this.#queue(() =>
          this.#state(
            false,
            (state) => {
              const block = this.#usageBlock(state);
              if (
                block === "deletion_pending" ||
                block === "do_not_track" ||
                block === "environment" ||
                block === "host_setting"
              )
                return block;
              const id = state?.identity;
              const at = now();
              if (id && at - Math.min(Math.max(id.consentedAt, id.lastAcceptedAt), at) >= 90 * DAY)
                return "expired";
              return block;
            },
            false,
            false,
            true,
          ),
        ),
    });
    vetoedObservers.set(this, () => this.#observeVetoed());
  }

  /** Settings changes invalidate an observed invocation status right away, so a
   * concurrent update check reads saved state through the queue instead. */
  #forgetObservation(): void {
    this.#settingsGeneration++;
    observedFlushDue.delete(this);
    observedStatus.delete(this);
  }
  /** Keep an observation only when no settings change was requested after the
   * observing call started, even if that call ran later in the queue. */
  #observe(generation: number, status: Status, flushDue: boolean): void {
    if (generation !== this.#settingsGeneration) return;
    observedStatus.set(this, status);
    observedFlushDue.set(this, flushDue);
  }
  #veto(): boolean {
    return reportingVeto(this.#options.policy!);
  }
  #allowed(state: State): boolean {
    const id = state.identity;
    const at = now();
    return (
      !this.#veto() &&
      !state.disabled &&
      !state.deleting &&
      state.optIn === true &&
      state.optInScope === this.#metricScope &&
      id !== null &&
      at - Math.min(Math.max(id.consentedAt, id.lastAcceptedAt), at) < 90 * DAY
    );
  }
  #usageBlock(state: State | undefined): UsageBlock | null {
    if (state && this.#allowed(state)) return null;
    const policy = this.#options.policy!;
    if (state?.deleting) return "deletion_pending";
    if (policy.doNotTrack) return "do_not_track";
    if (policy.telemetry !== undefined && policy.telemetry !== "on") return "environment";
    if (policy.hostDisabled) return "host_setting";
    if (policy.ci && (!policy.isolatedCiState || policy.ciRevision !== CI_CONSENT_REVISION))
      return "ci_authorization";
    if (state?.disabled) return "disabled";
    if (state?.optIn === false) return "declined";
    if (!state || state.optIn !== true) return "undecided";
    const id = state.identity;
    const at = now();
    if (id && at - Math.min(Math.max(id.consentedAt, id.lastAcceptedAt), at) >= 90 * DAY)
      return "expired";
    return "consent_outdated";
  }
  #queue<T>(operation: () => Promise<T>): Promise<T> {
    if (this.#pending >= 256) return Promise.reject(new TrackingError("Busy"));
    this.#pending++;
    const result = this.#tail.then(operation);
    this.#tail = result.then(
      () => {
        this.#pending--;
      },
      () => {
        this.#pending--;
      },
    );
    return result;
  }
  async #state<T>(
    create: boolean,
    action: (state: State | undefined) => T | Promise<T>,
    waitForLock = false,
    recoverable = false,
    readOnly = false,
  ): Promise<T> {
    if (!(await directory(this.#directory, create))) return action(undefined);
    const release = await this.#lock(statePath(this.#directory), waitForLock);
    try {
      const loader = recoverable ? loadForPrivacyControl : load;
      const state = await loader(
        statePath(this.#directory),
        this.#scope,
        this.#options.tool,
        this.#metricScope,
      );
      const result = await action(state);
      release.check();
      if (!readOnly) await save(statePath(this.#directory), state);
      return result;
    } finally {
      await release();
    }
  }
  #lock(path: string, wait = false): Promise<Lease> {
    // Workers and prompt claims wait briefly for foreground state writes.
    return lockWithin(path, this.#worker || wait ? LOCK_WAIT_MS : 0);
  }
  async #network<T>(
    create: boolean,
    action: (check: () => void) => Promise<T>,
    absent: T,
  ): Promise<T> {
    if (!(await directory(this.#directory, create))) return absent;
    const release = await this.#lock(join(this.#directory, "network"));
    try {
      return await action(release.check);
    } finally {
      await release();
    }
  }
  #inspect(state: State | undefined): State {
    const value = state ?? empty(this.#scope);
    prune(value, now());
    if (!value.deleting && !this.#allowed(value)) clear(value);
    return value;
  }
  #statusOf(state: State): Status {
    return {
      ...(state.onlineServicesV1 && { onlineServices: { ...state.onlineServicesV1 } }),
      decision: state.optIn === null ? "undecided" : state.optIn ? "granted" : "declined",
      optIn: state.optIn === true,
      collectOptIn: this.#allowed(state),
      disabled: state.disabled,
      deletionPending: state.deleting,
      openDimensions: Object.keys(state.open).length,
      queuedBatches: state.batches.length,
      dropped: state.dropped,
    };
  }
  #statusWithSave(persist: boolean, waitForLock = false): Promise<Status> {
    return this.#queue(() =>
      this.#state(
        false,
        (stored) => this.#statusOf(this.#inspect(stored)),
        waitForLock,
        false,
        !persist,
      ),
    );
  }
  /** Like Rust's vetoed observation: unsent usage is discarded and saved, and a
   * flush is due only for a due pending deletion. */
  #observeVetoed(): Promise<void> {
    const generation = this.#settingsGeneration;
    return this.#queue(() =>
      this.#state(false, (stored) => {
        const flushDue =
          !this.#options.policy!.offline &&
          !!stored?.deleting &&
          flushOrClampDue(now(), stored.nextAttempt);
        this.#observe(generation, this.#statusOf(this.#inspect(stored)), flushDue);
      }),
    );
  }
  /** Inspect saved consent, policy eligibility, and local queue counts without network I/O. */
  status(): Promise<Status> {
    return this.#statusWithSave(true);
  }
  #previewWithSave(persist: boolean): Promise<{ open: unknown[]; batches: unknown[] }> {
    return this.#queue(() =>
      this.#state(
        false,
        (stored) => {
          const state = this.#inspect(stored);
          return {
            open: Object.values(state.open),
            batches: state.batches.map((batch) => JSON.parse(batch.body)),
          };
        },
        false,
        false,
        !persist,
      ),
    );
  }
  /** Inspect unsent data; reporting credentials never appear in this value. */
  preview(): Promise<{ open: unknown[]; batches: unknown[] }> {
    return this.#previewWithSave(true);
  }
  #choice(state: State, enabled: boolean): void {
    if (
      enabled &&
      (state.deleting ||
        (state.identity &&
          now() - Math.max(state.identity.consentedAt, state.identity.lastAcceptedAt) >= 90 * DAY))
    )
      fail("PreviousIdentity");
    if (state.optIn === enabled && (!enabled || state.optInScope === this.#metricScope)) return;
    state.optIn = enabled;
    state.optInScope = enabled ? this.#metricScope : null;
    state.generation++;
    state.job = null;
    if (enabled)
      state.identity ??= { id: random(), token: random(), consentedAt: now(), lastAcceptedAt: 0 };
    else {
      this.#withdrawAdditional(state, "history");
      this.#withdrawProfile(state);
      clear(state);
    }
  }
  /** Save an explicit informed human opt-in decision locally without network I/O. */
  setOptIn(enabled: boolean): Promise<void> {
    this.#forgetObservation();
    return this.#queue(async () => {
      bool(enabled);
      await this.#network(
        true,
        () =>
          this.#state(
            true,
            (state) => {
              if (enabled || state!.deleting) this.#choice(state!, enabled);
              else this.#settingsChoice(state!, false);
            },
            false,
            !enabled,
          ),
        undefined,
      );
      if (!enabled) await removeProjectCache(this.#directory);
      observedFlushDue.delete(this);
      observedStatus.delete(this);
    });
  }
  /** Enable or disable reporting in saved local state; disabling discards unsent data and withdraws additional permissions. */
  setDisabled(disabled: boolean): Promise<void> {
    this.#forgetObservation();
    return this.#queue(async () => {
      bool(disabled);
      await this.#network(
        true,
        () =>
          this.#state(
            true,
            (state) => {
              state!.disabled = disabled;
              state!.generation++;
              state!.job = null;
              if (disabled) {
                if (state!.onlineServicesV1) {
                  state!.onlineServicesV1.statistics = false;
                  state!.onlineServicesV1.repositoryDevice = false;
                }
                this.#withdrawAdditional(state!, "history");
                this.#withdrawProfile(state!);
                clear(state!);
              }
            },
            false,
            disabled,
          ),
        undefined,
      );
      if (disabled) await removeProjectCache(this.#directory);
      observedFlushDue.delete(this);
      observedStatus.delete(this);
    });
  }
  /** Disable collection, discard unsent data, and queue authenticated deletion. */
  delete(): Promise<void> {
    this.#forgetObservation();
    return this.#queue(async () => {
      await this.#network(
        true,
        () =>
          this.#state(
            true,
            (state) => {
              if (state!.deleting) return;
              this.#withdrawAdditional(state!, "history");
              this.#withdrawProfile(state!);
              if (state!.onlineServicesV1)
                state!.onlineServicesV1 = {
                  updates: false,
                  downloads: false,
                  statistics: false,
                  repositoryDevice: false,
                };
              state!.optIn = false;
              state!.optInScope = null;
              state!.disabled = true;
              clear(state!);
              state!.deleting = state!.identity !== null;
              state!.generation++;
              state!.nextAttempt = 0;
            },
            false,
            true,
          ),
        undefined,
      );
      await removeProjectCache(this.#directory);
      observedFlushDue.delete(this);
      observedStatus.delete(this);
    });
  }
  #permission(state: State | undefined, reconsider = false): PermissionOutcome | undefined {
    if (!state) return;
    if (state.deleting) return "unavailable";
    if (state.disabled) return reconsider ? undefined : "unavailable";
    if (state.optIn === false) return reconsider ? undefined : "declined";
    if (state.optIn === true && state.optInScope === this.#metricScope)
      return this.#allowed(state) ? "granted" : "unavailable";
  }
  /**
   * Explain the tool's reporting purpose, prompt yes/no once in an interactive
   * terminal, and persist the answer. Reuses saved grants and refusals without prompting again.
   */
  async requestOptIn(reason: string): Promise<PermissionOutcome> {
    return this.#requestOptIn(reason, "once");
  }
  /** Reconsider a saved refusal or disabled setting after a fresh terminal answer. */
  async requestOptInInSettings(reason: string): Promise<PermissionOutcome> {
    return this.#requestOptIn(reason, "settings");
  }
  /** Ask explicitly in settings using the hosted disclosure and the host's purpose. */
  async requestHostedOptInInSettings(purpose: string): Promise<PermissionOutcome> {
    if (
      this.#options.origin !== HOSTED_REPORTING_ORIGIN ||
      typeof purpose !== "string" ||
      !purpose.trim()
    )
      fail("Configuration");
    return this.requestOptInInSettings(`${purpose.trim()}

${HOSTED_REPORTING_NOTICE}`);
  }
  /** Offer yes, later, or never. Deferrals wait 1, 3, 7, 14, 30, and 90 days, then repeat. */
  async requestOptInReminder(reason: string): Promise<PermissionOutcome> {
    return this.#requestOptIn(reason, "reminder");
  }
  /** Offer an optional reminder using the hosted disclosure, product purpose,
   * and host telemetry command prefix (for example `"dalo telemetry"`). */
  async requestHostedOptInReminder(
    purpose: string,
    commandName: string,
  ): Promise<PermissionOutcome> {
    if (
      this.#options.origin !== HOSTED_REPORTING_ORIGIN ||
      typeof purpose !== "string" ||
      !purpose.trim() ||
      typeof commandName !== "string" ||
      !commandName.trim()
    )
      fail("Configuration");
    if (this.#options.onlineServices) return this.requestOnlineServices(purpose, commandName);
    return this.requestOptInReminder(hostedReportingReminderMessage(purpose, commandName));
  }
  /** Ask once for managed services or reopen them from settings. The outcome refers to usage reporting. */
  async requestOnlineServices(
    purpose: string,
    command: string,
    settings = false,
  ): Promise<PermissionOutcome> {
    if (!validReason(purpose) || !validReason(command)) fail("Configuration");
    if (!this.#options.onlineServices || this.#worker || !isMainThread || this.#options.policy!.ci)
      return "unavailable";
    const saved = await this.#queue(() =>
      this.#state(
        false,
        (state) => ({
          generation: state?.generation ?? 0,
          deleting: state?.deleting,
          answered: state?.onlineServicesV1 || state?.disabled || state?.optIn === false,
          granted: state && this.#allowed(state),
        }),
        true,
        false,
        true,
      ),
    );
    if (saved.deleting) return "unavailable";
    if (!settings && saved.answered) return saved.granted ? "granted" : "declined";
    if (
      this.#options.interaction === "never" ||
      !process.stdin.isTTY ||
      !process.stderr.isTTY ||
      (!settings && (this.#options.policy!.offline || this.#veto()))
    )
      return "unavailable";
    const answer = await promptOnlineServices(this.#options.tool, purpose, command);
    if (!answer) return "unavailable";
    const { reports, ...choice } = answer;
    if ((reports || choice.statistics) && this.#veto()) fail("Configuration");
    this.#forgetObservation();
    return this.#queue(async () => {
      const outcome = await this.#network<PermissionOutcome>(
        true,
        () =>
          this.#state(true, (state) => {
            if (!state || state.deleting || state.generation !== saved.generation)
              return "unavailable";
            state.onlineServicesV1 = choice;
            state.disabled = !reports && !choice.statistics;
            if (state.disabled) clear(state);
            this.#settingsChoice(state, reports);
            return reports ? "granted" : "declined";
          }),
        "unavailable",
      );
      if (outcome === "declined") await removeProjectCache(this.#directory);
      return outcome;
    });
  }
  async #requestOptIn(
    reason: string,
    mode: "once" | "reminder" | "settings",
  ): Promise<PermissionOutcome> {
    const reminder = mode === "reminder";
    const reconsider = mode === "settings";
    if (!validReason(reason)) fail("Configuration");
    if (this.#veto() || this.#worker || !isMainThread) return "unavailable";
    let saved = await this.#queue(() =>
      this.#state(
        false,
        (state) => ({
          answer: this.#permission(state, reconsider),
          generation: state?.generation ?? 0,
        }),
        reminder,
      ),
    );
    if (saved.answer) return saved.answer;
    if (
      this.#options.interaction === "never" ||
      !isMainThread ||
      this.#options.policy!.ci ||
      !process.stdin.isTTY ||
      !process.stderr.isTTY
    )
      return "unavailable";
    let reminderDays: number | undefined;
    if (reminder) {
      const claimed = await this.#queue(() =>
        this.#state(
          true,
          async (state) => {
            const answer = this.#permission(state);
            if (answer) return { answer, generation: state!.generation };
            const at = now();
            const last = state!.lastPermissionPromptAt;
            const savedReminder = await loadPermissionReminder(this.#directory);
            const previous =
              savedReminder && (last === undefined || savedReminder.at >= last)
                ? savedReminder
                : last === undefined
                  ? undefined
                  : { at: last, step: LEGACY_REMINDER_STEP };
            let step = 0;
            if (previous) {
              const delay = REMINDER_DELAYS[previous.step];
              if (delay === undefined) fail("State");
              if (at - previous.at < delay * DAY)
                return { answer: "unavailable" as const, generation: state!.generation };
              step = (previous.step + 1) % REMINDER_DELAYS.length;
            }
            // Keep the new claim usable if saving the legacy timestamp fails.
            await savePermissionReminder(this.#directory, { at, step });
            state!.lastPermissionPromptAt = at;
            return {
              answer: undefined,
              generation: state!.generation,
              days: REMINDER_DELAYS[step],
            };
          },
          true,
        ),
      );
      if (claimed.answer) return claimed.answer;
      saved = claimed;
      reminderDays = claimed.days;
    }
    const prompt = formatUsageReportingPrompt(
      this.#options.tool,
      reason,
      definitions[this.#options.tool],
      reminderDays,
    );
    const answer = await promptTerminalAnswer(prompt, reminder ? "reminder" : "yes_no");
    if (answer === undefined) return "unavailable";
    return this.#queue(() =>
      this.#network(
        true,
        () =>
          this.#state(true, (state) => {
            if (reconsider) {
              if (state!.deleting || (answer && state!.generation !== saved.generation))
                return "unavailable";
              this.#settingsChoice(state!, answer);
              return answer ? "granted" : "declined";
            }
            if (!answer && !state!.disabled && !state!.deleting) {
              this.#choice(state!, false);
              return "declined";
            }
            const current = this.#permission(state);
            if (current) return current;
            if (state!.generation !== saved.generation) return "unavailable";
            this.#choice(state!, answer);
            return answer ? "granted" : "declined";
          }),
        "unavailable" as PermissionOutcome,
      ),
    );
  }
  #settingsChoice(state: State, enabled: boolean): void {
    const generation = state.generation;
    this.#choice(state, enabled);
    if (state.generation === generation) {
      state.generation++;
      state.job = null;
    }
    if (enabled) state.disabled = false;
  }
  /** Apply an explicit informed operator choice to an isolated CI client. */
  enableCiReporting(choice: { consent: "informed" }): Promise<void> {
    return this.#queue(async () => {
      if (
        choice?.consent !== "informed" ||
        !this.#options.policy!.ci ||
        this.#veto() ||
        this.#worker ||
        !isMainThread
      )
        fail("Configuration");
      await this.#network(
        true,
        () => this.#state(true, (state) => this.#settingsChoice(state!, true)),
        undefined,
      );
    });
  }
  #revision(kind: "history" | "publicUsage"): string {
    return kind === "history" ? HISTORY_CONSENT_REVISION : PUBLIC_USAGE_CONSENT_REVISION;
  }
  #withdrawAdditional(state: State, kind: "history" | "publicUsage"): void {
    if (kind === "history") this.#withdrawAdditional(state, "publicUsage");
    const choice = state[kind];
    if (choice?.enabled) {
      choice.enabled = false;
      choice.revision = this.#revision(kind);
      choice.changedAt = Math.max(now(), choice.changedAt + 1);
      choice.confirmed = false;
    }
  }
  #additionalAllowed(state: State, kind: "history" | "publicUsage"): boolean {
    return (
      this.#allowed(state) &&
      (kind === "history" ||
        (state.history?.enabled === true && state.history.revision === HISTORY_CONSENT_REVISION))
    );
  }
  #setAdditional(state: State, kind: "history" | "publicUsage", enabled: boolean): void {
    if (enabled && !this.#additionalAllowed(state, kind)) fail("AdditionalPermission");
    const choice = state[kind];
    const timestamp = now();
    if (
      choice &&
      choice.enabled === enabled &&
      (!enabled || choice.revision === this.#revision(kind)) &&
      (choice.confirmed || Math.max(0, timestamp - choice.changedAt) < 90 * DAY)
    )
      return;
    if (!enabled && kind === "history") this.#withdrawAdditional(state, "publicUsage");
    state[kind] = {
      revision: this.#revision(kind),
      enabled,
      changedAt: Math.max(timestamp, (choice?.changedAt ?? -1) + 1),
      confirmed: state.identity === null,
    };
    state.generation++;
    state.job = null;
  }
  #setAdditionalPermission(kind: "history" | "publicUsage", enabled: boolean): Promise<void> {
    bool(enabled);
    return this.#queue(() =>
      this.#network(
        true,
        () => this.#state(true, (state) => this.#setAdditional(state!, kind, enabled)),
        undefined,
      ),
    );
  }
  /** Save an explicit 24-month monthly summary retention choice locally without network I/O. */
  setHistoryOptIn(enabled: boolean): Promise<void> {
    return this.#setAdditionalPermission("history", enabled);
  }
  /** Save an explicit public monthly usage totals choice locally without network I/O. */
  setPublicUsageOptIn(enabled: boolean): Promise<void> {
    return this.#setAdditionalPermission("publicUsage", enabled);
  }
  #additionalStatus(kind: "history" | "publicUsage"): Promise<AdditionalPermissionStatus> {
    return this.#queue(() =>
      this.#state(
        false,
        (state) => {
          const choice = state?.[kind];
          return {
            decision:
              !choice || (choice.enabled && choice.revision !== this.#revision(kind))
                ? "undecided"
                : choice.enabled
                  ? "granted"
                  : "declined",
            pending: !!choice && !choice.confirmed,
          };
        },
        false,
        false,
        true,
      ),
    );
  }
  /** Inspect the saved 24-month monthly summary retention permission without network I/O. */
  historyStatus(): Promise<AdditionalPermissionStatus> {
    return this.#additionalStatus("history");
  }
  /** Inspect the saved public monthly usage totals permission without network I/O. */
  publicUsageStatus(): Promise<AdditionalPermissionStatus> {
    return this.#additionalStatus("publicUsage");
  }
  async #requestAdditional(
    kind: "history" | "publicUsage",
    reason: string,
    reconsider = false,
  ): Promise<PermissionOutcome> {
    if (!validReason(reason)) fail("Configuration");
    const saved = await this.#queue(() =>
      this.#state(false, (state) => {
        if (!state || !this.#additionalAllowed(state, kind) || this.#worker || !isMainThread)
          return { answer: "unavailable" as PermissionOutcome, generation: 0 };
        const choice = state[kind];
        const answer: PermissionOutcome | undefined = !choice
          ? undefined
          : !choice.enabled
            ? reconsider
              ? undefined
              : "declined"
            : choice.revision === this.#revision(kind) &&
                (choice.confirmed || Math.max(0, now() - choice.changedAt) < 90 * DAY)
              ? "granted"
              : undefined;
        return { answer, generation: state.generation };
      }),
    );
    if (saved.answer) return saved.answer;
    if (
      this.#options.interaction === "never" ||
      !isMainThread ||
      this.#options.policy!.ci ||
      !process.stdin.isTTY ||
      !process.stderr.isTTY
    )
      return "unavailable";
    const prompt = formatAdditionalPrompt(kind, this.#options.tool, reason);
    const answer = await promptTerminalAnswer(prompt, "yes_no");
    if (answer === undefined) return "unavailable";
    return this.#queue(() =>
      this.#network(
        false,
        () =>
          this.#state(false, (state) => {
            if (
              !state ||
              !this.#additionalAllowed(state, kind) ||
              (answer && state.generation !== saved.generation)
            )
              return "unavailable";
            this.#setAdditional(state, kind, answer);
            return answer ? "granted" : "declined";
          }),
        "unavailable" as PermissionOutcome,
      ),
    );
  }
  /** Prompt separately in an interactive terminal for optional 24-month monthly summary retention. */
  requestHistoryOptIn(reason: string): Promise<PermissionOutcome> {
    return this.#requestAdditional("history", reason);
  }
  /** Prompt separately in an interactive terminal for optional public monthly usage totals. */
  requestPublicUsageOptIn(reason: string): Promise<PermissionOutcome> {
    return this.#requestAdditional("publicUsage", reason);
  }
  /** Ask again from an explicit settings action: a saved refusal of monthly history is reconsidered with a fresh terminal answer. */
  requestHistoryOptInInSettings(reason: string): Promise<PermissionOutcome> {
    return this.#requestAdditional("history", reason, true);
  }
  /** Ask again from an explicit settings action: a saved refusal of public usage totals is reconsidered with a fresh terminal answer. */
  requestPublicUsageOptInInSettings(reason: string): Promise<PermissionOutcome> {
    return this.#requestAdditional("publicUsage", reason, true);
  }
  #syncAdditional(kind: "history" | "publicUsage"): Promise<boolean> {
    return this.#queue(async () => {
      if (this.#options.policy!.offline) return false;
      return this.#network(
        false,
        async (check) => {
          const prepared = await this.#state(false, (state) => {
            const choice = state?.[kind];
            if (!state || !choice || (choice.enabled && choice.revision !== this.#revision(kind)))
              return;
            if (choice.confirmed) return { confirmed: true as const };
            if (
              (choice.enabled &&
                (!this.#additionalAllowed(state, kind) ||
                  Math.max(0, now() - choice.changedAt) >= 90 * DAY)) ||
              !state.identity
            )
              return;
            return {
              confirmed: false as const,
              choice: { ...choice },
              identity: { ...state.identity },
              generation: state.generation,
            };
          });
          if (!prepared) return false;
          if (prepared.confirmed) return true;
          const body = JSON.stringify({
            schema_version: 1,
            revision: this.#revision(kind),
            enabled: prepared.choice.enabled,
            changed_at: prepared.choice.changedAt,
          });
          let accepted = false;
          try {
            check();
            const path = kind === "history" ? "history-permissions" : "public-permissions";
            const connection = await request(
              new URL(`/v1/${path}/events/${prepared.identity.id}`, this.#options.origin),
              "PUT",
              {
                Authorization: `Bearer ${prepared.identity.token}`,
                "App-Tracking-Tool": this.#options.tool,
                "Content-Type": "application/json",
                "Accept-Encoding": "identity",
              },
              body,
              5000,
            );
            try {
              const response = connection.response;
              const text = await readBody(response, 2048);
              const receipt: unknown = strictJSON(text);
              accepted =
                response.statusCode === 200 &&
                response.headers["cache-control"] === "no-store" &&
                object(receipt) &&
                Object.keys(receipt).sort().join() ===
                  "changed_at,enabled,revision,schema_version" &&
                receipt.schema_version === 1 &&
                receipt.revision === this.#revision(kind) &&
                receipt.enabled === prepared.choice.enabled &&
                receipt.changed_at === prepared.choice.changedAt;
            } finally {
              connection.close();
            }
          } catch {
            /* Keep pending on network or receipt failure. */
          }
          check();
          if (!accepted) return false;
          return this.#state(false, (state) => {
            const choice = state?.[kind];
            if (
              !state ||
              state.generation !== prepared.generation ||
              !choice ||
              choice.changedAt !== prepared.choice.changedAt ||
              choice.enabled !== prepared.choice.enabled ||
              choice.revision !== prepared.choice.revision
            )
              return false;
            choice.confirmed = true;
            return true;
          });
        },
        false,
      );
    });
  }
  /** Synchronize a pending monthly-history permission choice with the service (5-second timeout). */
  syncHistoryPermission(): Promise<boolean> {
    return this.#syncAdditional("history");
  }
  /** Synchronize a pending public-usage permission choice with the service (5-second timeout). */
  syncPublicUsagePermission(): Promise<boolean> {
    return this.#syncAdditional("publicUsage");
  }
  #withdrawProfile(state: State): void {
    const choice = state.profile;
    if (choice?.enabled)
      state.profile = {
        revision: PROFILE_CONSENT_REVISION,
        enabled: false,
        changedAt: Math.max(now(), choice.changedAt + 1),
        confirmed: !state.identity,
        profileId: null,
      };
  }
  #profileRoot(): string {
    if (!this.#options.sharedProfileRoot) fail("Configuration");
    return this.#options.sharedProfileRoot;
  }
  async #saveProfileChoice(state: State, enabled: boolean): Promise<void> {
    if (enabled && !this.#allowed(state)) fail("AdditionalPermission");
    let id: string | null = null;
    if (enabled)
      await withProfile(this.#profileRoot(), this.#options.origin, true, async (profile) => {
        if (!profile) fail("State");
        if (profile.reset_pending) fail("PreviousIdentity");
        id = profile.profile_id;
      });
    const old = state.profile;
    const at = now();
    if (
      old &&
      old.revision === PROFILE_CONSENT_REVISION &&
      old.enabled === enabled &&
      old.profileId === id &&
      (old.confirmed || Math.max(0, at - old.changedAt) < 90 * DAY)
    )
      return;
    state.profile = {
      revision: PROFILE_CONSENT_REVISION,
      enabled,
      changedAt: Math.max(at, (old?.changedAt ?? -1) + 1),
      confirmed: !state.identity,
      profileId: id,
    };
    state.generation++;
    state.job = null;
  }
  /** Save an explicit local cross-tool profile linking choice without network I/O. Local-use only. */
  setProfileLinking(enabled: boolean): Promise<void> {
    return this.#queue(async () => {
      bool(enabled);
      if (this.#options.policy!.ci) fail("AdditionalPermission");
      await this.#network(
        true,
        () =>
          this.#state(true, async (state) => {
            if (!state) fail("AdditionalPermission");
            await this.#saveProfileChoice(state, enabled);
          }),
        undefined,
      );
    });
  }
  /** Inspect the saved local cross-tool profile linking status and pending reset flag without network I/O. */
  profileStatus(): Promise<import("./types.ts").ProfilePermissionStatus> {
    return this.#queue(async () => {
      const empty = { decision: "undecided" as const, pending: false, resetPending: false };
      if (this.#options.policy!.ci) return empty;
      return this.#state(
        false,
        async (state) => {
          const choice = state?.profile;
          if (!choice || !choice.enabled)
            return {
              decision: choice ? "declined" : "undecided",
              pending: !!choice && !choice.confirmed,
              resetPending: false,
            };
          return withProfile(this.#profileRoot(), this.#options.origin, false, async (profile) => {
            const resetPending = profile?.reset_pending === true;
            const matches =
              !!profile &&
              !resetPending &&
              choice.revision === PROFILE_CONSENT_REVISION &&
              choice.profileId === profile.profile_id &&
              (choice.confirmed || Math.max(0, now() - choice.changedAt) < 90 * DAY);
            return {
              decision: matches ? "granted" : "undecided",
              pending: !choice.confirmed || resetPending,
              resetPending,
            };
          });
        },
        false,
        false,
        true,
      );
    });
  }
  /** Prompt separately in an interactive terminal for optional local cross-tool profile linking. */
  requestProfileLinking(reason: string): Promise<PermissionOutcome> {
    return this.#requestProfileLinking(reason, false);
  }
  /** Ask again from an explicit settings action: a saved refusal of profile linking is reconsidered with a fresh terminal answer. */
  requestProfileLinkingInSettings(reason: string): Promise<PermissionOutcome> {
    return this.#requestProfileLinking(reason, true);
  }
  async #requestProfileLinking(reason: string, reconsider: boolean): Promise<PermissionOutcome> {
    if (!validReason(reason)) fail("Configuration");
    if (
      this.#options.policy!.ci ||
      !this.#options.sharedProfileRoot ||
      this.#worker ||
      !isMainThread
    )
      return "unavailable";
    const saved = await this.#queue(() =>
      this.#state(false, (state) => ({
        allowed: !!state && this.#allowed(state),
        generation: state?.generation ?? 0,
      })),
    );
    if (!saved.allowed) return "unavailable";
    const status = await this.profileStatus();
    if (status.decision === "granted" || (status.decision === "declined" && !reconsider))
      return status.decision;
    if (
      status.resetPending ||
      (await this.profileResetPending()) ||
      this.#options.interaction === "never" ||
      !process.stdin.isTTY ||
      !process.stderr.isTTY
    )
      return "unavailable";
    const answer = await promptTerminalAnswer(
      formatAdditionalPrompt("profile", this.#options.tool, reason),
      "yes_no",
    );
    if (answer === undefined) return "unavailable";
    return this.#queue(() =>
      this.#network(
        false,
        () =>
          this.#state(false, async (state) => {
            if (
              !state ||
              !this.#allowed(state) ||
              (answer && state.generation !== saved.generation)
            )
              return "unavailable";
            await this.#saveProfileChoice(state, answer);
            return answer ? "granted" : "declined";
          }),
        "unavailable" as PermissionOutcome,
      ),
    );
  }
  /** Synchronize a pending local cross-tool profile linking choice with the service (5-second timeout). */
  syncProfileLinking(): Promise<boolean> {
    return this.#queue(async () => {
      if (this.#options.policy!.offline || this.#options.policy!.ci) return false;
      return this.#network(
        false,
        async (check) => {
          const prepared = await this.#state(false, (state) => {
            const choice = state?.profile;
            if (
              !state ||
              !choice ||
              !state.identity ||
              (choice.enabled &&
                (choice.revision !== PROFILE_CONSENT_REVISION ||
                  !this.#allowed(state) ||
                  (!choice.confirmed && Math.max(0, now() - choice.changedAt) >= 90 * DAY)))
            )
              return undefined;
            return {
              generation: state.generation,
              identity: { id: state.identity.id, token: state.identity.token },
              choice: { ...choice },
            };
          });
          if (!prepared) return false;
          let profileToken: string | null = null;
          if (prepared.choice.enabled) {
            const matched = await withProfile(
              this.#profileRoot(),
              this.#options.origin,
              false,
              async (profile) => {
                if (
                  !profile ||
                  profile.reset_pending ||
                  profile.profile_id !== prepared.choice.profileId
                )
                  return undefined;
                return profile.token;
              },
            );
            if (matched === undefined) return false;
            profileToken = matched;
          }
          if (prepared.choice.confirmed) return true;
          check();
          const body = JSON.stringify({
            schema_version: 1,
            revision: PROFILE_CONSENT_REVISION,
            enabled: prepared.choice.enabled,
            changed_at: prepared.choice.changedAt,
            profile_id: prepared.choice.profileId,
            profile_token: profileToken,
          });
          let confirmed = false;
          try {
            const connection = await request(
              new URL(`/v1/profile-links/events/${prepared.identity.id}`, this.#options.origin),
              "PUT",
              {
                Authorization: `Bearer ${prepared.identity.token}`,
                "App-Tracking-Tool": this.#options.tool,
                "Content-Type": "application/json",
                "Accept-Encoding": "identity",
              },
              body,
              5000,
            );
            try {
              const response = connection.response;
              const receipt: unknown = strictJSON(await readBody(response, 2048));
              confirmed =
                response.statusCode === 200 &&
                response.headers["cache-control"] === "no-store" &&
                object(receipt) &&
                Object.keys(receipt).sort().join() ===
                  "changed_at,enabled,profile_id,revision,schema_version" &&
                receipt.schema_version === 1 &&
                receipt.revision === PROFILE_CONSENT_REVISION &&
                receipt.enabled === prepared.choice.enabled &&
                receipt.changed_at === prepared.choice.changedAt &&
                receipt.profile_id === prepared.choice.profileId;
            } finally {
              connection.close();
            }
          } catch {
            return false;
          }
          if (!confirmed) return false;
          check();
          return this.#state(false, (state) => {
            if (
              !state ||
              state.generation !== prepared.generation ||
              !state.profile ||
              state.profile.enabled !== prepared.choice.enabled ||
              state.profile.changedAt !== prepared.choice.changedAt ||
              state.profile.profileId !== prepared.choice.profileId
            )
              return false;
            state.profile.confirmed = true;
            return true;
          });
        },
        false,
      );
    });
  }
  /** Return `true` when a shared local profile reset is queued locally and awaiting server confirmation. */
  profileResetPending(): Promise<boolean> {
    return this.#queue(async () =>
      this.#options.policy!.ci || !this.#options.sharedProfileRoot
        ? false
        : withProfile(
            this.#profileRoot(),
            this.#options.origin,
            false,
            async (p) => p?.reset_pending === true,
          ),
    );
  }
  /** Queue a shared local profile reset for all linked tools. Independent tool reports remain. */
  requestProfileReset(): Promise<void> {
    return this.#queue(async () => {
      if (this.#options.policy!.ci) fail("AdditionalPermission");
      await withProfile(this.#profileRoot(), this.#options.origin, false, async (p, save) => {
        if (p) {
          p.reset_pending = true;
          await save();
        }
      });
    });
  }
  /** Synchronize a pending shared-profile reset with the service and rotate local profile credentials upon confirmation. */
  syncProfileReset(): Promise<boolean> {
    return this.#queue(async () => {
      if (this.#options.policy!.ci) return false;
      const prepared = await withProfile(
        this.#profileRoot(),
        this.#options.origin,
        false,
        async (p) => {
          if (!p) return { status: "missing" as const };
          if (!p.reset_pending) return { status: "clean" as const };
          return {
            status: "pending" as const,
            profileId: p.profile_id,
            token: p.token,
          };
        },
      );
      if (prepared.status === "missing") return false;
      if (prepared.status === "clean") return true;
      if (this.#options.policy!.offline) return false;
      let deleted = false;
      try {
        const connection = await request(
          new URL(`/v1/shared-profiles/${prepared.profileId}`, this.#options.origin),
          "DELETE",
          { Authorization: `Bearer ${prepared.token}`, "Accept-Encoding": "identity" },
          undefined,
          5000,
        );
        try {
          const response = connection.response;
          const receipt: unknown = strictJSON(await readBody(response, 2048));
          deleted =
            response.statusCode === 200 &&
            response.headers["cache-control"] === "no-store" &&
            object(receipt) &&
            Object.keys(receipt).sort().join() === "profile_id,revision,schema_version,status" &&
            receipt.schema_version === 1 &&
            receipt.revision === PROFILE_CONSENT_REVISION &&
            receipt.status === "deleted" &&
            receipt.profile_id === prepared.profileId;
        } finally {
          connection.close();
        }
      } catch {
        return false;
      }
      if (!deleted) return false;
      return withProfile(this.#profileRoot(), this.#options.origin, false, async (p, save) => {
        if (!p || p.profile_id !== prepared.profileId || !p.reset_pending) return false;
        p.profile_id = random();
        p.token = random();
        p.reset_pending = false;
        await save();
        return true;
      });
    });
  }
  /** Select a registered value or the catalog's other bucket. */
  categoryOrOther(metric: string, dimension: string, value: string): string | undefined {
    const metrics = definitions[this.#options.tool];
    if (!Object.hasOwn(metrics, metric)) return;
    const dimensions = metrics[metric].dimensions;
    if (!Object.hasOwn(dimensions, dimension)) return;
    const choices = dimensions[dimension];
    if (choices.includes(value)) return value;
    if (choices.includes("other")) return "other";
  }

  /**
   * Count an opt-in metric/dimension combination at most once per client.
   * Only a persisted increment consumes it. A later call can retry a
   * suppressed observation or failed write. A new client starts a new session.
   */
  async recordOnce(metric: string, dimensions: Dimensions = {}): Promise<OnceRecorded> {
    const metrics = definitions[this.#options.tool];
    if (!Object.hasOwn(metrics, metric) || !object(dimensions)) fail("Configuration");
    const definition = metrics[metric];
    const snapshot = { ...dimensions };
    if (definition.collection !== "opt_in" || !validDimensions(definition.dimensions, snapshot))
      fail("Configuration");
    const key = canonical([metric, snapshot]);
    const existing = this.#sessionCounts.get(key);
    if (existing === "counted") return "alreadyCounted";
    if (existing) {
      const outcome = await existing;
      return outcome === "counted" ? "alreadyCounted" : outcome;
    }
    if (this.#sessionCounts.size >= MAX_SESSION_COUNTS) return "capacityReached";
    const pending = this.record(metric, snapshot);
    this.#sessionCounts.set(key, pending);
    try {
      const outcome = await pending;
      if (outcome === "counted") this.#sessionCounts.set(key, outcome);
      return outcome;
    } finally {
      if (this.#sessionCounts.get(key) === pending) this.#sessionCounts.delete(key);
    }
  }

  /**
   * Increment a registered counter metric with validated dimensions in local
   * state when consent and policy permit. Never prompts or performs network I/O.
   */
  record(metric: string, dimensions: Dimensions = {}): Promise<Recorded> {
    const generation = this.#settingsGeneration;
    return this.#queue(async () => {
      const definition = definitions[this.#options.tool][metric];
      if (!Object.hasOwn(definitions[this.#options.tool], metric)) fail("Configuration");
      if (this.#veto()) return "suppressed";
      return this.#state(false, async (state) => {
        if (!state || !this.#allowed(state)) {
          const ts = now();
          this.#observe(
            generation,
            this.#statusOf(state ?? empty(this.#scope)),
            !this.#options.policy!.offline &&
              !!state?.deleting &&
              flushOrClampDue(ts, state.nextAttempt),
          );
          return "suppressed";
        }
        if (!validDimensions(definition.dimensions, dimensions)) fail("Configuration");
        const timestamp = now();
        const day = Math.floor(timestamp / DAY);
        if (
          Object.values(state.open).some((row) => Number(row.day) > day) ||
          state.batches.some((batch) => batch.day > day)
        )
          fail("Clock");
        prune(state, timestamp);
        let system: Record<string, unknown> | undefined;
        if (definition.system !== "none") {
          let cached = this.#system.get(definition.system);
          if (!cached) {
            cached = systemContext(definition.system);
            this.#system.set(definition.system, cached);
          }
          system = await cached;
        }
        let project: string | undefined;
        if (definition.project) {
          if (this.#options.projectContext) {
            const source = this.#options.projectContext;
            project = await (this.#project ??= Promise.resolve()
              .then(source)
              .then(projectIdentity)
              .catch(() => undefined));
          } else if (this.#options.projectDirectory) {
            const dir = this.#options.projectDirectory;
            project = await (this.#project ??= cachedProjectIdentity(this.#directory, dir).catch(
              () => undefined,
            ));
          }
        }
        const row = {
          day,
          metric,
          collection: "opt_in",
          tool_version: this.#options.version,
          dimensions: { ...dimensions },
          ...(system ? { system } : {}),
          ...(project ? { project_id: project, project_id_version: 1 } : {}),
        };
        const key = hash(canonical(row));
        const total = Object.values(state.open)
          .filter((r) => r.day === day)
          .reduce((sum, r) => sum + Number(r.count), 0);
        if (
          total >= 10_000_000 ||
          Number(state.open[key]?.count ?? 0) >= 1_000_000 ||
          (!Object.hasOwn(state.open, key) && Object.keys(state.open).length >= 4096)
        ) {
          state.dropped++;
          this.#observe(
            generation,
            this.#statusOf(state),
            !this.#options.policy!.offline &&
              flushOrClampDue(timestamp, state.nextAttempt) &&
              (state.deleting || state.batches.length > 0 || Object.keys(state.open).length > 0),
          );
          return "capacityReached";
        }
        state.open[key] = { ...row, count: Number(state.open[key]?.count ?? 0) + 1 };
        this.#observe(
          generation,
          this.#statusOf(state),
          !this.#options.policy!.offline && flushOrClampDue(timestamp, state.nextAttempt),
        );
        return "counted";
      });
    });
  }
  async #downloadsOffline(): Promise<boolean> {
    if (this.#options.policy!.offline) return true;
    if (!this.#options.onlineServices) return false;
    if (this.#options.policy!.ci) return true;
    const status = await this.#statusWithSave(false, true);
    return status.deletionPending || !status.onlineServices?.downloads;
  }

  /**
   * Download and verify a resource against its expected byte length and SHA-256
   * digest, then optionally record its attached metric without failing the verified download.
   */
  async download(resource: Resource, options: DownloadOptions = {}) {
    const result = await downloadWithOffline(resource, options, await this.#downloadsOffline());
    if (resource.reporting)
      await this.record(resource.reporting.metric, resource.reporting.dimensions).catch(() => {});
    return result;
  }

  /** Fetch a pinned artifact through a separately authorized signed URL. */
  async downloadSigned(
    resource: SignedResource,
    buildToken: string,
    options: DownloadOptions = {},
  ) {
    const result = await downloadSignedWithOffline(
      resource,
      buildToken,
      options,
      await this.#downloadsOffline(),
    );
    if (resource.reporting)
      await this.record(resource.reporting.metric, resource.reporting.dimensions).catch(() => {});
    return result;
  }

  async #schedule(): Promise<Job | undefined> {
    if (this.#options.policy!.offline) return;
    return this.#network(
      false,
      () =>
        this.#state(false, (state) => {
          if (!state) return;
          const timestamp = now();
          prune(state, timestamp);
          if (state.nextAttempt > timestamp + DAY) state.nextAttempt = timestamp + DAY;
          if (timestamp < state.nextAttempt) return;
          if (!state.deleting) {
            if (!this.#allowed(state)) {
              clear(state);
              return;
            }
            if (!state.batches.length)
              closeBatch(state, this.#options.tool, this.#options.policy!.ci === true);
            if (!state.batches.length) return;
          }
          const job = {
            nonce: random(),
            generation: state.generation,
            created: timestamp,
            batch: state.deleting ? "delete" : state.batches[0].id,
          };
          state.job = job;
          state.nextAttempt = timestamp + 60_000;
          return job;
        }),
      undefined,
    );
  }
  /** Resolve after a bounded worker is launched, without waiting for delivery. */
  flushInBackground(): Promise<boolean> {
    return this.#queue(async () => {
      if (isSingleExecutable() || !__WORKER_PATH__) fail("Background");
      try {
        await access(__WORKER_PATH__, fsConstants.R_OK);
      } catch {
        fail("Background");
      }
      const job = await this.#schedule();
      if (!job) return false;
      const { projectContext: _project, projectDirectory: _projectDir, ...options } = this.#options;
      const handoff = JSON.stringify({
        options: { ...options, interaction: "never" },
        nonce: job.nonce,
      });
      if (Buffer.byteLength(handoff) > 16_384) fail("Background");
      const environment = buildWorkerEnvironment();
      try {
        await new Promise<void>((resolve, reject) => {
          const child = spawn(process.execPath, [__WORKER_PATH__], {
            detached: true,
            windowsHide: true,
            stdio: ["pipe", "ignore", "ignore"],
            env: environment,
          });
          child.once("error", reject);
          child.stdin.on("error", reject);
          child.once("spawn", () =>
            child.stdin.end(handoff, () => {
              child.unref();
              resolve();
            }),
          );
        });
        return true;
      } catch {
        fail("Background");
      }
    });
  }

  /** @internal Dedicated package worker only; a nonce never authorizes new data. */
  async runBackgroundWorker(nonce: string): Promise<boolean> {
    if (!/^[a-f0-9]{64}$/.test(nonce)) fail("Configuration");
    if (this.#options.policy!.offline) return false;
    this.#worker = true;
    return this.#network(
      false,
      async (check) => {
        const prepared = await this.#state(false, (state) => {
          const job = state?.job;
          if (!state || !job || job.nonce !== nonce) return;
          state.job = null;
          const timestamp = now();
          if (
            job.generation !== state.generation ||
            timestamp < job.created ||
            timestamp - job.created > 30_000
          )
            return;
          if (job.batch !== "delete" && !this.#allowed(state)) return;
          if (job.batch === "delete" && !state.deleting) return;
          const batch = state.batches.find((b) => b.id === job.batch);
          if (job.batch !== "delete" && !batch) return;
          return { identity: state.identity!, batch, job, timestamp };
        });
        if (!prepared) return false;
        check();
        const { identity, batch, job, timestamp } = prepared;
        const deleting = job.batch === "delete";
        let accepted = false;
        let deletionOutcome: DeletionOutcome = { kind: "failed" };
        let uploadOutcome: UploadOutcome = { kind: "retry" };
        try {
          const path = deleting ? `/v1/event-installations/${identity.id}` : "/v1/event-batches";
          const connection = await request(
            new URL(path, this.#options.origin),
            deleting ? "DELETE" : "POST",
            {
              Authorization: `Bearer ${identity.token}`,
              "App-Tracking-Tool": this.#options.tool,
              Accept: "application/json",
              "Content-Type": "application/json",
              "Accept-Encoding": "identity",
            },
            batch?.body,
            5000,
          );
          try {
            const response = connection.response;
            const text = await readBody(response, 2048);
            if (deleting) {
              deletionOutcome = classifyDeletionResponse(
                response.statusCode,
                response.headers["cache-control"],
                response.headers["retry-after"],
                text,
              );
              accepted = deletionOutcome.kind === "complete";
            } else {
              uploadOutcome = classifyUploadResponse(
                response.statusCode,
                response.headers["cache-control"],
                response.headers["retry-after"],
                text,
                batch!.id,
                batch!.sha256,
              );
              accepted = uploadOutcome.kind === "accepted";
            }
          } finally {
            connection.close();
          }
        } catch {
          /* The immutable batch and identity remain available for retry. */
        }
        check();
        await this.#state(false, (state) => {
          if (!state || state.generation !== job.generation) return;
          if (deleting) {
            if (deletionOutcome.kind === "complete") {
              state.failures = 0;
              state.identity = null;
              state.deleting = false;
              if (state.profile) {
                state.profile.enabled = false;
                state.profile.profileId = null;
                state.profile.confirmed = true;
              }
              if (state.publicUsage) {
                state.publicUsage.enabled = false;
                state.publicUsage.confirmed = true;
              }
              if (state.history) {
                state.history.enabled = false;
                state.history.confirmed = true;
              }
              state.nextAttempt =
                timestamp + (state.batches.length || Object.keys(state.open).length ? 60_000 : DAY);
            } else if (deletionOutcome.kind === "pending") {
              state.failures = 0;
              state.nextAttempt =
                timestamp + Math.max(60_000, deletionOutcome.retryAfterMs ?? 60_000);
            } else {
              applyFailureDelay(state, timestamp, deletionOutcome.retryAfterMs);
            }
          } else if (uploadOutcome.kind === "accepted") {
            state.failures = 0;
            state.batches = state.batches.filter((pending) => pending.id !== batch!.id);
            state.identity!.lastAcceptedAt = timestamp;
            state.nextAttempt =
              timestamp + (state.batches.length || Object.keys(state.open).length ? 60_000 : DAY);
          } else if (uploadOutcome.kind === "drop_batch") {
            if (state.batches[0]?.id === batch!.id) {
              const [droppedBatch] = state.batches.splice(0, 1);
              state.dropped += batchRowCount(droppedBatch.body);
              state.failures = 0;
              state.job = null;
              state.nextAttempt = 0;
            }
          } else {
            applyFailureDelay(state, timestamp, uploadOutcome.retryAfterMs);
          }
        });
        return accepted;
      },
      false,
    ).finally(() => {
      this.#worker = false;
    });
  }
}

/**
 * @internal
 * Internal read-only inspection of the personal (non-CI) reporting state
 * directory, even when CI environment variables are set. Never exported
 * publicly or used for CI reporting collection.
 */
export async function inspectPersonalStatus(options: ClientOptions, waitMs = 0): Promise<Status> {
  if (
    !options ||
    typeof options.stateRoot !== "string" ||
    !isAbsolute(options.stateRoot) ||
    !Object.hasOwn(definitions, options.tool) ||
    typeof options.version !== "string" ||
    options.version.length > 128 ||
    !new RegExp(schema.$defs.row.properties.tool_version.pattern).test(options.version)
  )
    fail("Configuration");
  const origin = endpoint(options.origin, true).origin;
  const resolved = resolvePolicy(options.policy);
  const policy = {
    ...resolved,
    offline: true,
    ci: false,
    isolatedCiState: false,
    ciRevision: undefined,
  };
  const scope = `${origin}\n${options.tool}\nlocal`;
  const metricScope = hash(canonical(definitions[options.tool]));
  const dir = join(options.stateRoot, hash(origin), options.tool, "node-events-v1");
  const toStatus = (state: State): Status => {
    const id = state.identity;
    const at = now();
    const collectOptIn =
      !reportingVeto(policy) &&
      !state.disabled &&
      !state.deleting &&
      state.optIn === true &&
      state.optInScope === metricScope &&
      id !== null &&
      at - Math.min(Math.max(id.consentedAt, id.lastAcceptedAt), at) < 90 * DAY;
    return {
      ...(state.onlineServicesV1 && { onlineServices: { ...state.onlineServicesV1 } }),
      decision: state.optIn === null ? "undecided" : state.optIn ? "granted" : "declined",
      optIn: state.optIn === true,
      collectOptIn,
      disabled: state.disabled,
      deletionPending: state.deleting,
      openDimensions: Object.keys(state.open).length,
      queuedBatches: state.batches.length,
      dropped: state.dropped,
    };
  };
  if (!(await directory(dir, false))) return toStatus(empty(scope));
  const release = await lockWithin(statePath(dir), waitMs);
  try {
    const stored = await load(statePath(dir), scope, options.tool, metricScope);
    const state = stored ?? empty(scope);
    prune(state, now());
    return toStatus(state);
  } finally {
    await release();
  }
}
