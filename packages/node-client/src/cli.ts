import catalog from "../../../contracts/event-catalog.json" with { type: "json" };
import type { EventCatalog } from "../../../src/telemetry/events.ts";
import { lstat, realpath } from "node:fs/promises";
import { basename, dirname, isAbsolute, join, normalize, relative, sep } from "node:path";
import {
  Client,
  inspectClientStatusReadOnly,
  inspectPersonalStatus,
  observedFlushDue,
} from "./client.ts";
import { CI_CONSENT_REVISION, reportingVeto, resolvePolicy } from "./policy.ts";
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
import { UpdateClient, UpdateError, type Update, type UpdateMode } from "./update.ts";

export interface CliClientOptions extends ClientOptions {
  invocation: {
    metric: string;
    /** Host command categories mapped to the registered metric dimensions. */
    categories: Readonly<Record<string, Dimensions>>;
  };
  updates?: {
    cacheRoot: string;
    distribution: string;
    channel?: string;
    mode: UpdateMode;
    serviceMetrics?: boolean;
  };
}
export interface CliStatus {
  reporting: Status;
  history: AdditionalPermissionStatus;
  publicUsage: AdditionalPermissionStatus;
  profile: ProfilePermissionStatus;
}
export type AdvisoryResult<T> =
  | { ok: true; value: T }
  | { ok: false; error: TrackingError | UpdateError };
export type InvocationRecorded = Recorded | "alreadyRecorded" | "completed";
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

export interface ServiceStatisticsPolicyOptions {
  hostTelemetryDisabled?: boolean;
  hostServiceMetricsDisabled?: boolean;
  personalStatus?: Pick<Status, "decision" | "disabled" | "collectOptIn" | "deletionPending">;
  activeStatus?: Pick<Status, "decision" | "disabled" | "collectOptIn" | "deletionPending">;
  stateUnavailable?: boolean;
  legacyBlocksServiceStatistics?: boolean;
  legacyBlocksRepositoryDevice?: boolean;
  env?: Readonly<Record<string, string | undefined>>;
}

export interface ServiceStatisticsEvaluation {
  serviceStatisticsAllowed: boolean;
  repositoryDeviceStatisticsAllowed: boolean;
}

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
  const serviceStatisticsAllowed =
    options.stateUnavailable !== true &&
    !doNotTrack &&
    (telemetryEnv === undefined || telemetryEnv === "on") &&
    options.hostTelemetryDisabled !== true &&
    options.hostServiceMetricsDisabled !== true &&
    !sharedServiceDisabled &&
    !personalDisabled &&
    !activeDisabled &&
    options.legacyBlocksServiceStatistics !== true;

  const decision =
    options.personalStatus && options.personalStatus.decision !== "undecided"
      ? options.personalStatus.decision
      : (options.activeStatus?.decision ?? options.personalStatus?.decision ?? "undecided");
  const collectOptIn =
    options.personalStatus?.collectOptIn === true || options.activeStatus?.collectOptIn === true;
  const deletionPending =
    options.personalStatus?.deletionPending === true ||
    options.activeStatus?.deletionPending === true;

  const repositoryDeviceStatisticsAllowed =
    serviceStatisticsAllowed &&
    decision === "undecided" &&
    !collectOptIn &&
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

