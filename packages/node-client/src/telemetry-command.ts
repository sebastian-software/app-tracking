import messages from "../../../contracts/telemetry-command-messages.json" with { type: "json" };
import {
  Client,
  inspectClientPreviewReadOnly,
  inspectClientStatusReadOnly,
  inspectEnableBlock,
  inspectPersonalStatus,
  inspectStatusWithBlock,
  inspectUsageBlock,
  personalStateClient,
} from "./client.ts";
import {
  defaultReportingStateRoot,
  defaultSharedProfileRoot,
  envFlagDisabled,
  serviceStatisticsPolicy,
  validateCiStateRoot,
} from "./cli.ts";
import {
  HISTORY_NOTICE,
  HOSTED_REPORTING_NOTICE,
  HOSTED_REPORTING_ORIGIN,
  PROFILE_NOTICE,
  PUBLIC_USAGE_NOTICE,
  hostedReportingReminderMessage,
} from "./permissions.ts";
import { CI_CONSENT_REVISION, isCiEnvironment, resolvePolicy } from "./policy.ts";
import {
  fail,
  TrackingError,
  type AdditionalPermissionStatus,
  type ClientOptions,
  type ErrorCode,
  type PermissionOutcome,
  type ProfilePermissionStatus,
  type Status,
  type UsageBlock,
} from "./types.ts";

/** Configuration for a Node.js CLI integrating with the hosted Sebastian Software reporting service and shared `telemetry` command tree. */
export interface HostedCliConfig {
  /** Require per-tool choices for managed online services. */
  onlineServices?: boolean;
  /** Registered tool ID (e.g. "dalo", "palamedes", "ardo"). */
  tool: string;
  /** Running semantic version. */
  version: string;
  /** Command prefix shown in disclosures and guidance (e.g. "dalo telemetry"). */
  commandName: string;
  /** Short product purpose shown alongside the hosted privacy disclosure. */
  purpose: string;
  /** Optional custom service origin (defaults to HOSTED_REPORTING_ORIGIN). */
  origin?: string;
  /** Optional custom personal state root (defaults to defaultReportingStateRoot(tool)). */
  stateRoot?: string;
  /** Optional custom shared v2 profile root (defaults to defaultSharedProfileRoot()). */
  sharedProfileRoot?: string;
  /** Optional host env var name disabling telemetry. */
  telemetryEnvVar?: string;
  /** Optional host env var name disabling service statistics. */
  serviceMetricsEnvVar?: string;
  /** Optional host env var name supplying the isolated CI state directory. */
  ciStateDirEnvVar?: string;
  /** Pause all networking while keeping local inspection and recording. */
  offline?: boolean;
  /** Host-level analytics opt-out flag. */
  hostTelemetryDisabled?: boolean;
  /** Host-level service-statistics opt-out flag. */
  hostServiceMetricsDisabled?: boolean;
  /** Allow interactive terminal prompts where applicable (defaults to true). */
  interactive?: boolean;
}

/** Structured status snapshot returned by `telemetry status` and mutating actions. */
export interface TelemetryStatusSnapshot {
  /** Registered tool identifier. */
  tool: string;
  /** Whether the command ran in a detected CI environment. */
  ci: boolean;
  /** Core usage-reporting status for the active (personal or CI) client. */
  usage: Status;
  /** Status of optional 24-month monthly summary retention. */
  history: AdditionalPermissionStatus;
  /** Status of optional public monthly usage totals. */
  publication: AdditionalPermissionStatus;
  /** Status of optional local cross-tool profile linking. */
  profile: ProfilePermissionStatus;
  /** Whether a shared-profile reset is queued locally and awaiting server confirmation. */
  profileResetPending: boolean;
  /** Why usage reporting is not collecting, or `null` while it collects. */
  blockedBy: UsageBlock | null;
  /** Whether functional update-request service statistics are currently allowed. */
  serviceStatisticsAllowed: boolean;
  /** Whether repository–device pair statistics are currently allowed. */
  repositoryDeviceStatisticsAllowed: boolean;
}

/** Options controlling output rendering and side effects for `runTelemetryCommand`. */
export interface TelemetryCommandOptions {
  /** Render JSON output instead of human-readable text (equivalent to `--json`). */
  json?: boolean;
  /** Describe planned mutating actions without writing state or performing network I/O (equivalent to `--dry-run`). */
  dryRun?: boolean;
}

/** Rendered output and structured payload returned by `runTelemetryCommand`. */
export interface TelemetryCommandResult {
  /** Rendered stdout text. With `--json`, it uses the snake_case keys of `contracts/telemetry-command.json`, identical to Rust. */
  output: string;
  /** Structured result with TypeScript (camelCase) field names for programmatic use. */
  json?: unknown;
}

