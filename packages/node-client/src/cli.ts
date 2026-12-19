import catalog from "../../../contracts/event-catalog.json" with { type: "json" };
import type { EventCatalog } from "../../../src/telemetry/events.ts";
import { lstat, realpath } from "node:fs/promises";
import { basename, dirname, isAbsolute, join, normalize, relative, sep } from "node:path";
import {
  Client,
  inspectClientStatusReadOnly,
  inspectPersonalStatus,
  observedFlushDue,
  observedStatus,
  observeVetoedInvocation,
} from "./client.ts";
import { CI_CONSENT_REVISION, isCiEnvironment, reportingVeto, resolvePolicy } from "./policy.ts";
import { HOSTED_REPORTING_ORIGIN } from "./permissions.ts";
import {
  fail,
  TrackingError,
  type AdditionalPermissionStatus,
  type ClientOptions,
  type Dimensions,
  type PermissionOutcome,
  type ProfilePermissionStatus,
  type Recorded,
  type Status,
} from "./types.ts";
import {
  gateOnlineServices,
  gateServiceStatistics,
  UpdateClient,
  UpdateError,
  type Update,
  type UpdateMode,
} from "./update.ts";

/** Configuration for `CliClient`, combining reporting options with command invocation mapping and optional update checks. */
export interface CliClientOptions extends ClientOptions {
  /** Mapping from host command categories to a registered counter metric and its dimensions. */
  invocation: {
    /** Registered metric identifier recorded by `CliClient.recordInvocation`. */
    metric: string;
    /** Host command categories mapped to the registered metric dimensions. */
    categories: Readonly<Record<string, Dimensions>>;
  };
  /** Optional advisory update-check configuration. */
  updates?: {
    /** Absolute private update cache root directory. */
    cacheRoot: string;
    /** Installation distribution slug (for example `"npm"` or `"github"`). */
    distribution: string;
    /** Release channel slug (defaults to `"stable"`). */
    channel?: string;
    /** Explicit host update policy (`"enabled"`, `"disabled"`, or `"offline"`). */
    mode: UpdateMode;
    /** Allow aggregate service statistics on functional version requests. */
    serviceMetrics?: boolean;
  };
}

/** Combined local status snapshot for core usage reporting and all optional additional permissions. */
export interface CliStatus {
  /** Core usage-reporting status. */
  reporting: Status;
  /** Optional 24-month monthly summary retention status. */
  history: AdditionalPermissionStatus;
  /** Optional public monthly usage totals status. */
  publicUsage: AdditionalPermissionStatus;
  /** Optional local cross-tool profile linking status. */
  profile: ProfilePermissionStatus;
}

/** Non-throwing result wrapper returned by advisory CLI lifecycle operations. */
export type AdvisoryResult<T> =
  | { ok: true; value: T }
  | { ok: false; error: TrackingError | UpdateError };

/** Outcome of `CliClient.recordInvocation`, including idempotency and lifecycle states. */
export type InvocationRecorded = Recorded | "alreadyRecorded" | "completed";

/** Result returned by `CliClient.complete()` after cancelling updates and attempting background handoff. */
export interface CliCompletion {
  /** Local worker handoff only; true never claims delivery or deletion acknowledgement. */
  reporting: AdvisoryResult<boolean>;
}

function absoluteCleanEnv(
  env: Readonly<Record<string, string | undefined>>,
  key: string,
  platform: string,
): string | undefined {
  const value = env[key];
  if (!value || !isAbsolute(value)) return undefined;
  const parts = value.split(platform === "win32" ? /[\\/]/ : "/");
  if (parts.includes("..")) return undefined;
  return value;
}

/** Choose the platform's per-tool state location without creating files.
 *  Honors `APP_TRACKING_STATE_DIR` and explicit `XDG_STATE_HOME` overrides. */
