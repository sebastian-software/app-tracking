import {
  Client,
  inspectClientPreviewReadOnly,
  inspectClientStatusReadOnly,
  inspectPersonalStatus,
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
  type PermissionOutcome,
  type ProfilePermissionStatus,
  type Status,
} from "./types.ts";

/** Configuration for a Node.js CLI integrating with the hosted Sebastian Software reporting service and shared `telemetry` command tree. */
export interface HostedCliConfig {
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
  /** Whether functional update-request service statistics are currently allowed. */
  serviceStatisticsAllowed: boolean;
  /** Whether standard-mode repository–device pair statistics are currently allowed. */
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
  if (!stateRoot) fail("Configuration");
  const options: ClientOptions = {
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
    personalStatus,
    activeStatus,
  });
}

const busyProfileLocks = new WeakSet<TelemetryStatusSnapshot>();

/** Shared-profile reset status, including after this tool has unlinked. Errors read as not pending. */
async function readProfileResetPending(client: Client): Promise<boolean> {
  try {
    return await client.profileResetPending();
  } catch {
    return false;
  }
}

async function buildSnapshot(
  config: HostedCliConfig,
  client: Client,
  readOnly = false,
): Promise<TelemetryStatusSnapshot> {
  const ci = isCiEnvironment();
  const usage = readOnly ? await inspectClientStatusReadOnly(client) : await client.status();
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
      // The shared reset stays pending after this tool unlinks, so read it from the
      // shared profile instead of this tool's linking status.
      profileResetPending = await readProfileResetPending(client);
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
    serviceStatisticsAllowed: stats.serviceStatisticsAllowed,
    repositoryDeviceStatisticsAllowed: stats.repositoryDeviceStatisticsAllowed,
  };
  if (profileLockBusy) busyProfileLocks.add(snapshot);
  return snapshot;
}

function formatStatusHuman(snapshot: TelemetryStatusSnapshot, commandName: string): string {
  const profileLine = busyProfileLocks.has(snapshot)
    ? "  Cross-tool profile linking: unavailable (shared profile lock is busy; if no other tool is running, remove the stale profile.lock directory in the shared profile root)"
    : `  Cross-tool profile linking: ${snapshot.profile.decision} (pending sync: ${snapshot.profile.pending}, reset pending: ${snapshot.profileResetPending})`;
  const lines = [
    `Telemetry status for ${snapshot.tool}:`,
    `  Usage reporting: ${snapshot.usage.decision} (collecting: ${snapshot.usage.collectOptIn}, disabled: ${snapshot.usage.disabled}, deletion pending: ${snapshot.usage.deletionPending})`,
    `  Local queue: ${snapshot.usage.openDimensions} open dimension(s), ${snapshot.usage.queuedBatches} queued batch(es), ${snapshot.usage.dropped} dropped`,
    `  Monthly history: ${snapshot.history.decision} (pending sync: ${snapshot.history.pending})`,
    `  Public usage totals: ${snapshot.publication.decision} (pending sync: ${snapshot.publication.pending})`,
    profileLine,
    `  Service statistics: allowed=${snapshot.serviceStatisticsAllowed}, repository-device pairs allowed=${snapshot.repositoryDeviceStatisticsAllowed}`,
  ];
  if (snapshot.ci) lines.push("  Environment: CI detected");
  lines.push(
    `  Manage with \`${commandName} enable\`, \`${commandName} disable\`, \`${commandName} preview\`, or \`${commandName} delete\`.`,
  );
  return lines.join("\n");
}