function hostTelemetryVetoed(config: HostedCliConfig): boolean {
  return (
    config.hostTelemetryDisabled === true ||
    (config.telemetryEnvVar !== undefined && envFlagDisabled(process.env[config.telemetryEnvVar]))
  );
}

function hostServiceMetricsVetoed(config: HostedCliConfig): boolean {
  return (
    config.hostServiceMetricsDisabled === true ||
    (config.serviceMetricsEnvVar !== undefined &&
      envFlagDisabled(process.env[config.serviceMetricsEnvVar]))
  );
}

function personalClient(config: HostedCliConfig, personalStateOnly = false): Client {
  const stateRoot = config.stateRoot ?? defaultReportingStateRoot(config.tool);
  if (!stateRoot) throw usage(messages.errors.state_root);
  const options: ClientOptions = {
    onlineServices: config.onlineServices,
    origin: config.origin ?? HOSTED_REPORTING_ORIGIN,
    stateRoot,
    sharedProfileRoot: config.sharedProfileRoot ?? defaultSharedProfileRoot(),
    tool: config.tool,
    version: config.version,
    interaction: config.interactive === false ? "never" : "terminal",
    policy: {
      offline: config.offline === true,
      hostDisabled: hostTelemetryVetoed(config),
    },
  };
  return personalStateOnly ? personalStateClient(options) : new Client(options);
}

async function ciClient(config: HostedCliConfig): Promise<Client> {
  const policy = resolvePolicy({
    offline: config.offline === true,
    hostDisabled: hostTelemetryVetoed(config),
  });
  if (!policy.ci || policy.ciRevision !== CI_CONSENT_REVISION) fail("Configuration");
  const rawCiRoot =
    (config.ciStateDirEnvVar ? process.env[config.ciStateDirEnvVar] : undefined) ||
    process.env.APP_TRACKING_CI_STATE_DIR;
  if (!rawCiRoot) fail("Configuration");
  const defaultPersonal = defaultReportingStateRoot(config.tool);
  const validated = await validateCiStateRoot(rawCiRoot, defaultPersonal);
  if (config.stateRoot) await validateCiStateRoot(validated, config.stateRoot);
  return new Client({
    origin: config.origin ?? HOSTED_REPORTING_ORIGIN,
    stateRoot: validated,
    onlineServices: config.onlineServices,
    tool: config.tool,
    version: config.version,
    interaction: "never",
    policy: {
      offline: config.offline === true,
      hostDisabled: hostTelemetryVetoed(config),
      ci: true,
      ciRevision: CI_CONSENT_REVISION,
      isolatedCiState: true,
    },
  });
}

async function activeClient(config: HostedCliConfig): Promise<Client> {
  if (isCiEnvironment()) {
    try {
      return await ciClient(config);
    } catch {
      // Fall back to passive inspection of personal client when CI state is not configured.
    }
  }
  return personalClient(config);
}

/**
 * Client for withdrawals, disabling, and deletion. Uses the isolated CI client
 * when CI reporting is configured. Otherwise it acts on the personal state even
 * when a CI variable is set, so a withdrawal never lands in an unused `ci`
 * namespace. These actions only reduce what is reported.
 */
async function withdrawalClient(config: HostedCliConfig): Promise<Client> {
  if (isCiEnvironment()) {
    try {
      return await ciClient(config);
    } catch {
      // CI reporting is not configured; personal controls still apply.
    }
  }
  return personalClient(config, true);
}

async function evaluateServiceStatistics(config: HostedCliConfig) {
  let personalStatus: Status;
  try {
    const stateRoot = config.stateRoot ?? defaultReportingStateRoot(config.tool);
    if (!stateRoot) fail("Configuration");
    personalStatus = await inspectPersonalStatus({
      origin: config.origin ?? HOSTED_REPORTING_ORIGIN,
      stateRoot,
      tool: config.tool,
      version: config.version,
      interaction: "never",
      policy: {
        offline: true,
        hostDisabled: hostTelemetryVetoed(config),
      },
    });
  } catch {
    return serviceStatisticsPolicy({
      hostTelemetryDisabled: hostTelemetryVetoed(config),
      hostServiceMetricsDisabled: hostServiceMetricsVetoed(config),
      stateUnavailable: true,
    });
  }
  let activeStatus: Status | undefined;
  if (isCiEnvironment()) {
    let ci: Client | undefined;
    try {
      ci = await ciClient(config);
    } catch {
      // No active CI reporting state; personal status still governs service statistics.
    }
    if (ci) {
      try {
        activeStatus = await inspectClientStatusReadOnly(ci);
      } catch {
        return serviceStatisticsPolicy({
          hostTelemetryDisabled: hostTelemetryVetoed(config),
          hostServiceMetricsDisabled: hostServiceMetricsVetoed(config),
          stateUnavailable: true,
        });
      }
    }
  }
  return serviceStatisticsPolicy({
    hostTelemetryDisabled: hostTelemetryVetoed(config),
    hostServiceMetricsDisabled: hostServiceMetricsVetoed(config),
    stateUnavailable:
      config.onlineServices === true &&
      (!personalStatus?.onlineServices || isCiEnvironment() || config.offline === true),
    personalStatus,
    activeStatus,
  });
}