export function defaultReportingStateRoot(
  tool: string,
  env: Readonly<Record<string, string | undefined>> = process.env,
  platform: string = process.platform,
): string | undefined {
  if (typeof tool !== "string" || !/^[a-z][a-z0-9_.-]{0,63}$/.test(tool)) return;
  const explicit = absoluteCleanEnv(env, "APP_TRACKING_STATE_DIR", platform);
  if (explicit) return explicit;
  const home = absoluteCleanEnv(env, "HOME", platform);
  const root =
    platform === "win32"
      ? absoluteCleanEnv(env, "LOCALAPPDATA", platform)
      : platform === "darwin"
        ? (absoluteCleanEnv(env, "XDG_STATE_HOME", platform) ??
          (home && join(home, "Library", "Application Support")))
        : (absoluteCleanEnv(env, "XDG_STATE_HOME", platform) ??
          (home && join(home, ".local", "state")));
  return root ? join(root, tool, "app-tracking") : undefined;
}

/** Choose the platform's shared v2 profile root without creating files. */
export function defaultSharedProfileRoot(
  env: Readonly<Record<string, string | undefined>> = process.env,
  platform: string = process.platform,
): string | undefined {
  const home = absoluteCleanEnv(env, "HOME", platform);
  const root =
    platform === "win32"
      ? absoluteCleanEnv(env, "LOCALAPPDATA", platform)
      : platform === "darwin"
        ? (absoluteCleanEnv(env, "XDG_STATE_HOME", platform) ??
          (home && join(home, "Library", "Application Support")))
        : (absoluteCleanEnv(env, "XDG_STATE_HOME", platform) ??
          (home && join(home, ".local", "state")));
  return root ? join(root, "sebastian-software", "app-tracking") : undefined;
}

/** Choose the platform's per-tool update cache root without creating files. */
export function defaultCacheRoot(
  tool: string,
  env: Readonly<Record<string, string | undefined>> = process.env,
  platform: string = process.platform,
): string | undefined {
  if (typeof tool !== "string" || !/^[a-z][a-z0-9_.-]{0,63}$/.test(tool)) return;
  const home = absoluteCleanEnv(env, "HOME", platform);
  const root =
    platform === "win32"
      ? absoluteCleanEnv(env, "LOCALAPPDATA", platform)
      : platform === "darwin"
        ? (absoluteCleanEnv(env, "XDG_CACHE_HOME", platform) ??
          (home && join(home, "Library", "Caches")))
        : (absoluteCleanEnv(env, "XDG_CACHE_HOME", platform) ?? (home && join(home, ".cache")));
  return root ? join(root, tool) : undefined;
}

/** Inputs evaluated by `serviceStatisticsPolicy` to determine update-request statistics eligibility. */
export interface ServiceStatisticsPolicyOptions {
  /** Host-level telemetry opt-out flag. */
  hostTelemetryDisabled?: boolean;
  /** Host-level service-statistics opt-out flag. */
  hostServiceMetricsDisabled?: boolean;
  /** Saved personal reporting status; a personal `disabled` veto suppresses service statistics everywhere. */
  personalStatus?: Pick<
    Status,
    "decision" | "disabled" | "collectOptIn" | "deletionPending" | "onlineServices"
  >;
  /** Saved status of the active (personal or CI) reporting client. */
  activeStatus?: Pick<
    Status,
    "decision" | "disabled" | "collectOptIn" | "deletionPending" | "onlineServices"
  >;
  /** Set `true` when saved reporting state could not be inspected safely (fails closed). */
  stateUnavailable?: boolean;
  /** Set `true` when a legacy v1 telemetry store vetoes service statistics. */
  legacyBlocksServiceStatistics?: boolean;
  /** Set `true` when a legacy v1 telemetry store vetoes repository–device pair statistics. */
  legacyBlocksRepositoryDevice?: boolean;
  /** Optional environment map override (defaults to `process.env`). */
  env?: Readonly<Record<string, string | undefined>>;
}

/** Effective eligibility flags returned by `serviceStatisticsPolicy`. */
export interface ServiceStatisticsEvaluation {
  /** Whether functional update requests may include aggregate service statistics. */
  serviceStatisticsAllowed: boolean;
  /** Whether functional update requests may include repository–device pair statistics. */
  repositoryDeviceStatisticsAllowed: boolean;
}