export interface HostedReportingOptions {
  tool: string;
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

/** Optional one-command lifecycle. No implicit observation, dialog, or process hooks. */
export class CliClient {
  readonly reporting: Client;
  readonly updates?: UpdateClient;
  #metric: string;
  #categories: Readonly<Record<string, Dimensions>>;
  #mode: UpdateMode;
  #reportingVeto: boolean;
  #options: CliClientOptions;
  #policy: ReturnType<typeof resolvePolicy>;
  #genericUpdates?: UpdateClient;
  #controller = new AbortController();
  #record?: Promise<AdvisoryResult<InvocationRecorded>>;
  #check?: Promise<AdvisoryResult<Update | undefined>>;
  #completion?: Promise<CliCompletion>;
  #closed = false;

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
      this.updates = new UpdateClient({
        ...updateOptions,
        serviceMetrics: options.updates.serviceMetrics !== false && !this.#policyVetoesStatistics(),
      });
      // Same cache and cadence; used when saved state vetoes service statistics.
      this.#genericUpdates = new UpdateClient({ ...updateOptions, serviceMetrics: false });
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
   * `disabled` veto, before each update request. Fails closed on unreadable state. */
  async #serviceStatisticsAllowed(): Promise<boolean> {
    const policy = this.#policy;
    const options = this.#options;
    const vetoes = {
      hostTelemetryDisabled: this.#policyVetoesStatistics(),
      hostServiceMetricsDisabled: options.updates?.serviceMetrics === false,
    };
    try {
      const isolated = policy.ci === true && policy.isolatedCiState === true;
      // An isolated CI client's root holds CI state; personal state then lives
      // at the SDK default location, as with the hosted telemetry command.
      const personalRoot = isolated ? defaultReportingStateRoot(options.tool) : options.stateRoot;
      const personalStatus = personalRoot
        ? await inspectPersonalStatus({ ...options, stateRoot: personalRoot })
        : undefined;
      const activeStatus = isolated ? await inspectClientStatusReadOnly(this.reporting) : undefined;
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
        await this.reporting.status();
        return "suppressed";
      }
      return this.reporting.record(this.#metric, this.#categories[category]);
    });
    return this.#record;
  }
  /** Host decides output eligibility and when to start. No detached update work. */
  checkForUpdates(
    options: { signal?: AbortSignal } = {},
  ): Promise<AdvisoryResult<Update | undefined>> {
    if (this.#closed) return Promise.resolve({ ok: false, error: new UpdateError("Cancelled") });
    if (this.#check) return this.#check;
    const signal = options.signal
      ? AbortSignal.any([options.signal, this.#controller.signal])
      : this.#controller.signal;
    this.#check = this.#advisory(async () => {
      if (!this.updates) return undefined;
      const updates =
        this.#mode !== "enabled" || (await this.#serviceStatisticsAllowed())
          ? this.updates
          : this.#genericUpdates!;
      return updates.check(this.#mode, { signal });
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
  async status(): Promise<CliStatus> {
    return {
      reporting: await this.reporting.status(),
      history: await this.reporting.historyStatus(),
      publicUsage: await this.reporting.publicUsageStatus(),
      profile: await this.reporting.profileStatus(),
    };
  }
  preview(): ReturnType<Client["preview"]> {
    return this.reporting.preview();
  }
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
  async withdrawReporting(): Promise<CliStatus> {
    await this.reporting.setOptIn(false);
    await this.#syncWithdrawals();
    return this.status();
  }
  async disableReporting(): Promise<CliStatus> {
    await this.reporting.setDisabled(true);
    await this.#syncWithdrawals();
    return this.status();
  }
  async #syncWithdrawals(): Promise<void> {
    if ((await this.reporting.publicUsageStatus()).pending)
      await this.reporting.syncPublicUsagePermission();
    if ((await this.reporting.historyStatus()).pending)
      await this.reporting.syncHistoryPermission();
    if ((await this.reporting.profileStatus()).pending) await this.reporting.syncProfileLinking();
  }
  /** Persist deletion before handoff. Inspect status later for the server acknowledgement. */
  async deleteReporting(): Promise<{
    deletion: "pending" | "noIdentity";
    handedOff: boolean;
    status: CliStatus;
  }> {
    await this.reporting.delete();
    // Capture before launching: the worker may immediately own the state lock,
    // or finish deletion. This result describes the persisted request, not delivery.
    const status = await this.status();
    const pending = status.reporting.deletionPending;
    const handedOff = await this.reporting.flushInBackground();
    return { deletion: pending ? "pending" : "noIdentity", handedOff, status };
  }
}