/** Error codes carried by `TelemetryCommandError`: `"Usage"` for caller-actionable command errors, otherwise the underlying `TrackingError` code. */
export type TelemetryCommandErrorCode = "Usage" | ErrorCode;

/**
 * Error thrown by `runTelemetryCommand` with the shared user-facing wording of
 * `contracts/telemetry-command-messages.json`. The original error is kept as `cause`.
 */
export class TelemetryCommandError extends Error {
  /** `"Usage"` for usage and precondition errors, otherwise the `TrackingError` code. */
  readonly code: TelemetryCommandErrorCode;
  /** HTTP status code when `code` is `"HttpStatus"`. */
  readonly status?: number;
  /** Create a `TelemetryCommandError` with a rendered message. */
  constructor(
    code: TelemetryCommandErrorCode,
    message: string,
    options: { status?: number; cause?: unknown } = {},
  ) {
    super(message, options.cause === undefined ? undefined : { cause: options.cause });
    this.name = "TelemetryCommandError";
    this.code = code;
    if (options.status !== undefined) this.status = options.status;
  }
}

type Values = Readonly<Record<string, string | number | boolean>>;

/** Single-pass `{name}` substitution: inserted values are never expanded again. */
function fill(template: string, values: Values): string {
  return template.replace(/\{([a-z_]+)\}/g, (match, name: string) =>
    Object.hasOwn(values, name) ? String(values[name]) : match,
  );
}

function usage(message: string): TelemetryCommandError {
  return new TelemetryCommandError("Usage", message);
}

const errorKeys: Partial<Record<ErrorCode, keyof typeof messages.errors>> = {
  Configuration: "configuration",
  State: "state",
  Busy: "busy",
  Clock: "clock",
  PreviousIdentity: "previous_identity",
  Background: "background",
  AdditionalPermission: "additional_permission",
  Interaction: "interaction",
  Offline: "offline",
  Network: "network",
  HttpStatus: "http_status",
};

function commandError(error: unknown): unknown {
  if (error instanceof TelemetryCommandError || !(error instanceof TrackingError)) return error;
  const key = errorKeys[error.code];
  const message = key ? fill(messages.errors[key], { status: error.status ?? "" }) : error.message;
  return new TelemetryCommandError(error.code, message, { status: error.status, cause: error });
}

function baseValues(config: HostedCliConfig): Record<string, string> {
  return { tool: config.tool, command: config.commandName.trim() };
}

function message(
  config: HostedCliConfig,
  key: keyof typeof messages.messages,
  values: Values = {},
): string {
  return fill(messages.messages[key], { ...baseValues(config), ...values });
}

function blockReason(config: HostedCliConfig, block: UsageBlock): string {
  return fill(messages.blocked_by[block], baseValues(config));
}

/** A terminal dialog can run; never with JSON output. */
function isInteractive(config: HostedCliConfig, json: boolean): boolean {
  return (
    config.interactive !== false &&
    !json &&
    !isCiEnvironment() &&
    process.stdin.isTTY === true &&
    process.stderr.isTTY === true
  );
}

function needsTerminal(config: HostedCliConfig, action: string, notice: string) {
  return usage(message(config, "confirmation_needs_terminal", { action, notice }));
}

function helpText(config: HostedCliConfig): string {
  const commands = messages.commands
    .map(({ name, about }) =>
      fill(messages.help_command_line, {
        name,
        padding: " ".repeat(Math.max(1, messages.help_command_width - name.length)),
        about,
      }),
    )
    .join("\n");
  return fill(messages.help, { ...baseValues(config), commands });
}

/** Fail with a specific message when agreeing can't enable usage reporting. */
async function checkEnableBlock(
  config: HostedCliConfig,
  client: Client,
  action: "enable" | "enable-ci",
): Promise<void> {
  const block = await inspectEnableBlock(client);
  if (block !== null && Object.hasOwn(messages.enable_blocked, block)) {
    throw usage(
      fill(messages.enable_blocked[block as keyof typeof messages.enable_blocked], {
        ...baseValues(config),
        action,
      }),
    );
  }
}