/** Return `true` when an environment flag string is explicitly disabled (`"0"`, `"false"`, `"off"`, `"no"`, or `"disabled"`). */
export function envFlagDisabled(value: string | undefined): boolean {
  if (value === undefined) return false;
  return ["0", "false", "off", "no", "disabled"].includes(value.trim().toLowerCase());
}

/** Centralize service-statistics and repository–device eligibility rules. */
export function serviceStatisticsPolicy(
  options: ServiceStatisticsPolicyOptions = {},
): ServiceStatisticsEvaluation {
  const env = options.env ?? process.env;
  const dntRaw = env.DO_NOT_TRACK?.trim().toLowerCase();
  const doNotTrack = dntRaw !== undefined && dntRaw !== "" && dntRaw !== "0" && dntRaw !== "false";
  const telemetryEnv = env.APP_TRACKING_TELEMETRY;
  const sharedServiceDisabled = envFlagDisabled(env.APP_TRACKING_SERVICE_STATISTICS);

  const personalDisabled = options.personalStatus?.disabled === true;
  const activeDisabled = options.activeStatus?.disabled === true;
  const selected = options.personalStatus?.onlineServices ?? options.activeStatus?.onlineServices;
  const serviceStatisticsAllowed =
    (!selected || (selected.updates && selected.statistics)) &&
    options.stateUnavailable !== true &&
    !doNotTrack &&
    (telemetryEnv === undefined || telemetryEnv === "on") &&
    options.hostTelemetryDisabled !== true &&
    options.hostServiceMetricsDisabled !== true &&
    !sharedServiceDisabled &&
    !personalDisabled &&
    !activeDisabled &&
    options.legacyBlocksServiceStatistics !== true;

  const deletionPending =
    options.personalStatus?.deletionPending === true ||
    options.activeStatus?.deletionPending === true;

  const repositoryDeviceStatisticsAllowed =
    serviceStatisticsAllowed &&
    selected?.repositoryDevice === true &&
    !isCiEnvironment(env) &&
    !deletionPending &&
    options.legacyBlocksRepositoryDevice !== true;

  return { serviceStatisticsAllowed, repositoryDeviceStatisticsAllowed };
}

function checkedPath(path: string): string {
  if (!isAbsolute(path) || path.split(process.platform === "win32" ? /[\\/]/ : "/").includes(".."))
    fail("Configuration");
  const normalized = normalize(path);
  return join(dirname(normalized), basename(normalized));
}