// `--json` output follows contracts/telemetry-command.json: snake_case keys, as in Rust.
function usageJson(status: Status) {
  return {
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

/** Offer the hosted optional usage-reporting reminder using `config.purpose` and `config.commandName`. */
export async function offerHostedOptInReminder(
  config: HostedCliConfig,
): Promise<PermissionOutcome> {
  if (!config?.purpose?.trim() || !config?.commandName?.trim()) fail("Configuration");
  const client = await activeClient(config);
  const message = hostedReportingReminderMessage(config.purpose, config.commandName);
  return client.requestOptInReminder(message);
}

/** Execute the shared `telemetry` CLI subcommand tree matching the Rust SDK. */
export async function runTelemetryCommand(
  config: HostedCliConfig,
  argv: readonly string[],
  options: TelemetryCommandOptions = {},
): Promise<TelemetryCommandResult> {
  if (!config?.purpose?.trim() || !config?.commandName?.trim()) fail("Configuration");

  let json = options.json === true;
  let dryRun = options.dryRun === true;
  let accept = false;
  let allTools = false;
  const positional: string[] = [];

  for (const arg of argv) {
    if (arg === "--json") json = true;
    else if (arg === "--dry-run") dryRun = true;
    else if (arg === "--accept") accept = true;
    else if (arg === "--all-tools") allTools = true;
    else if (arg.startsWith("-")) throw new Error(`Unknown telemetry option: ${arg}`);
    else positional.push(arg);
  }

  const command = positional[0] ?? "status";
  const singleLevelCommands = new Set([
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
      throw new Error(`Unexpected telemetry argument: ${positional[1]}`);
    }
  } else if (command === "history" || command === "publication") {
    if (positional.length > 2) {
      throw new Error(`Unexpected telemetry argument: ${positional[2]}`);
    }
    subcommand = positional[1];
    if (subcommand !== undefined && !scopeSubcommands.has(subcommand)) {
      throw new Error(`Unknown telemetry ${command} action: ${subcommand}`);
    }
  } else if (command === "profile") {
    if (positional.length > 2) {
      throw new Error(`Unexpected telemetry argument: ${positional[2]}`);
    }
    subcommand = positional[1];
    if (subcommand !== undefined && !profileSubcommands.has(subcommand)) {
      throw new Error(`Unknown telemetry profile action: ${subcommand}`);
    }
  } else {
    throw new Error(`Unknown telemetry command: ${command}`);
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
    throw new Error(`Unknown telemetry option for ${label}: --accept`);
  }
  const allToolsAllowed = command === "profile" && resolvedSubcommand === "reset";
  if (allTools && !allToolsAllowed) {
    throw new Error(`Unknown telemetry option for ${label}: --all-tools`);
  }

  const mutating = !(
    command === "status" ||
    command === "preview" ||
    ((command === "history" || command === "publication" || command === "profile") &&
      resolvedSubcommand === "status")
  );

  if (dryRun && mutating) {
    const payload = { dryRun: true, tool: config.tool, action: label };
    return render(
      payload,
      `Dry run: would execute \`${config.commandName} ${label}\` for ${config.tool} (no state or network changes made).`,
      json,
      { dry_run: true, tool: config.tool, action: label },
    );
  }

  const disclosure = `${config.purpose.trim()}\n\n${HOSTED_REPORTING_NOTICE}`;

  if (command === "status") {
    const client = await activeClient(config);
    const snapshot = await buildSnapshot(config, client, dryRun);
    return render(
      snapshot,
      formatStatusHuman(snapshot, config.commandName),
      json,
      snapshotJson(snapshot),
    );
  }

  if (command === "preview") {
    const client = await activeClient(config);
    const preview = dryRun ? await inspectClientPreviewReadOnly(client) : await client.preview();
    const empty = preview.open.length === 0 && preview.batches.length === 0;
    return render(
      preview,
      empty ? "No unsent usage data is queued locally." : JSON.stringify(preview, null, 2),
      json,
      // Queued wire rows already use the telemetry wire contract's keys.
      preview,
    );
  }

  if (command === "enable") {
    if (isCiEnvironment()) {
      const ciVar = config.ciStateDirEnvVar ?? "APP_TRACKING_CI_STATE_DIR";
      throw new Error(
        `CI environment detected. Set APP_TRACKING_CI=${CI_CONSENT_REVISION} and an isolated private ${ciVar}, then run \`${config.commandName} enable-ci\`.`,
      );
    }
    const client = personalClient(config);
    if (accept) {
      await client.setOptIn(true);
      await client.setDisabled(false);
    } else {
      const outcome = await client.requestOptInInSettings(disclosure);
      if (outcome === "declined") {
        const snapshot = await buildSnapshot(config, client);
        return render(
          snapshot,
          `Optional usage reporting remains declined.\n\n${formatStatusHuman(snapshot, config.commandName)}`,
          json,
          snapshotJson(snapshot),
        );
      }
      if (outcome === "unavailable") {
        throw new Error(
          `Interactive confirmation is unavailable. Review the disclosure below and rerun with \`${config.commandName} enable --accept\`:\n\n${disclosure}`,
        );
      }
    }
    const snapshot = await buildSnapshot(config, client);
    return render(
      snapshot,
      `${disclosure}\n\nOptional usage reporting enabled.\n\n${formatStatusHuman(snapshot, config.commandName)}`,
      json,
      snapshotJson(snapshot),
    );
  }

  if (command === "enable-ci") {
    const ciVar = config.ciStateDirEnvVar ?? "APP_TRACKING_CI_STATE_DIR";
    let client: Client;
    try {
      client = await ciClient(config);
    } catch {
      throw new Error(
        `CI reporting requires a CI environment, APP_TRACKING_CI=${CI_CONSENT_REVISION}, and an existing private ${ciVar} separate from personal state.`,
      );
    }
    await client.enableCiReporting({ consent: "informed" });
    const snapshot = await buildSnapshot(config, client);
    return render(
      snapshot,
      `CI usage reporting enabled for this isolated state directory.\n\n${formatStatusHuman(snapshot, config.commandName)}`,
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
      `Usage reporting, optional scopes, and service statistics disabled. Unsent local usage data was discarded.\n\n${formatStatusHuman(snapshot, config.commandName)}`,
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
    const message = snapshot.usage.deletionPending
      ? handedOff
        ? "Deletion requested and handed off to the background worker. Check status later for server acknowledgement."
        : "Deletion requested and queued locally. Run sync once online to deliver the request."
      : "No retained reporting identity exists locally. Reporting remains disabled.";
    return render(
      payload,
      `${message}\n\n${formatStatusHuman(snapshot, config.commandName)}`,
      json,
      {
        deletion_pending: payload.deletionPending,
        handed_off: handedOff,
        status: snapshotJson(snapshot),
      },
    );
  }

  if (command === "sync") {
    if (config.offline) fail("Offline");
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
      if ((await client.profileStatus()).pending) profileSynced = await client.syncProfileLinking();
      if (await readProfileResetPending(client))
        profileResetSynced = await client.syncProfileReset();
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
      `Synchronization complete (history: ${historySynced}, publication: ${publicationSynced}, profile: ${profileSynced}, profile reset: ${profileResetSynced}, worker handed off: ${workerHandedOff}).\n\n${formatStatusHuman(snapshot, config.commandName)}`,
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

  if (command === "history") {
    const action = subcommand ?? "status";
    const client =
      action === "disable" ? await withdrawalClient(config) : await activeClient(config);
    if (action === "status") {
      const status = await client.historyStatus();
      return render(
        status,
        `Monthly history permission: ${status.decision} (pending sync: ${status.pending})`,
        json,
        scopeJson(status),
      );
    }
    if (action === "enable") {
      if (accept) {
        await client.setHistoryOptIn(true);
        if (!config.offline) {
          try {
            await client.syncHistoryPermission();
          } catch {
            /* keep pending */
          }
        }
      } else {
        const outcome = await client.requestHistoryOptIn(config.purpose);
        if (outcome === "granted" && !config.offline) {
          try {
            await client.syncHistoryPermission();
          } catch {
            /* keep pending */
          }
        } else if (outcome === "unavailable") {
          throw new Error(
            `Interactive confirmation is unavailable (or usage reporting is not active). Review the disclosure below and rerun with \`${config.commandName} history enable --accept\`:\n\n${HISTORY_NOTICE}`,
          );
        }
      }
      const status = await client.historyStatus();
      return render(
        status,
        `${HISTORY_NOTICE}\n\nMonthly history permission: ${status.decision} (pending sync: ${status.pending})`,
        json,
        scopeJson(status),
      );
    }
    if (action === "disable") {
      await client.setHistoryOptIn(false);
      await bestEffortSyncWithdrawals(config, client);
      const status = await client.historyStatus();
      return render(
        status,
        `Monthly history permission withdrawn (pending sync: ${status.pending}). Public usage totals permission was also withdrawn if active.`,
        json,
        scopeJson(status),
      );
    }
    if (action === "sync") {
      if (config.offline) fail("Offline");
      const synced = await client.syncHistoryPermission();
      const status = await client.historyStatus();
      return render(
        { synced, history: status },
        `Monthly history sync completed (acknowledged: ${synced}, decision: ${status.decision}, pending: ${status.pending}).`,
        json,
        { synced, history: scopeJson(status) },
      );
    }
    throw new Error(`Unknown telemetry history action: ${action}`);
  }

  if (command === "publication") {
    const action = subcommand ?? "status";
    const client =
      action === "disable" ? await withdrawalClient(config) : await activeClient(config);
    if (action === "status") {
      const status = await client.publicUsageStatus();
      return render(
        status,
        `Public usage totals permission: ${status.decision} (pending sync: ${status.pending})`,
        json,
        scopeJson(status),
      );
    }
    if (action === "enable") {
      if (accept) {
        await client.setPublicUsageOptIn(true);
        if (!config.offline) {
          try {
            await client.syncPublicUsagePermission();
          } catch {
            /* keep pending */
          }
        }
      } else {
        const outcome = await client.requestPublicUsageOptIn(config.purpose);
        if (outcome === "granted" && !config.offline) {
          try {
            await client.syncPublicUsagePermission();
          } catch {
            /* keep pending */
          }
        } else if (outcome === "unavailable") {
          throw new Error(
            `Interactive confirmation is unavailable (or usage reporting and monthly history are not active). Review the disclosure below and rerun with \`${config.commandName} publication enable --accept\`:\n\n${PUBLIC_USAGE_NOTICE}`,
          );
        }
      }
      const status = await client.publicUsageStatus();
      return render(
        status,
        `${PUBLIC_USAGE_NOTICE}\n\nPublic usage totals permission: ${status.decision} (pending sync: ${status.pending})`,
        json,
        scopeJson(status),
      );
    }
    if (action === "disable") {
      await client.setPublicUsageOptIn(false);
      await bestEffortSyncWithdrawals(config, client);
      const status = await client.publicUsageStatus();
      return render(
        status,
        `Public usage totals permission withdrawn (pending sync: ${status.pending}).`,
        json,
        scopeJson(status),
      );
    }
    if (action === "sync") {
      if (config.offline) fail("Offline");
      const synced = await client.syncPublicUsagePermission();
      const status = await client.publicUsageStatus();
      return render(
        { synced, publication: status },
        `Public usage totals sync completed (acknowledged: ${synced}, decision: ${status.decision}, pending: ${status.pending}).`,
        json,
        { synced, publication: scopeJson(status) },
      );
    }
    throw new Error(`Unknown telemetry publication action: ${action}`);
  }

  if (command === "profile") {
    if (isCiEnvironment()) {
      throw new Error("Cross-tool profile linking is local-use only and is not available in CI.");
    }
    const action = subcommand ?? "status";
    const client = personalClient(config);
    if (action === "status") {
      const status = await client.profileStatus();
      const resetPending = await readProfileResetPending(client);
      return render(
        { profile: status, profileResetPending: resetPending },
        `Cross-tool profile linking: ${status.decision} (pending sync: ${status.pending}, reset pending: ${resetPending})`,
        json,
        { profile: profileJson(status), profile_reset_pending: resetPending },
      );
    }
    if (action === "enable") {
      if (accept) {
        await client.setProfileLinking(true);
        if (!config.offline) {
          try {
            await client.syncProfileLinking();
          } catch {
            /* keep pending */
          }
        }
      } else {
        const outcome = await client.requestProfileLinking(config.purpose);
        if (outcome === "granted" && !config.offline) {
          try {
            await client.syncProfileLinking();
          } catch {
            /* keep pending */
          }
        } else if (outcome === "unavailable") {
          throw new Error(
            `Interactive confirmation is unavailable (or usage reporting is not active). Review the disclosure below and rerun with \`${config.commandName} profile enable --accept\`:\n\n${PROFILE_NOTICE}`,
          );
        }
      }
      const status = await client.profileStatus();
      return render(
        status,
        `${PROFILE_NOTICE}\n\nCross-tool profile linking: ${status.decision} (pending sync: ${status.pending})`,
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
        `Cross-tool profile linking disabled for ${config.tool} (pending sync: ${status.pending}).`,
        json,
        profileJson(status),
      );
    }
    if (action === "sync") {
      if (config.offline) fail("Offline");
      const synced = await client.syncProfileLinking();
      const resetSynced = (await readProfileResetPending(client))
        ? await client.syncProfileReset()
        : false;
      const status = await client.profileStatus();
      const resetPending = await readProfileResetPending(client);
      return render(
        { synced, resetSynced, profile: status, profileResetPending: resetPending },
        `Profile sync completed (link acknowledged: ${synced}, reset acknowledged: ${resetSynced}, decision: ${status.decision}, pending: ${status.pending}, reset pending: ${resetPending}).`,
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
      if (!allTools) {
        throw new Error(
          `Resetting the shared local profile affects all linked tools on this machine. Pass \`--all-tools\` (\`${config.commandName} profile reset --all-tools\`) to confirm.`,
        );
      }
      await client.requestProfileReset();
      let resetSynced = false;
      if (!config.offline) {
        try {
          resetSynced = await client.syncProfileReset();
        } catch {
          resetSynced = false;
        }
      }
      const resetPending = await readProfileResetPending(client);
      return render(
        { resetSynced, profileResetPending: resetPending },
        `Shared profile reset requested for all linked tools (acknowledged: ${resetSynced}, reset pending: ${resetPending}).`,
        json,
        { reset_synced: resetSynced, profile_reset_pending: resetPending },
      );
    }
    throw new Error(`Unknown telemetry profile action: ${action}`);
  }

  throw new Error(`Unknown telemetry command: ${command}`);
}