/**
 * The shared profile reset flag, independent of this tool's own link, as in
 * Rust. A read failure counts as no pending reset for reporting.
 */
function sharedResetPending(client: Client): Promise<boolean> {
  return client.profileResetPending().catch(() => false);
}

const busyProfileLocks = new WeakSet<TelemetryStatusSnapshot>();

async function buildSnapshot(
  config: HostedCliConfig,
  client: Client,
  readOnly = false,
): Promise<TelemetryStatusSnapshot> {
  const ci = isCiEnvironment();
  const { status: usage, blockedBy } = await inspectStatusWithBlock(client, !readOnly);
  const history = await client.historyStatus();
  const publication = await client.publicUsageStatus();
  let profileLockBusy = false;
  let profile: ProfilePermissionStatus;
  let profileResetPending = false;
  if (ci) {
    profile = { decision: "undecided", pending: false, resetPending: false };
  } else {
    try {
      profile = await client.profileStatus();
      profileResetPending = await sharedResetPending(client);
    } catch (error) {
      if (error instanceof TrackingError && error.code === "Busy") {
        profileLockBusy = true;
        profile = { decision: "undecided", pending: false, resetPending: false };
      } else {
        throw error;
      }
    }
  }
  const stats = await evaluateServiceStatistics(config);
  const snapshot: TelemetryStatusSnapshot = {
    tool: config.tool,
    ci,
    usage,
    history,
    publication,
    profile,
    profileResetPending,
    blockedBy,
    serviceStatisticsAllowed: stats.serviceStatisticsAllowed,
    repositoryDeviceStatisticsAllowed: stats.repositoryDeviceStatisticsAllowed,
  };
  if (profileLockBusy) busyProfileLocks.add(snapshot);
  return snapshot;
}

function formatStatusHuman(snapshot: TelemetryStatusSnapshot, config: HostedCliConfig): string {
  const status = messages.status;
  const values = baseValues(config);
  const lines = [fill(status.header, values)];
  const block = snapshot.blockedBy;
  if (block === null) {
    lines.push(fill(status.usage_on, values));
  } else {
    const template =
      block === "declined" || block === "undecided"
        ? status.usage_off
        : status.usage_off_with_choice;
    lines.push(
      fill(template, {
        ...values,
        reason: blockReason(config, block),
        decision: snapshot.usage.decision,
      }),
    );
  }
  lines.push(
    fill(status.queue, {
      ...values,
      open: snapshot.usage.openDimensions,
      batches: snapshot.usage.queuedBatches,
      dropped: snapshot.usage.dropped,
    }),
    fill(status.history, {
      ...values,
      decision: snapshot.history.decision,
      pending: snapshot.history.pending,
    }),
    fill(status.publication, {
      ...values,
      decision: snapshot.publication.decision,
      pending: snapshot.publication.pending,
    }),
  );
  if (snapshot.ci) lines.push(fill(status.profile_ci, values));
  else if (busyProfileLocks.has(snapshot)) lines.push(fill(status.profile_busy, values));
  else
    lines.push(
      fill(status.profile, {
        ...values,
        decision: snapshot.profile.decision,
        pending: snapshot.profile.pending,
        reset_pending: snapshot.profileResetPending,
      }),
    );
  const selected = snapshot.usage.onlineServices;
  if (selected)
    lines.push(
      fill(status.services, {
        ...values,
        updates: selected.updates,
        downloads: selected.downloads,
      }),
    );
  if (snapshot.serviceStatisticsAllowed) {
    lines.push(
      fill(
        snapshot.repositoryDeviceStatisticsAllowed
          ? status.service_statistics_on_with_pair
          : status.service_statistics_on,
        values,
      ),
      fill(status.service_statistics_details, values),
    );
  } else {
    lines.push(fill(status.service_statistics_off, values));
  }
  if (snapshot.ci) lines.push(fill(status.ci, values));
  lines.push(fill(snapshot.ci ? status.manage_ci : status.manage, values));
  return lines.join("\n");
}

// `--json` output follows contracts/telemetry-command.json: snake_case keys, as in Rust.
function usageJson(status: Status) {
  return {
    ...(status.onlineServices
      ? {
          online_services: {
            updates: status.onlineServices.updates,
            downloads: status.onlineServices.downloads,
            statistics: status.onlineServices.statistics,
            repository_device: status.onlineServices.repositoryDevice,
          },
        }
      : {}),
    opt_in: status.optIn,
    decision: status.decision,
    collect_opt_in: status.collectOptIn,
    disabled: status.disabled,
    deletion_pending: status.deletionPending,
    open_dimensions: status.openDimensions,
    queued_batches: status.queuedBatches,
    dropped: status.dropped,
  };
}