async function canonicalPrefix(path: string): Promise<string> {
  path = checkedPath(path);
  try {
    return await realpath(path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT" || dirname(path) === path) fail("State");
    // An unresolved symlink has an uncertain future destination.
    if (
      await lstat(path).then(
        () => true,
        () => false,
      )
    )
      fail("State");
    return join(await canonicalPrefix(dirname(path)), basename(path));
  }
}

/** Validate an existing job-private CI state root, separate from the personal tree. */
export async function validateCiStateRoot(root: string, personal?: string): Promise<string> {
  root = checkedPath(root);
  let canonical: string;
  try {
    const stat = await lstat(root);
    if (
      !stat.isDirectory() ||
      (process.geteuid && ((stat.mode & 0o077) !== 0 || stat.uid !== process.geteuid()))
    )
      fail("State");
    canonical = await realpath(root);
  } catch {
    fail("State");
  }
  if (personal !== undefined) {
    const home = await canonicalPrefix(personal);
    const contains = (base: string, target: string) => {
      const path = relative(base, target);
      return path !== ".." && !path.startsWith(`..${sep}`) && !isAbsolute(path);
    };
    if (contains(home, canonical) || contains(canonical, home)) fail("Configuration");
  }
  return canonical;
}

/** Configuration for `hostedReportingClient` and `hostedCiReportingClient`. */
export interface HostedReportingOptions {
  /** Require a personal online services choice for managed downloads. */
  onlineServices?: boolean;
  /** Registered tool identifier. */
  tool: string;
  /** Exact running semantic version string. */
  version: string;
  /** Override the service origin, for example for an isolated test. */
  origin?: string;
  /** Absolute private state root. Local contexts can use the SDK default. */
  stateRoot?: string;
  /** Pause network operations while permitting authorized local recording. */
  offline?: boolean;
  /** Allow a terminal dialog when the host explicitly requests one. */
  interaction?: "never" | "terminal";
}

function configuredHosted(
  options: HostedReportingOptions,
  stateRoot: string | undefined,
  isolatedCiState: boolean,
): Client {
  if (!stateRoot || (options.offline !== undefined && typeof options.offline !== "boolean"))
    fail("Configuration");
  return new Client({
    tool: options.tool,
    onlineServices: options.onlineServices,
    version: options.version,
    origin: options.origin ?? HOSTED_REPORTING_ORIGIN,
    stateRoot,
    interaction: isolatedCiState ? "never" : (options.interaction ?? "never"),
    policy: {
      offline: options.offline,
      ci: isolatedCiState,
      ciRevision: isolatedCiState ? CI_CONSENT_REVISION : undefined,
      isolatedCiState,
    },
  });
}

/** Configure a passive hosted client. Ordinary CI clients cannot collect. */
export function hostedReportingClient(options: HostedReportingOptions): Client {
  if (!options) fail("Configuration");
  return configuredHosted(
    options,
    options.stateRoot ?? defaultReportingStateRoot(options.tool),
    false,
  );
}

/**
 * Configure a hosted CI client with an existing private per-job state root.
 * The root must be disjoint from the supplied personal root and SDK default.
 * Construction validates paths. An explicit operator grant is a separate action.
 */
export async function hostedCiReportingClient(
  options: HostedReportingOptions,
  personalStateRoot?: string,
): Promise<Client> {
  const policy = resolvePolicy();
  if (!policy.ci || policy.ciRevision !== CI_CONSENT_REVISION || !options?.stateRoot)
    fail("Configuration");
  const defaultPersonal = defaultReportingStateRoot(options.tool);
  const stateRoot = await validateCiStateRoot(options.stateRoot, defaultPersonal);
  if (personalStateRoot !== undefined) await validateCiStateRoot(stateRoot, personalStateRoot);
  return configuredHosted(options, stateRoot, true);
}

// How long a service-statistics probe waits for a concurrent state lock holder.
const PROBE_LOCK_WAIT_MS = 250;

/** Optional one-command lifecycle. No implicit observation, dialog, or process hooks. */
export class CliClient {
  /** Underlying `Client` instance for reporting and permission controls. */
  readonly reporting: Client;
  /** Optional `UpdateClient` instance when `options.updates` is configured. */
  readonly updates?: UpdateClient;
  #metric: string;
  #categories: Readonly<Record<string, Dimensions>>;
  #mode: UpdateMode;
  #reportingVeto: boolean;
  #options: CliClientOptions;
  #policy: ReturnType<typeof resolvePolicy>;
  #gatedUpdates?: UpdateClient;
  #controller = new AbortController();
  #record?: Promise<AdvisoryResult<InvocationRecorded>>;
  #check?: Promise<AdvisoryResult<Update | undefined>>;
  #completion?: Promise<CliCompletion>;
  #closed = false;

  /** Validate CLI client options, invocation categories, and optional update configuration without disk or network I/O. */
  constructor(options: CliClientOptions) {
    this.reporting = new Client(options);
    const definitions: EventCatalog = catalog.tools;
    const invocation = options.invocation;
    const definition =
      invocation && Object.hasOwn(definitions[options.tool], invocation.metric)
        ? definitions[options.tool][invocation.metric]
        : undefined;
    if (
      !definition ||
      !invocation.categories ||
      typeof invocation.categories !== "object" ||
      Array.isArray(invocation.categories) ||
      Object.keys(invocation.categories).length === 0 ||
      Object.keys(invocation.categories).length > 256
    )
      fail("Configuration");
    const categories: Record<string, Dimensions> = Object.create(null);
    for (const [category, dimensions] of Object.entries(invocation.categories)) {
      if (
        !category ||
        category.length > 64 ||
        !dimensions ||
        typeof dimensions !== "object" ||
        Array.isArray(dimensions) ||
        Object.keys(dimensions).length !== Object.keys(definition.dimensions).length ||
        Object.entries(definition.dimensions).some(
          ([key, values]) => !Object.hasOwn(dimensions, key) || !values.includes(dimensions[key]),
        )
      )
        fail("Configuration");
      categories[category] = Object.freeze({ ...dimensions });
    }
    this.#metric = invocation.metric;
    this.#categories = Object.freeze(categories);
    const policy = resolvePolicy(options.policy);
    this.#options = options;
    this.#policy = policy;
    this.#reportingVeto = reportingVeto(policy);
    if (options.updates && !["enabled", "disabled", "offline"].includes(options.updates.mode))
      fail("Configuration");
    if (
      options.updates?.serviceMetrics !== undefined &&
      typeof options.updates.serviceMetrics !== "boolean"
    )
      fail("Configuration");
    this.#mode = policy.offline ? "offline" : (options.updates?.mode ?? "disabled");
    if (options.updates) {
      const updateOptions = {
        origin: options.origin,
        tool: options.tool,
        version: options.version,
        cacheRoot: options.updates.cacheRoot,
        distribution: options.updates.distribution,
        channel: options.updates.channel,
      };
      const serviceMetrics =
        options.updates.serviceMetrics !== false && !this.#policyVetoesStatistics();
      this.updates = new UpdateClient({ ...updateOptions, serviceMetrics });
      if (options.onlineServices) {
        // Both entry points must check the current grant even for cached notices.
        this.#gatedUpdates = this.updates;
        const gate = async () => {
          const status = await inspectClientStatusReadOnly(this.reporting, true);
          const stats = serviceStatisticsPolicy({
            personalStatus: status,
            hostTelemetryDisabled: this.#policyVetoesStatistics(),
            hostServiceMetricsDisabled: options.updates?.serviceMetrics === false,
          });
          return {
            updates:
              !policy.ci &&
              !policy.offline &&
              !status.deletionPending &&
              status.onlineServices?.updates === true,
            statistics: stats.serviceStatisticsAllowed,
            repositoryDevice: stats.repositoryDeviceStatisticsAllowed,
          };
        };
        gateOnlineServices(this.updates, gate);
      } else {
        // The independent client stays host-controlled. Only due CLI checks read state.
        this.#gatedUpdates = new UpdateClient({ ...updateOptions, serviceMetrics });
        gateServiceStatistics(this.#gatedUpdates, () => this.#serviceStatisticsAllowed());
      }
    }
  }
  #policyVetoesStatistics(): boolean {
    const policy = this.#policy;
    return !!(
      policy.doNotTrack ||
      policy.hostDisabled ||
      (policy.telemetry !== undefined && policy.telemetry !== "on")
    );
  }
  /** Apply the shared service-statistics policy, including the saved personal
   * `disabled` veto, before a due update request. Fails closed on unreadable state. */
  async #serviceStatisticsAllowed(): Promise<boolean> {
    const policy = this.#policy;
    const options = this.#options;
    const vetoes = {
      hostTelemetryDisabled: this.#policyVetoesStatistics(),
      hostServiceMetricsDisabled: options.updates?.serviceMetrics === false,
    };
    // Saved state cannot re-enable statistics that a host or environment veto blocks.
    if (!serviceStatisticsPolicy(vetoes).serviceStatisticsAllowed) return false;
    try {
      // Like Rust's `CliClient::service_statistics_policy`, reuse the status that
      // `recordInvocation` already read instead of contending for the state lock.
      const recorded = this.#record ? await this.#record : undefined;
      const observed = recorded?.ok ? observedStatus.get(this.reporting) : undefined;
      const isolated = policy.ci === true && policy.isolatedCiState === true;
      // An isolated CI client's root holds CI state; personal state then lives
      // at the SDK default location, as with the hosted telemetry command.
      const personalRoot = isolated ? defaultReportingStateRoot(options.tool) : options.stateRoot;
      // Outside CI the reporting client reads personal state itself. Without an
      // observation, read it through that client's queue, so a later
      // `recordInvocation` waits for this read instead of failing with `Busy`,
      // and wait briefly for writers in other processes. In CI the reporting
      // client reads CI state, and the personal veto needs its own lookup.
      const personalStatus = policy.ci
        ? personalRoot
          ? await inspectPersonalStatus({ ...options, stateRoot: personalRoot }, PROBE_LOCK_WAIT_MS)
          : undefined
        : (observed ?? (await inspectClientStatusReadOnly(this.reporting, true)));
      const activeStatus = isolated
        ? (observed ?? (await inspectClientStatusReadOnly(this.reporting, true)))
        : undefined;
      return serviceStatisticsPolicy({ ...vetoes, personalStatus, activeStatus })
        .serviceStatisticsAllowed;
    } catch {
      return serviceStatisticsPolicy({ ...vetoes, stateUnavailable: true })
        .serviceStatisticsAllowed;
    }
  }
  /** Call once where real work starts. Repeated wrapper/watch calls cannot count twice. */
  recordInvocation(category: string): Promise<AdvisoryResult<InvocationRecorded>> {
    if (!Object.hasOwn(this.#categories, category)) fail("Configuration");
    if (this.#closed) return Promise.resolve({ ok: true, value: "completed" });
    if (this.#record) return Promise.resolve({ ok: true, value: "alreadyRecorded" });
    this.#record = this.#advisory(async () => {
      if (this.#reportingVeto) {
        // Like Rust's `inspect()`: discards and saves unsent usage, and
        // `complete()` then flushes only a due pending deletion.
        await observeVetoedInvocation(this.reporting);
        return "suppressed";
      }
      return this.reporting.record(this.#metric, this.#categories[category]);
    });
    return this.#record;
  }
  /** Host decides output eligibility and when to start. No detached update work. */
  checkForUpdates(
    options: {
      /** Lazy Git discovery for a managed check with an explicit repository-device grant. */
      repositoryOrigin?: () => string | null | undefined | Promise<string | null | undefined>;
      /** Optional `AbortSignal` to cancel the update check before `complete()`. */
      signal?: AbortSignal;
    } = {},
  ): Promise<AdvisoryResult<Update | undefined>> {
    if (this.#closed) return Promise.resolve({ ok: false, error: new UpdateError("Cancelled") });
    if (this.#check) return this.#check;
    const signal = options.signal
      ? AbortSignal.any([options.signal, this.#controller.signal])
      : this.#controller.signal;
    this.#check = this.#advisory(async () => {
      if (!this.#gatedUpdates) return undefined;
      return this.#gatedUpdates.check(this.#mode, {
        signal,
        repositoryOrigin: this.#options.onlineServices ? options.repositoryOrigin : undefined,
      });
    });
    return this.#check;
  }
  /** Call in finally for success, failure, or interruption. Cancels updates and joins local work. */
  complete(): Promise<CliCompletion> {
    if (this.#completion) return this.#completion;
    this.#closed = true;
    this.#controller.abort();
    this.#completion = (async () => {
      await this.#check;
      const recorded = await this.#record;
      if (recorded?.ok && observedFlushDue.get(this.reporting) === false) {
        return { reporting: { ok: true, value: false } };
      }
      return { reporting: await this.#advisory(() => this.reporting.flushInBackground()) };
    })();
    return this.#completion;
  }
  /** Finish the CLI lifecycle by delegating to `complete()`. */
  async [Symbol.asyncDispose](): Promise<void> {
    await this.complete();
  }
  async #advisory<T>(operation: () => Promise<T>): Promise<AdvisoryResult<T>> {
    try {
      return { ok: true, value: await operation() };
    } catch (e) {
      return {
        ok: false,
        error:
          e instanceof TrackingError || e instanceof UpdateError ? e : new TrackingError("State"),
      };
    }
  }
  /** Inspect combined local status for reporting, monthly history, public usage, and profile linking without network I/O. */
  async status(): Promise<CliStatus> {
    return {
      reporting: await this.reporting.status(),
      history: await this.reporting.historyStatus(),
      publicUsage: await this.reporting.publicUsageStatus(),
      profile: await this.reporting.profileStatus(),
    };
  }
  /** Preview locally queued unsent usage payloads without reporting credentials. */
  preview(): ReturnType<Client["preview"]> {
    return this.reporting.preview();
  }
  /** Prompt for opt-in reporting consent once, or use the progressive reminder schedule when `reminder` is `true`. */
  requestReportingOptIn(reason: string, reminder = false): Promise<PermissionOutcome> {
    if (typeof reminder !== "boolean") fail("Configuration");
    return reminder
      ? this.reporting.requestOptInReminder(reason)
      : this.reporting.requestOptIn(reason);
  }
  /** Use from an explicit settings command when a user wants to reconsider. */
  requestReportingOptInInSettings(reason: string): Promise<PermissionOutcome> {
    return this.reporting.requestOptInInSettings(reason);
  }
  /** Apply an explicit operator grant after configuring a validated per-job directory. */
  async enableCiReporting(choice: { consent: "informed" }): Promise<CliStatus> {
    await this.reporting.enableCiReporting(choice);
    return this.status();
  }
  /** The host must disclose purpose/data/privacy and obtain an explicit informed choice. */
  async enableReporting(choice: { consent: "informed" }): Promise<CliStatus> {
    if (choice?.consent !== "informed") fail("Configuration");
    await this.reporting.setOptIn(true);
    await this.reporting.setDisabled(false);
    return this.status();
  }
  /** Withdraw opt-in reporting consent locally, discard unsent data, and best-effort sync pending additional-permission withdrawals. */
  async withdrawReporting(): Promise<CliStatus> {
    await this.reporting.setOptIn(false);
    await this.#syncWithdrawals();
    return this.status();
  }
  /** Disable reporting in saved local state, discard unsent data, and best-effort sync pending additional-permission withdrawals. */
  async disableReporting(): Promise<CliStatus> {
    await this.reporting.setDisabled(true);
    await this.#syncWithdrawals();
    return this.status();
  }
  /** Best effort, like Rust: the local change already succeeded, and pending
   * withdrawals stay queued for `telemetry sync` when a step fails. */
  async #syncWithdrawals(): Promise<void> {
    if (this.#policy.offline) return;
    const attempt = async (
      pending: () => Promise<{ pending: boolean }>,
      sync: () => Promise<unknown>,
    ) => {
      try {
        if ((await pending()).pending) await sync();
      } catch {
        /* Keep the withdrawal pending. */
      }
    };
    await attempt(
      () => this.reporting.publicUsageStatus(),
      () => this.reporting.syncPublicUsagePermission(),
    );
    await attempt(
      () => this.reporting.historyStatus(),
      () => this.reporting.syncHistoryPermission(),
    );
    if (!this.#policy.ci && this.#options.sharedProfileRoot)
      await attempt(
        () => this.reporting.profileStatus(),
        () => this.reporting.syncProfileLinking(),
      );
  }
  /** Persist deletion before handoff. Inspect status later for the server acknowledgement.
   * A failed handoff does not reject: the deletion stays saved and a later
   * `complete()` or `telemetry sync` retries it. */
  async deleteReporting(): Promise<{
    deletion: "pending" | "noIdentity";
    /** Whether a background worker took the request. `false` with `handoffError` when the handoff failed. */
    handedOff: boolean;
    /** Why the local worker handoff failed, such as `Background` or `Busy`. */
    handoffError?: TrackingError;
    status: CliStatus;
  }> {
    await this.reporting.delete();
    // Capture before launching: the worker may immediately own the state lock,
    // or finish deletion. This result describes the persisted request, not delivery.
    const status = await this.status();
    const deletion = status.reporting.deletionPending ? "pending" : "noIdentity";
    try {
      return { deletion, handedOff: await this.reporting.flushInBackground(), status };
    } catch (error) {
      const handoffError = error instanceof TrackingError ? error : new TrackingError("State");
      return { deletion, handedOff: false, handoffError, status };
    }
  }
}