function scopeJson(status: AdditionalPermissionStatus) {
  return { decision: status.decision, pending: status.pending };
}

function profileJson(status: ProfilePermissionStatus) {
  return { decision: status.decision, pending: status.pending, reset_pending: status.resetPending };
}

function snapshotJson(snapshot: TelemetryStatusSnapshot) {
  return {
    tool: snapshot.tool,
    ci: snapshot.ci,
    usage: usageJson(snapshot.usage),
    history: scopeJson(snapshot.history),
    publication: scopeJson(snapshot.publication),
    profile: profileJson(snapshot.profile),
    profile_reset_pending: snapshot.profileResetPending,
    blocked_by: snapshot.blockedBy,
    service_statistics_allowed: snapshot.serviceStatisticsAllowed,
    repository_device_statistics_allowed: snapshot.repositoryDeviceStatisticsAllowed,
  };
}

function render(
  value: unknown,
  human: string,
  json: boolean,
  wire: unknown,
): TelemetryCommandResult {
  if (json) return { output: JSON.stringify(wire, null, 2), json: value };
  return { output: human, json: value };
}

async function bestEffortSyncWithdrawals(config: HostedCliConfig, client: Client): Promise<void> {
  if (config.offline) return;
  try {
    if ((await client.publicUsageStatus()).pending) await client.syncPublicUsagePermission();
  } catch {
    /* keep pending */
  }
  try {
    if ((await client.historyStatus()).pending) await client.syncHistoryPermission();
  } catch {
    /* keep pending */
  }
  if (!isCiEnvironment()) {
    try {
      if ((await client.profileStatus()).pending) await client.syncProfileLinking();
    } catch {
      /* keep pending */
    }
  }
}

async function bestEffort(config: HostedCliConfig, sync: () => Promise<boolean>): Promise<void> {
  if (config.offline) return;
  try {
    await sync();
  } catch {
    /* keep pending */
  }
}

function offline(): TelemetryCommandError {
  return new TelemetryCommandError("Offline", messages.errors.offline);
}

/** Offer the hosted optional usage-reporting reminder using `config.purpose` and `config.commandName`. */
export async function offerHostedOptInReminder(
  config: HostedCliConfig,
): Promise<PermissionOutcome> {
  if (!config?.purpose?.trim() || !config?.commandName?.trim()) fail("Configuration");
  const client = await activeClient(config);
  if (config.onlineServices)
    return client.requestOnlineServices(config.purpose, config.commandName);
  const message = hostedReportingReminderMessage(config.purpose, config.commandName);
  return client.requestOptInReminder(message);
}

/**
 * Execute the shared `telemetry` CLI subcommand tree matching the Rust SDK.
 * Failures reject with a `TelemetryCommandError` carrying the shared wording.
 */
export async function runTelemetryCommand(
  config: HostedCliConfig,
  argv: readonly string[],
  options: TelemetryCommandOptions = {},
): Promise<TelemetryCommandResult> {
  try {
    return await executeTelemetryCommand(config, argv, options);
  } catch (error) {
    throw commandError(error);
  }
}

async function executeTelemetryCommand(
  config: HostedCliConfig,
  argv: readonly string[],
  options: TelemetryCommandOptions,
): Promise<TelemetryCommandResult> {
  if (!config?.purpose?.trim() || !config?.commandName?.trim()) fail("Configuration");

  let json = options.json === true;
  let dryRun = options.dryRun === true;
  let accept = false;
  let allTools = false;
  const positional: string[] = [];

  if (argv.some((arg) => arg === "--help" || arg === "-h" || arg === "help")) {
    return { output: helpText(config) };
  }

  for (const arg of argv) {
    if (arg === "--json") json = true;
    else if (arg === "--dry-run") dryRun = true;
    else if (arg === "--accept") accept = true;
    else if (arg === "--all-tools") allTools = true;
    else if (arg.startsWith("-")) throw usage(`Unknown telemetry option: ${arg}`);
    else positional.push(arg);
  }

  const command = positional[0] ?? "status";
  const singleLevelCommands = new Set([
    "services",
    "status",
    "preview",
    "enable",
    "enable-ci",
    "disable",
    "delete",
    "sync",
  ]);
  const scopeSubcommands = new Set(["status", "enable", "disable", "sync"]);
  const profileSubcommands = new Set(["status", "enable", "disable", "sync", "reset"]);

  let subcommand: string | undefined;
  if (singleLevelCommands.has(command)) {
    if (positional.length > 1) {
      throw usage(`Unexpected telemetry argument: ${positional[1]}`);
    }
  } else if (command === "history" || command === "publication") {
    if (positional.length > 2) {
      throw usage(`Unexpected telemetry argument: ${positional[2]}`);
    }
    subcommand = positional[1];
    if (subcommand !== undefined && !scopeSubcommands.has(subcommand)) {
      throw usage(`Unknown telemetry ${command} action: ${subcommand}`);
    }
  } else if (command === "profile") {
    if (positional.length > 2) {
      throw usage(`Unexpected telemetry argument: ${positional[2]}`);
    }
    subcommand = positional[1];
    if (subcommand !== undefined && !profileSubcommands.has(subcommand)) {
      throw usage(`Unknown telemetry profile action: ${subcommand}`);
    }
  } else {
    throw usage(`Unknown telemetry command: ${command}`);
  }

  const resolvedSubcommand =
    command === "history" || command === "publication" || command === "profile"
      ? (subcommand ?? "status")
      : undefined;
  const label = resolvedSubcommand ? `${command} ${resolvedSubcommand}` : command;

  const acceptAllowed =
    command === "enable" ||
    ((command === "history" || command === "publication" || command === "profile") &&
      resolvedSubcommand === "enable");
  if (accept && !acceptAllowed) {
    throw usage(`Unknown telemetry option for ${label}: --accept`);
  }
  const allToolsAllowed = command === "profile" && resolvedSubcommand === "reset";
  if (allTools && !allToolsAllowed) {
    throw usage(`Unknown telemetry option for ${label}: --all-tools`);
  }

  const mutating = !(
    command === "status" ||
    command === "preview" ||
    ((command === "history" || command === "publication" || command === "profile") &&
      resolvedSubcommand === "status")
  );

  if (dryRun && mutating) {
    const payload = { dryRun: true, tool: config.tool, action: label };
    return render(payload, message(config, "dry_run", { action: label }), json, {
      dry_run: true,
      tool: config.tool,
      action: label,
    });
  }

  const disclosure = `${config.purpose.trim()}\n\n${HOSTED_REPORTING_NOTICE}`;
  const withStatus = (text: string, snapshot: TelemetryStatusSnapshot) =>
    `${text}\n\n${formatStatusHuman(snapshot, config)}`;
  const ciVar = config.ciStateDirEnvVar ?? "APP_TRACKING_CI_STATE_DIR";

  if (command === "services") {
    if (!config.onlineServices || !isInteractive(config, json))
      throw usage(messages.messages.services_unavailable);
    const client = personalClient(config);
    const result = await client.requestOnlineServices(config.purpose, config.commandName, true);
    if (result === "unavailable") throw usage(messages.messages.no_answer);
    const snapshot = await buildSnapshot(config, client, true);
    return render(snapshot, formatStatusHuman(snapshot, config), json, snapshotJson(snapshot));
  }

  if (command === "status") {
    const client = await activeClient(config);
    const snapshot = await buildSnapshot(config, client, dryRun);
    return render(snapshot, formatStatusHuman(snapshot, config), json, snapshotJson(snapshot));
  }

  if (command === "preview") {
    const client = await activeClient(config);
    const preview = dryRun ? await inspectClientPreviewReadOnly(client) : await client.preview();
    const empty = preview.open.length === 0 && preview.batches.length === 0;
    return render(
      preview,
      empty ? message(config, "preview_empty") : JSON.stringify(preview, null, 2),
      json,
      // Queued wire rows already use the telemetry wire contract's keys.
      preview,
    );
  }

  if (command === "enable") {
    if (isCiEnvironment()) {
      throw usage(message(config, "ci_enable", { revision: CI_CONSENT_REVISION, ci_var: ciVar }));
    }
    const client = personalClient(config);
    await checkEnableBlock(config, client, "enable");
    let text: string;
    if (accept) {
      await client.setOptIn(true);
      await client.setDisabled(false);
      text = `${disclosure}\n\n${message(config, "enabled")}`;
    } else {
      if (!isInteractive(config, json)) throw needsTerminal(config, "enable", disclosure);
      const outcome = await client.requestOptInInSettings(disclosure);
      if (outcome === "unavailable") throw usage(message(config, "no_answer"));
      text = message(config, outcome === "granted" ? "enabled" : "enable_declined");
    }
    const snapshot = await buildSnapshot(config, client);
    return render(snapshot, withStatus(text, snapshot), json, snapshotJson(snapshot));
  }

  if (command === "enable-ci") {
    let client: Client;
    try {
      client = await ciClient(config);
    } catch {
      throw usage(
        message(config, "ci_requirements", { revision: CI_CONSENT_REVISION, ci_var: ciVar }),
      );
    }
    await checkEnableBlock(config, client, "enable-ci");
    await client.enableCiReporting({ consent: "informed" });
    const snapshot = await buildSnapshot(config, client);
    return render(
      snapshot,
      withStatus(message(config, "ci_enabled"), snapshot),
      json,
      snapshotJson(snapshot),
    );
  }

  if (command === "disable") {
    const client = await withdrawalClient(config);
    await client.setDisabled(true);
    await bestEffortSyncWithdrawals(config, client);
    const snapshot = await buildSnapshot(config, client);
    return render(
      snapshot,
      withStatus(message(config, "disabled"), snapshot),
      json,
      snapshotJson(snapshot),
    );
  }

  if (command === "delete") {
    const client = await withdrawalClient(config);
    await client.delete();
    const snapshot = await buildSnapshot(config, client);
    let handedOff = false;
    if (!config.offline) {
      try {
        handedOff = await client.flushInBackground();
      } catch {
        handedOff = false;
      }
    }
    const payload = {
      deletionPending: snapshot.usage.deletionPending,
      handedOff,
      status: snapshot,
    };
    const text = message(
      config,
      !snapshot.usage.deletionPending
        ? "delete_nothing_stored"
        : handedOff
          ? "delete_handed_off"
          : config.offline
            ? "delete_offline"
            : "delete_queued",
    );
    return render(payload, withStatus(text, snapshot), json, {
      deletion_pending: payload.deletionPending,
      handed_off: handedOff,
      status: snapshotJson(snapshot),
    });
  }

  if (command === "sync") {
    if (config.offline) throw offline();
    const client = await activeClient(config);
    const historySynced = (await client.historyStatus()).pending
      ? await client.syncHistoryPermission()
      : false;
    const publicationSynced = (await client.publicUsageStatus()).pending
      ? await client.syncPublicUsagePermission()
      : false;
    let profileSynced = false;
    let profileResetSynced = false;
    if (!isCiEnvironment()) {
      const profileStatus = await client.profileStatus();
      if (profileStatus.pending) profileSynced = await client.syncProfileLinking();
      if (await sharedResetPending(client)) profileResetSynced = await client.syncProfileReset();
    }
    const workerHandedOff = await client.flushInBackground();
    const snapshot = await buildSnapshot(config, client);
    const payload = {
      historySynced,
      publicationSynced,
      profileSynced,
      profileResetSynced,
      workerHandedOff,
      status: snapshot,
    };
    return render(
      payload,
      withStatus(
        message(config, "sync_complete", {
          history: historySynced,
          publication: publicationSynced,
          profile: profileSynced,
          profile_reset: profileResetSynced,
          worker: workerHandedOff,
        }),
        snapshot,
      ),
      json,
      {
        history_synced: historySynced,
        publication_synced: publicationSynced,
        profile_synced: profileSynced,
        profile_reset_synced: profileResetSynced,
        worker_handed_off: workerHandedOff,
        status: snapshotJson(snapshot),
      },
    );
  }

  if (command === "history" || command === "publication") {
    const history = command === "history";
    const action = subcommand ?? "status";
    const client =
      action === "disable" ? await withdrawalClient(config) : await activeClient(config);
    const read = () => (history ? client.historyStatus() : client.publicUsageStatus());
    const line = (status: AdditionalPermissionStatus) =>
      message(config, history ? "history_status" : "publication_status", {
        decision: status.decision,
        pending: status.pending,
      });
    const sync = () =>
      history ? client.syncHistoryPermission() : client.syncPublicUsagePermission();
    if (action === "status") {
      const status = await read();
      return render(status, line(status), json, scopeJson(status));
    }
    if (action === "enable") {
      const block = await inspectUsageBlock(client);
      if (block !== null) {
        throw usage(
          message(config, history ? "history_requires_usage" : "publication_requires_usage", {
            reason: blockReason(config, block),
          }),
        );
      }
      if (!history && (await client.historyStatus()).decision !== "granted") {
        throw usage(message(config, "publication_requires_history"));
      }
      const notice = history ? HISTORY_NOTICE : PUBLIC_USAGE_NOTICE;
      if (accept) {
        await (history ? client.setHistoryOptIn(true) : client.setPublicUsageOptIn(true));
        await bestEffort(config, sync);
      } else {
        if (!isInteractive(config, json)) throw needsTerminal(config, `${command} enable`, notice);
        const outcome = history
          ? await client.requestHistoryOptInInSettings(config.purpose)
          : await client.requestPublicUsageOptInInSettings(config.purpose);
        if (outcome === "unavailable") throw usage(message(config, "no_answer"));
        if (outcome === "granted") await bestEffort(config, sync);
      }
      const status = await read();
      return render(
        status,
        accept ? `${notice}\n\n${line(status)}` : line(status),
        json,
        scopeJson(status),
      );
    }
    if (action === "disable") {
      await (history ? client.setHistoryOptIn(false) : client.setPublicUsageOptIn(false));
      await bestEffortSyncWithdrawals(config, client);
      const status = await read();
      return render(
        status,
        message(config, history ? "history_withdrawn" : "publication_withdrawn", {
          pending: status.pending,
        }),
        json,
        scopeJson(status),
      );
    }
    if (action === "sync") {
      if (config.offline) throw offline();
      const synced = await sync();
      const status = await read();
      return render(
        history ? { synced, history: status } : { synced, publication: status },
        message(config, history ? "history_sync" : "publication_sync", {
          synced,
          decision: status.decision,
          pending: status.pending,
        }),
        json,
        history
          ? { synced, history: scopeJson(status) }
          : { synced, publication: scopeJson(status) },
      );
    }
    throw usage(`Unknown telemetry ${command} action: ${action}`);
  }

  if (command === "profile") {
    if (isCiEnvironment()) throw usage(message(config, "profile_ci"));
    const action = subcommand ?? "status";
    const client = personalClient(config);
    if (action === "status") {
      const status = await client.profileStatus();
      const resetPending = await sharedResetPending(client);
      return render(
        { profile: status, profileResetPending: resetPending },
        message(config, "profile_status", {
          decision: status.decision,
          pending: status.pending,
          reset_pending: resetPending,
        }),
        json,
        { profile: profileJson(status), profile_reset_pending: resetPending },
      );
    }
    if (action === "enable") {
      const block = await inspectUsageBlock(client);
      if (block !== null) {
        throw usage(
          message(config, "profile_requires_usage", { reason: blockReason(config, block) }),
        );
      }
      if (!(config.sharedProfileRoot ?? defaultSharedProfileRoot())) {
        throw usage(message(config, "profile_root_unavailable"));
      }
      if (await client.profileResetPending()) {
        throw usage(message(config, "profile_reset_pending"));
      }
      const sync = () => client.syncProfileLinking();
      if (accept) {
        await client.setProfileLinking(true);
        await bestEffort(config, sync);
      } else {
        if (!isInteractive(config, json))
          throw needsTerminal(config, "profile enable", PROFILE_NOTICE);
        const outcome = await client.requestProfileLinkingInSettings(config.purpose);
        if (outcome === "unavailable") throw usage(message(config, "no_answer"));
        if (outcome === "granted") await bestEffort(config, sync);
      }
      const status = await client.profileStatus();
      const line = message(config, "profile_choice", {
        decision: status.decision,
        pending: status.pending,
      });
      return render(
        status,
        accept ? `${PROFILE_NOTICE}\n\n${line}` : line,
        json,
        profileJson(status),
      );
    }
    if (action === "disable") {
      await client.setProfileLinking(false);
      await bestEffortSyncWithdrawals(config, client);
      const status = await client.profileStatus();
      return render(
        status,
        message(config, "profile_disabled", { pending: status.pending }),
        json,
        profileJson(status),
      );
    }
    if (action === "sync") {
      if (config.offline) throw offline();
      const synced = await client.syncProfileLinking();
      const resetSynced = (await sharedResetPending(client))
        ? await client.syncProfileReset()
        : false;
      const status = await client.profileStatus();
      const resetPending = await sharedResetPending(client);
      return render(
        { synced, resetSynced, profile: status, profileResetPending: resetPending },
        message(config, "profile_sync", {
          synced,
          reset_synced: resetSynced,
          decision: status.decision,
          pending: status.pending,
          reset_pending: resetPending,
        }),
        json,
        {
          synced,
          reset_synced: resetSynced,
          profile: profileJson(status),
          profile_reset_pending: resetPending,
        },
      );
    }
    if (action === "reset") {
      if (!allTools) throw usage(message(config, "profile_reset_confirm"));
      await client.requestProfileReset();
      let resetSynced = false;
      if (!config.offline) {
        try {
          resetSynced = await client.syncProfileReset();
        } catch {
          resetSynced = false;
        }
      }
      const resetPending = await sharedResetPending(client);
      return render(
        { resetSynced, profileResetPending: resetPending },
        message(config, "profile_reset", {
          synced: resetSynced,
          reset_pending: resetPending,
        }),
        json,
        { reset_synced: resetSynced, profile_reset_pending: resetPending },
      );
    }
    throw usage(`Unknown telemetry profile action: ${action}`);
  }

  throw usage(`Unknown telemetry command: ${command}`);
}
