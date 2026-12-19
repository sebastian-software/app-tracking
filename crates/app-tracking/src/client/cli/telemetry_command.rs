//! Zero-dependency delegated `telemetry` subcommand execution and hosted CLI helpers.

use super::messages::{self, block_reason, enable_blocked, render};
use super::{
    ServiceStatisticsPolicy, default_cache_root, default_shared_profile_root, default_state_root,
    env_flag_disabled, handle_internal_workers, hosted_reporting_notice, hosted_reporting_origin,
    hosted_reporting_reminder_message, is_ci_environment, policy_from_environment,
    validate_ci_state_root,
};
use crate::client::{
    CiConsent, Client, Error, HISTORY_NOTICE, HistoryPermissionStatus, Interaction, OptInDecision,
    PROFILE_NOTICE, PUBLIC_USAGE_NOTICE, PermissionOutcome, ProfilePermissionStatus,
    PublicUsagePermissionStatus, Status, UsageBlock,
};
use crate::telemetry::{CONSENT_REVISION, Policy};
use crate::{Mode, Tool, UpdateClient};
use serde::Serialize;
use std::env;
use std::ffi::OsString;
use std::io::IsTerminal;
use std::path::PathBuf;

/// Output rendering format for [`execute_telemetry`].
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum OutputMode {
    /// Human-readable plain text output.
    Human,
    /// Machine-readable JSON output.
    Json,
}

/// Actions for optional additional permissions (`history` and `publication`).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ScopeAction {
    /// Enable the optional permission after disclosure.
    Enable {
        /// Confirm informed consent non-interactively instead of prompting.
        accept: bool,
    },
    /// Withdraw the optional permission.
    Disable,
    /// Inspect the saved permission status without network I/O.
    Status,
    /// Synchronize a pending permission change with the service.
    Sync,
}

/// Actions for shared v2 profile linking (`profile`).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ProfileAction {
    /// Enable local cross-tool profile linking after disclosure.
    Enable {
        /// Confirm informed consent non-interactively instead of prompting.
        accept: bool,
    },
    /// Unlink this tool from the shared local profile.
    Disable,
    /// Inspect the saved profile linking status without network I/O.
    Status,
    /// Synchronize pending profile linking or reset changes with the service.
    Sync,
    /// Queue and synchronize a reset of the shared local profile.
    Reset {
        /// Confirm resetting the shared profile across all linked tools on this machine.
        all_tools: bool,
    },
}

/// Full `telemetry` subcommand action tree shared across integrating CLIs.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum TelemetryAction {
    /// Review the hosted online service choices interactively.
    Services,
    /// Inspect usage reporting, optional permissions, and update-check statistics.
    Status,
    /// Preview locally queued unsent usage data (credentials omitted).
    Preview,
    /// Enable optional usage reporting after reviewing the disclosure.
    Enable {
        /// Confirm informed consent non-interactively instead of prompting.
        accept: bool,
    },
    /// Enable CI usage reporting for an isolated per-job CI state directory.
    EnableCi,
    /// Disable usage reporting, optional scopes, and update-check statistics.
    Disable,
    /// Stop collection and request authenticated deletion of retained server data.
    Delete,
    /// Synchronize pending permission changes and hand off due background work.
    Sync,
    /// Manage optional 24-month monthly summary retention.
    History(ScopeAction),
    /// Manage optional public monthly usage totals.
    Publication(ScopeAction),
    /// Manage optional local cross-tool profile linking.
    Profile(ProfileAction),
}

/// Structured status snapshot returned by `telemetry status` and mutating actions.
#[derive(Debug, Clone, Serialize)]
pub struct TelemetryStatusSnapshot {
    /// Registered tool identifier.
    pub tool: String,
    /// Whether the command ran in a detected CI environment.
    pub ci: bool,
    /// Core usage-reporting status for the active (personal or CI) client.
    pub usage: Status,
    /// Status of optional 24-month monthly summary retention.
    pub history: HistoryPermissionStatus,
    /// Status of optional public monthly usage totals.
    pub publication: PublicUsagePermissionStatus,
    /// Status of optional local cross-tool profile linking.
    pub profile: ProfilePermissionStatus,
    /// Whether a shared-profile reset is queued locally and awaiting server confirmation.
    pub profile_reset_pending: bool,
    /// Why opt-in usage reporting is not collecting, or `None` while it collects.
    /// The saved decision in `usage` can differ, for example a grant overridden
    /// by `DO_NOT_TRACK` or a later `disable`.
    pub blocked_by: Option<UsageBlock>,
    /// Whether functional update-request service statistics are currently allowed.
    pub service_statistics_allowed: bool,
    /// Whether repository–device pair statistics are currently allowed.
    pub repository_device_statistics_allowed: bool,
}

/// Errors produced by [`execute_telemetry`] with actionable US-English messages.
/// The wording is shared with the Node.js client through
/// `contracts/telemetry-command-messages.json`.
#[derive(Debug, thiserror::Error)]
#[non_exhaustive]
pub enum TelemetryCommandError {
    /// Caller-actionable usage or precondition error (for example missing `--accept`).
    #[error("{0}")]
    Usage(String),
    /// A network synchronization action was requested while offline mode is active.
    #[error("{}", messages::error("offline"))]
    Offline,
    /// Underlying reporting client failure, shown with command-specific guidance.
    #[error("{}", messages::client_error(.0))]
    Client(#[from] Error),
    /// JSON serialization of the command output failed.
    #[error("failed to serialize telemetry output")]
    Serialization,
}

/// Configuration for a CLI integrating with the hosted Sebastian Software
/// reporting and update service.
#[derive(Debug, Clone)]
pub struct HostedCliConfig {
    /// Require the new personal service choice for managed downloads and update notices.
    pub online_services: bool,
    /// Registered tool ID (e.g. `"dalo"`, `"palamedes"`, `"ardo"`).
    pub tool: String,
    /// Running semantic version (e.g. `env!("CARGO_PKG_VERSION")`).
    pub version: String,
    /// Command prefix shown in disclosures and guidance (e.g. `"dalo telemetry"`).
    pub command_name: String,
    /// Short product purpose shown alongside the hosted privacy disclosure.
    pub purpose: String,
    /// Update distribution label (e.g. `"github"`, `"npm"`, `"standalone"`).
    pub distribution: String,
    /// Optional custom service origin (defaults to [`hosted_reporting_origin`]).
    pub origin: Option<String>,
    /// Optional custom personal state root (defaults to [`default_state_root`]).
    pub state_root: Option<PathBuf>,
    /// Optional custom shared v2 profile root (defaults to [`default_shared_profile_root`]).
    pub shared_profile_root: Option<PathBuf>,
    /// Optional custom update cache root (defaults to [`default_cache_root`]).
    pub cache_root: Option<PathBuf>,
    /// Optional host environment variable name that disables telemetry (e.g. `"DALO_TELEMETRY"`).
    pub telemetry_env_var: Option<String>,
    /// Optional host environment variable name that disables service statistics.
    pub service_metrics_env_var: Option<String>,
    /// Optional host environment variable name supplying the isolated CI state directory.
    pub ci_state_dir_env_var: Option<String>,
    /// Pause all network operations while keeping local inspection and recording.
    pub offline: bool,
    /// Host-level analytics opt-out (for example from a flag or config file).
    pub host_telemetry_disabled: bool,
    /// Host-level service-statistics opt-out.
    pub host_service_metrics_disabled: bool,
    /// Allow terminal dialogs when stdin and stderr are interactive terminals.
    pub interactive: bool,
}

impl HostedCliConfig {
    /// Create a hosted CLI configuration with standard defaults.
    pub fn new(
        tool: impl Into<String>,
        version: impl Into<String>,
        command_name: impl Into<String>,
        purpose: impl Into<String>,
    ) -> Self {
        Self {
            online_services: false,
            tool: tool.into(),
            version: version.into(),
            command_name: command_name.into(),
            purpose: purpose.into(),
            distribution: "github".into(),
            origin: None,
            state_root: None,
            shared_profile_root: None,
            cache_root: None,
            telemetry_env_var: None,
            service_metrics_env_var: None,
            ci_state_dir_env_var: None,
            offline: false,
            host_telemetry_disabled: false,
            host_service_metrics_disabled: false,
            interactive: true,
        }
    }

    /// Use the three-way online service dialog and enforce its settings before networking.
    pub fn with_online_services(mut self) -> Self {
        self.online_services = true;
        self
    }

    /// Set the update distribution label (for example `"github"`, `"npm"`, or `"standalone"`).
    pub fn with_distribution(mut self, distribution: impl Into<String>) -> Self {
        self.distribution = distribution.into();
        self
    }

    /// Override the reporting and update service origin (defaults to [`hosted_reporting_origin`]).
    pub fn with_origin(mut self, origin: impl Into<String>) -> Self {
        self.origin = Some(origin.into());
        self
    }

    /// Override the personal reporting state root directory.
    pub fn with_state_root(mut self, root: impl Into<PathBuf>) -> Self {
        self.state_root = Some(root.into());
        self
    }

    /// Override the shared v2 profile root directory.
    pub fn with_shared_profile_root(mut self, root: impl Into<PathBuf>) -> Self {
        self.shared_profile_root = Some(root.into());
        self
    }

    /// Override the update cache root directory.
    pub fn with_cache_root(mut self, root: impl Into<PathBuf>) -> Self {
        self.cache_root = Some(root.into());
        self
    }

    /// Configure a host-specific environment variable name that disables telemetry.
    pub fn with_telemetry_env_var(mut self, name: impl Into<String>) -> Self {
        self.telemetry_env_var = Some(name.into());
        self
    }

    /// Configure a host-specific environment variable name that disables service statistics.
    pub fn with_service_metrics_env_var(mut self, name: impl Into<String>) -> Self {
        self.service_metrics_env_var = Some(name.into());
        self
    }

    /// Configure the environment variable name supplying the isolated per-job CI state directory.
    pub fn with_ci_state_dir_env_var(mut self, name: impl Into<String>) -> Self {
        self.ci_state_dir_env_var = Some(name.into());
        self
    }

    /// Enable or disable offline mode, pausing network I/O while keeping local operations.
    pub fn with_offline(mut self, offline: bool) -> Self {
        self.offline = offline;
        self
    }

    /// Apply a host-level telemetry opt-out flag (for example from a CLI flag or config file).
    pub fn with_host_telemetry_disabled(mut self, disabled: bool) -> Self {
        self.host_telemetry_disabled = disabled;
        self
    }

    /// Apply a host-level service-statistics opt-out flag.
    pub fn with_host_service_metrics_disabled(mut self, disabled: bool) -> Self {
        self.host_service_metrics_disabled = disabled;
        self
    }

    /// Control whether interactive terminal dialogs are allowed when stdin and stderr are terminals.
    pub fn with_interactive(mut self, interactive: bool) -> Self {
        self.interactive = interactive;
        self
    }

    /// Resolved service origin (custom override or the hosted Sebastian Software origin).
    pub fn resolved_origin(&self) -> &str {
        self.origin.as_deref().unwrap_or(hosted_reporting_origin())
    }

    /// Resolved personal reporting state root.
    pub fn resolved_state_root(&self) -> Option<PathBuf> {
        self.state_root
            .clone()
            .or_else(|| default_state_root(&self.tool))
    }

    /// Resolved shared v2 profile root.
    pub fn resolved_shared_profile_root(&self) -> Option<PathBuf> {
        self.shared_profile_root
            .clone()
            .or_else(default_shared_profile_root)
    }

    /// Resolved update cache root.
    pub fn resolved_cache_root(&self) -> Option<PathBuf> {
        self.cache_root
            .clone()
            .or_else(|| default_cache_root(&self.tool))
    }

    fn host_telemetry_vetoed(&self) -> bool {
        self.host_telemetry_disabled
            || self.telemetry_env_var.as_deref().is_some_and(|name| {
                env::var_os(name)
                    .map(|v| v.to_string_lossy().into_owned())
                    .as_deref()
                    .is_some_and(env_flag_disabled)
            })
    }

    fn host_service_metrics_vetoed(&self) -> bool {
        self.host_service_metrics_disabled
            || self.service_metrics_env_var.as_deref().is_some_and(|name| {
                env::var_os(name)
                    .map(|v| v.to_string_lossy().into_owned())
                    .as_deref()
                    .is_some_and(env_flag_disabled)
            })
    }

    fn ci_state_root_from_env(&self) -> Option<PathBuf> {
        let host = self
            .ci_state_dir_env_var
            .as_deref()
            .and_then(env::var_os)
            .filter(|value| !value.is_empty())
            .map(PathBuf::from);
        host.or_else(|| {
            env::var_os("APP_TRACKING_CI_STATE_DIR")
                .filter(|value| !value.is_empty())
                .map(PathBuf::from)
        })
    }

    fn personal_client(&self) -> Result<Client, Error> {
        let root = self.resolved_state_root().ok_or(Error::Configuration)?;
        let policy = policy_from_environment(Policy {
            host_disabled: self.host_telemetry_vetoed(),
            offline: self.offline,
            ..Policy::default()
        });
        let interaction = if self.interactive {
            Interaction::Terminal
        } else {
            Interaction::Never
        };
        let mut client =
            Client::registered(self.resolved_origin(), root, &self.tool, &self.version)?
                .with_policy(policy)
                .with_interaction(interaction);
        if self.online_services {
            client = client.with_online_services();
        }
        if let Some(profile_root) = self.resolved_shared_profile_root() {
            client = client.with_shared_profile_v2(profile_root);
        }
        Ok(client)
    }

    fn personal_status_client(&self) -> Result<Client, Error> {
        let root = self.resolved_state_root().ok_or(Error::Configuration)?;
        let mut policy = policy_from_environment(Policy {
            host_disabled: self.host_telemetry_vetoed(),
            offline: true,
            ..Policy::default()
        });
        policy.ci = false;
        policy.isolated_ci_state = false;
        policy.ci_revision = None;
        Client::registered(self.resolved_origin(), root, &self.tool, &self.version).map(|client| {
            client
                .with_policy(policy)
                .with_interaction(Interaction::Never)
        })
    }

    fn ci_client(&self) -> Result<Client, Error> {
        let mut policy = policy_from_environment(Policy {
            host_disabled: self.host_telemetry_vetoed(),
            offline: self.offline,
            ..Policy::default()
        });
        if !policy.ci || policy.ci_revision.as_deref() != Some(CONSENT_REVISION) {
            return Err(Error::Configuration);
        }
        let raw_ci_root = self.ci_state_root_from_env().ok_or(Error::Configuration)?;
        let default_personal = default_state_root(&self.tool);
        let validated = validate_ci_state_root(&raw_ci_root, default_personal.as_deref())?;
        if let Some(personal) = self.state_root.as_deref() {
            validate_ci_state_root(&validated, Some(personal))?;
        }
        policy.isolated_ci_state = true;
        Ok(
            Client::registered(self.resolved_origin(), validated, &self.tool, &self.version)?
                .with_policy(policy)
                .with_interaction(Interaction::Never),
        )
    }

    /// Build the active reporting client (isolated CI client when running in CI
    /// with a validated CI root and current revision; otherwise the personal client).
    pub fn reporting_client(&self) -> Result<Client, Error> {
        if is_ci_environment()
            && let Ok(client) = self.ci_client()
        {
            return Ok(if self.online_services {
                client.with_online_services()
            } else {
                client
            });
        }
        self.personal_client()
    }

    /// Build the client for withdrawals, disabling, deletion, and delivery of
    /// already persisted requests. Uses the isolated CI client when CI
    /// reporting is configured. Otherwise it acts on the personal state even
    /// when a CI variable is set, so a user's withdrawal never lands in an
    /// unused `ci` namespace. These actions only reduce what is reported.
    fn withdrawal_client(&self) -> Result<Client, Error> {
        if is_ci_environment()
            && let Ok(client) = self.ci_client()
        {
            return Ok(client);
        }
        let client = self.personal_client()?;
        let mut policy = client.policy.clone();
        policy.ci = false;
        policy.isolated_ci_state = false;
        policy.ci_revision = None;
        Ok(client.with_policy(policy))
    }

    /// Resolve effective service-statistics and repository–device eligibility,
    /// always checking personal saved `disabled` state even during CI runs.
    /// Uses a read-only state probe so update checks and status probes never
    /// rewrite or prune local state files.
    pub fn service_statistics_policy(&self) -> ServiceStatisticsPolicy {
        let mut policy = ServiceStatisticsPolicy::from_environment(
            self.host_telemetry_vetoed(),
            self.host_service_metrics_vetoed(),
        );
        match self
            .personal_status_client()
            .and_then(|client| client.status_read_only())
        {
            Ok(personal_status) => {
                policy = policy.with_personal_status(&personal_status);
                if self.online_services
                    && (personal_status.online_services.is_none()
                        || is_ci_environment()
                        || self.offline)
                {
                    return policy.with_state_unavailable();
                }
            }
            Err(_) => {
                return policy.with_state_unavailable();
            }
        }
        if is_ci_environment()
            && let Ok(ci_client) = self.ci_client()
        {
            match ci_client.status_read_only() {
                Ok(ci_status) => {
                    policy = policy.with_status(&ci_status);
                }
                Err(_) => {
                    return policy.with_state_unavailable();
                }
            }
        }
        policy
    }

    /// Build an interactive update client configured with effective service-statistics policy.
    pub fn update_client(&self) -> Result<UpdateClient, crate::Error> {
        let cache = self
            .resolved_cache_root()
            .ok_or(crate::Error::InvalidConfiguration)?;
        let tool = Tool::new(&self.tool, &self.version, &self.distribution, "stable")?;
        let mut client = UpdateClient::new(self.resolved_origin(), cache, tool)?;
        client.hosted = Some(Box::new(self.clone()));
        Ok(client)
    }

    /// Build a CI update client using a separate `ci` cache subdirectory and
    /// effective service-statistics policy.
    pub fn ci_update_client(&self) -> Result<UpdateClient, crate::Error> {
        let cache = self
            .resolved_cache_root()
            .ok_or(crate::Error::InvalidConfiguration)?;
        let tool = Tool::new(&self.tool, &self.version, &self.distribution, "stable")?;
        let mut client = UpdateClient::for_ci(self.resolved_origin(), cache, tool)?;
        client.hosted = Some(Box::new(self.clone()));
        Ok(client)
    }

    /// Spawn the silent CI update background worker when due.
    pub fn spawn_ci_update_check(&self, mode: Mode) -> Result<bool, crate::Error> {
        if self.offline || mode != Mode::Enabled {
            return Ok(false);
        }
        self.ci_update_client()?.spawn_ci_background_check(mode)
    }

    /// Dispatch both internal SDK background workers at the top of `main()`.
    /// Returns `true` when an internal worker ran (the host should exit immediately).
    pub fn handle_internal_workers(&self, args: impl IntoIterator<Item = OsString>) -> bool {
        let mode = if self.offline || self.online_services {
            Mode::Offline
        } else {
            Mode::Enabled
        };
        handle_internal_workers(
            args,
            || self.withdrawal_client(),
            || {
                let policy = self.service_statistics_policy();
                let allow_pair = policy.repository_device_statistics_allowed();
                let updates = self.ci_update_client()?;
                updates.check_silently_with_repository_origin(mode, || {
                    if !allow_pair {
                        return crate::project::Origin::Unavailable;
                    }
                    env::current_dir()
                        .map(|dir| crate::project::git_origin_from_dir(&dir))
                        .unwrap_or(crate::project::Origin::Unavailable)
                })
            },
        )
        .is_some()
    }
}

/// Offer the hosted optional usage-reporting reminder using `config.purpose`
/// and `config.command_name`.
pub fn offer_hosted_opt_in_reminder(config: &HostedCliConfig) -> Result<PermissionOutcome, Error> {
    if config.purpose.trim().is_empty() || config.command_name.trim().is_empty() {
        return Err(Error::Configuration);
    }
    let client = config.reporting_client()?;
    if config.online_services {
        return client.prompt_services(&config.purpose, &config.command_name, false);
    }
    let message = hosted_reporting_reminder_message(&config.purpose, &config.command_name);
    client.request_opt_in_reminder(&message)
}

fn usage_disclosure(config: &HostedCliConfig) -> String {
    format!("{}\n\n{}", config.purpose.trim(), hosted_reporting_notice())
}

fn usage_error(template: &str, values: &[(&str, &str)]) -> TelemetryCommandError {
    TelemetryCommandError::Usage(render(template, values))
}

/// A terminal dialog can run: the host allows it, output is not JSON, this is
/// not CI, and stdin and stderr are terminals. Otherwise only `--accept` can
/// record a choice.
pub(super) fn can_prompt(config: &HostedCliConfig, output_mode: OutputMode) -> bool {
    config.interactive
        && output_mode == OutputMode::Human
        && !is_ci_environment()
        && std::io::stdin().is_terminal()
        && std::io::stderr().is_terminal()
}

fn needs_terminal(config: &HostedCliConfig, action: &str, notice: &str) -> TelemetryCommandError {
    usage_error(
        messages::message("confirmation_needs_terminal"),
        &[
            ("command", &config.command_name),
            ("action", action),
            ("notice", notice),
        ],
    )
}

fn no_answer() -> TelemetryCommandError {
    TelemetryCommandError::Usage(messages::message("no_answer").into())
}

fn ci_state_var(config: &HostedCliConfig) -> &str {
    config
        .ci_state_dir_env_var
        .as_deref()
        .unwrap_or("APP_TRACKING_CI_STATE_DIR")
}

struct SnapshotView {
    snapshot: TelemetryStatusSnapshot,
    profile_lock_busy: bool,
}

fn build_snapshot(
    config: &HostedCliConfig,
    client: &Client,
    read_only: bool,
) -> Result<SnapshotView, Error> {
    let (usage, blocked_by) = client.status_with_block(!read_only)?;
    let history = client.history_status()?;
    let publication = client.public_usage_status()?;
    let (profile, profile_reset_pending, profile_lock_busy) = if is_ci_environment() {
        (
            ProfilePermissionStatus {
                decision: OptInDecision::Undecided,
                pending: false,
                reset_pending: false,
            },
            false,
            false,
        )
    } else {
        match client.profile_status_v2() {
            Ok(profile) => {
                let reset_pending = client.profile_reset_pending_v2().unwrap_or(false);
                (profile, reset_pending, false)
            }
            Err(Error::Busy) => (
                ProfilePermissionStatus {
                    decision: OptInDecision::Undecided,
                    pending: false,
                    reset_pending: false,
                },
                false,
                true,
            ),
            Err(error) => return Err(error),
        }
    };
    let stats_policy = config.service_statistics_policy();
    Ok(SnapshotView {
        snapshot: TelemetryStatusSnapshot {
            tool: config.tool.clone(),
            ci: is_ci_environment(),
            usage,
            history,
            publication,
            profile,
            profile_reset_pending,
            blocked_by,
            service_statistics_allowed: stats_policy.service_statistics_allowed(),
            repository_device_statistics_allowed: stats_policy
                .repository_device_statistics_allowed(),
        },
        profile_lock_busy,
    })
}

fn decision_label(decision: OptInDecision) -> &'static str {
    match decision {
        OptInDecision::Undecided => "undecided",
        OptInDecision::Granted => "granted",
        OptInDecision::Declined => "declined",
    }
}

fn bool_label(value: bool) -> &'static str {
    if value { "true" } else { "false" }
}

fn format_status_human(view: &SnapshotView, command_name: &str) -> String {
    let snapshot = &view.snapshot;
    let status = messages::status;
    let command = ("command", command_name);
    let mut lines = vec![render(status("header"), &[("tool", &snapshot.tool)])];
    lines.push(match snapshot.blocked_by {
        None => status("usage_on").into(),
        Some(block @ (UsageBlock::Declined | UsageBlock::Undecided)) => render(
            status("usage_off"),
            &[("reason", &block_reason(block, command_name))],
        ),
        Some(block) => render(
            status("usage_off_with_choice"),
            &[
                ("reason", &block_reason(block, command_name)),
                ("decision", decision_label(snapshot.usage.decision)),
            ],
        ),
    });
    lines.push(render(
        status("queue"),
        &[
            ("open", &snapshot.usage.open_dimensions.to_string()),
            ("batches", &snapshot.usage.queued_batches.to_string()),
            ("dropped", &snapshot.usage.dropped.to_string()),
        ],
    ));
    lines.push(render(
        status("history"),
        &[
            ("decision", decision_label(snapshot.history.decision)),
            ("pending", bool_label(snapshot.history.pending)),
        ],
    ));
    lines.push(render(
        status("publication"),
        &[
            ("decision", decision_label(snapshot.publication.decision)),
            ("pending", bool_label(snapshot.publication.pending)),
        ],
    ));
    lines.push(if snapshot.ci {
        status("profile_ci").into()
    } else if view.profile_lock_busy {
        status("profile_busy").into()
    } else {
        render(
            status("profile"),
            &[
                ("decision", decision_label(snapshot.profile.decision)),
                ("pending", bool_label(snapshot.profile.pending)),
                ("reset_pending", bool_label(snapshot.profile_reset_pending)),
            ],
        )
    });
    if let Some(saved) = snapshot.usage.online_services {
        lines.push(render(
            status("services"),
            &[
                ("updates", bool_label(saved.updates)),
                ("downloads", bool_label(saved.downloads)),
                command,
            ],
        ));
    }
    if snapshot.service_statistics_allowed {
        lines.push(
            if snapshot.repository_device_statistics_allowed {
                status("service_statistics_on_with_pair")
            } else {
                status("service_statistics_on")
            }
            .into(),
        );
        lines.push(render(status("service_statistics_details"), &[command]));
    } else {
        lines.push(status("service_statistics_off").into());
    }
    if snapshot.ci {
        lines.push(status("ci").into());
        lines.push(render(status("manage_ci"), &[command]));
    } else {
        lines.push(render(status("manage"), &[command]));
    }
    lines.join("\n")
}

/// Render `--json` output. Keys follow `contracts/telemetry-command.json`
/// (snake_case), which the Node.js client mirrors exactly.
pub(super) fn format_json(value: &impl Serialize) -> Result<String, TelemetryCommandError> {
    serde_json::to_string_pretty(value).map_err(|_| TelemetryCommandError::Serialization)
}

/// JSON body printed for `--dry-run` on a mutating action.
pub(super) fn dry_run_json(tool: &str, action: &str) -> serde_json::Value {
    serde_json::json!({
        "dry_run": true,
        "tool": tool,
        "action": action,
    })
}

/// Human text printed for `--dry-run` on a mutating action.
pub(super) fn dry_run_human(config: &HostedCliConfig, action: &str) -> String {
    render(
        messages::message("dry_run"),
        &[
            ("command", &config.command_name),
            ("action", action),
            ("tool", &config.tool),
        ],
    )
}

fn best_effort_sync_withdrawals(config: &HostedCliConfig, client: &Client) {
    if config.offline {
        return;
    }
    if client.public_usage_status().is_ok_and(|s| s.pending) {
        let _ = client.sync_public_usage_permission();
    }
    if client.history_status().is_ok_and(|s| s.pending) {
        let _ = client.sync_history_permission();
    }
    if !is_ci_environment() && client.profile_status_v2().is_ok_and(|s| s.pending) {
        let _ = client.sync_profile_linking_v2();
    }
}

fn render_status(
    config: &HostedCliConfig,
    client: &Client,
    output_mode: OutputMode,
    lead: Option<&str>,
) -> Result<String, TelemetryCommandError> {
    let view = build_snapshot(config, client, false)?;
    match output_mode {
        OutputMode::Json => format_json(&view.snapshot),
        OutputMode::Human => {
            let status = format_status_human(&view, &config.command_name);
            Ok(match lead {
                Some(lead) => format!("{lead}\n\n{status}"),
                None => status,
            })
        }
    }
}

/// Execute a delegated `telemetry` subcommand action and return the rendered
/// stdout text (in human-readable or JSON format).
pub fn execute_telemetry(
    config: &HostedCliConfig,
    action: TelemetryAction,
    output_mode: OutputMode,
) -> Result<String, TelemetryCommandError> {
    execute_telemetry_with_dry_run(config, action, output_mode, false)
}

fn is_mutating(action: TelemetryAction) -> bool {
    !matches!(
        action,
        TelemetryAction::Status
            | TelemetryAction::Preview
            | TelemetryAction::History(ScopeAction::Status)
            | TelemetryAction::Publication(ScopeAction::Status)
            | TelemetryAction::Profile(ProfileAction::Status)
    )
}

fn action_label(action: TelemetryAction) -> &'static str {
    match action {
        TelemetryAction::Services => "services",
        TelemetryAction::Status => "status",
        TelemetryAction::Preview => "preview",
        TelemetryAction::Enable { .. } => "enable",
        TelemetryAction::EnableCi => "enable-ci",
        TelemetryAction::Disable => "disable",
        TelemetryAction::Delete => "delete",
        TelemetryAction::Sync => "sync",
        TelemetryAction::History(ScopeAction::Enable { .. }) => "history enable",
        TelemetryAction::History(ScopeAction::Disable) => "history disable",
        TelemetryAction::History(ScopeAction::Status) => "history status",
        TelemetryAction::History(ScopeAction::Sync) => "history sync",
        TelemetryAction::Publication(ScopeAction::Enable { .. }) => "publication enable",
        TelemetryAction::Publication(ScopeAction::Disable) => "publication disable",
        TelemetryAction::Publication(ScopeAction::Status) => "publication status",
        TelemetryAction::Publication(ScopeAction::Sync) => "publication sync",
        TelemetryAction::Profile(ProfileAction::Enable { .. }) => "profile enable",
        TelemetryAction::Profile(ProfileAction::Disable) => "profile disable",
        TelemetryAction::Profile(ProfileAction::Status) => "profile status",
        TelemetryAction::Profile(ProfileAction::Sync) => "profile sync",
        TelemetryAction::Profile(ProfileAction::Reset { .. }) => "profile reset",
    }
}

/// Execute a delegated `telemetry` subcommand action like [`execute_telemetry`],
/// with the shared `--dry-run` option.
///
/// When `dry_run` is true, mutating actions only describe their planned effect
/// and `status`/`preview` inspect state read-only. No local state is written
/// and no network I/O happens. When `dry_run` is false this is identical to
/// [`execute_telemetry`]. The optional `clap` integration's `run_telemetry`
/// uses this function, so both paths print the same output.
pub fn execute_telemetry_with_dry_run(
    config: &HostedCliConfig,
    action: TelemetryAction,
    output_mode: OutputMode,
    dry_run: bool,
) -> Result<String, TelemetryCommandError> {
    if config.purpose.trim().is_empty() || config.command_name.trim().is_empty() {
        return Err(Error::Configuration.into());
    }
    if dry_run && is_mutating(action) {
        let name = action_label(action);
        return match output_mode {
            OutputMode::Json => format_json(&dry_run_json(&config.tool, name)),
            OutputMode::Human => Ok(dry_run_human(config, name)),
        };
    }
    // Every action except `enable-ci` can fall back to personal state, which
    // needs a resolvable private root. In CI, `enable` and `profile` first
    // explain why they don't apply there, and offline `sync` says it's offline.
    let ci_only_explains = (is_ci_environment()
        && matches!(
            action,
            TelemetryAction::Enable { .. } | TelemetryAction::Profile(_)
        ))
        || (config.offline && action == TelemetryAction::Sync);
    if action != TelemetryAction::EnableCi
        && !ci_only_explains
        && config.resolved_state_root().is_none()
        && !(is_ci_environment() && config.ci_client().is_ok())
    {
        return Err(TelemetryCommandError::Usage(
            messages::error("state_root").into(),
        ));
    }
    let command = config.command_name.as_str();
    match action {
        TelemetryAction::Services => {
            if !config.online_services || !can_prompt(config, output_mode) {
                return Err(TelemetryCommandError::Usage(
                    messages::message("services_unavailable").into(),
                ));
            }
            let client = config.personal_client()?;
            if client.prompt_services(&config.purpose, command, true)?
                == PermissionOutcome::Unavailable
            {
                return Err(no_answer());
            }
            let view = build_snapshot(config, &client, true)?;
            Ok(format_status_human(&view, command))
        }
        TelemetryAction::Status => {
            let client = config.reporting_client()?;
            let view = build_snapshot(config, &client, dry_run)?;
            match output_mode {
                OutputMode::Json => format_json(&view.snapshot),
                OutputMode::Human => Ok(format_status_human(&view, command)),
            }
        }
        TelemetryAction::Preview => {
            let client = config.reporting_client()?;
            let raw = if dry_run {
                client.preview_read_only()?
            } else {
                client.preview()?
            };
            let parsed: serde_json::Value =
                serde_json::from_str(&raw).map_err(|_| TelemetryCommandError::Serialization)?;
            match output_mode {
                OutputMode::Json => format_json(&parsed),
                OutputMode::Human => {
                    let empty_open = parsed["open"].as_array().is_none_or(Vec::is_empty);
                    let empty_batches = parsed["batches"].as_array().is_none_or(Vec::is_empty);
                    if empty_open && empty_batches {
                        Ok(messages::message("preview_empty").into())
                    } else {
                        format_json(&parsed)
                    }
                }
            }
        }
        TelemetryAction::Enable { accept } => {
            if is_ci_environment() {
                return Err(usage_error(
                    messages::message("ci_enable"),
                    &[
                        ("revision", CONSENT_REVISION),
                        ("ci_var", ci_state_var(config)),
                        ("command", command),
                    ],
                ));
            }
            let client = config.personal_client()?;
            // Explain blocks that agreeing can't lift before asking anything.
            if let Some(message) = client
                .enable_block_read_only()?
                .and_then(|block| enable_blocked(block, command, "enable"))
            {
                return Err(TelemetryCommandError::Usage(message));
            }
            let disclosure = usage_disclosure(config);
            let lead = if accept {
                client.set_opt_in(true)?;
                client.set_disabled(false)?;
                // The disclosure was not shown in a dialog, so echo it once.
                format!("{disclosure}\n\n{}", messages::message("enabled"))
            } else {
                if !can_prompt(config, output_mode) {
                    return Err(needs_terminal(config, "enable", &disclosure));
                }
                match client.request_opt_in_in_settings(&disclosure)? {
                    PermissionOutcome::Granted => messages::message("enabled").into(),
                    PermissionOutcome::Declined => messages::message("enable_declined").into(),
                    PermissionOutcome::Unavailable => return Err(no_answer()),
                }
            };
            render_status(config, &client, output_mode, Some(&lead))
        }
        TelemetryAction::EnableCi => {
            let client = config.ci_client().map_err(|_| {
                usage_error(
                    messages::message("ci_requirements"),
                    &[
                        ("revision", CONSENT_REVISION),
                        ("ci_var", ci_state_var(config)),
                    ],
                )
            })?;
            if let Some(message) = client
                .enable_block_read_only()?
                .and_then(|block| enable_blocked(block, command, "enable-ci"))
            {
                return Err(TelemetryCommandError::Usage(message));
            }
            client.enable_ci_reporting(CiConsent::Informed)?;
            render_status(
                config,
                &client,
                output_mode,
                Some(messages::message("ci_enabled")),
            )
        }
        TelemetryAction::Disable => {
            let client = config.withdrawal_client()?;
            client.set_disabled(true)?;
            best_effort_sync_withdrawals(config, &client);
            render_status(
                config,
                &client,
                output_mode,
                Some(messages::message("disabled")),
            )
        }
        TelemetryAction::Delete => {
            let client = config.withdrawal_client()?;
            client.delete()?;
            let view = build_snapshot(config, &client, false)?;
            let handed_off = if config.offline {
                false
            } else {
                client.flush_in_background().unwrap_or(false)
            };
            match output_mode {
                OutputMode::Json => format_json(&serde_json::json!({
                    "deletion_pending": view.snapshot.usage.deletion_pending,
                    "handed_off": handed_off,
                    "status": view.snapshot,
                })),
                OutputMode::Human => {
                    let key = if !view.snapshot.usage.deletion_pending {
                        "delete_nothing_stored"
                    } else if handed_off {
                        "delete_handed_off"
                    } else if config.offline {
                        "delete_offline"
                    } else {
                        "delete_queued"
                    };
                    Ok(format!(
                        "{}\n\n{}",
                        render(messages::message(key), &[("command", command)]),
                        format_status_human(&view, command)
                    ))
                }
            }
        }
        TelemetryAction::Sync => {
            if config.offline {
                return Err(TelemetryCommandError::Offline);
            }
            let client = config.reporting_client()?;
            let history_synced = if client.history_status()?.pending {
                client.sync_history_permission()?
            } else {
                false
            };
            let publication_synced = if client.public_usage_status()?.pending {
                client.sync_public_usage_permission()?
            } else {
                false
            };
            let (profile_synced, profile_reset_synced) = if is_ci_environment() {
                (false, false)
            } else {
                let linked = if client.profile_status_v2()?.pending {
                    client.sync_profile_linking_v2()?
                } else {
                    false
                };
                let reset = if client.profile_reset_pending_v2().unwrap_or(false) {
                    client.sync_profile_reset_v2()?
                } else {
                    false
                };
                (linked, reset)
            };
            let worker_handed_off = client.flush_in_background()?;
            let view = build_snapshot(config, &client, false)?;
            match output_mode {
                OutputMode::Json => format_json(&serde_json::json!({
                    "history_synced": history_synced,
                    "publication_synced": publication_synced,
                    "profile_synced": profile_synced,
                    "profile_reset_synced": profile_reset_synced,
                    "worker_handed_off": worker_handed_off,
                    "status": view.snapshot,
                })),
                OutputMode::Human => Ok(format!(
                    "{}\n\n{}",
                    render(
                        messages::message("sync_complete"),
                        &[
                            ("history", bool_label(history_synced)),
                            ("publication", bool_label(publication_synced)),
                            ("profile", bool_label(profile_synced)),
                            ("profile_reset", bool_label(profile_reset_synced)),
                            ("worker", bool_label(worker_handed_off)),
                        ],
                    ),
                    format_status_human(&view, command)
                )),
            }
        }
        TelemetryAction::History(sub) => execute_history(config, sub, output_mode),
        TelemetryAction::Publication(sub) => execute_publication(config, sub, output_mode),
        TelemetryAction::Profile(sub) => execute_profile(config, sub, output_mode),
    }
}

fn scope_line(key: &str, decision: OptInDecision, pending: bool) -> String {
    render(
        messages::message(key),
        &[
            ("decision", decision_label(decision)),
            ("pending", bool_label(pending)),
        ],
    )
}

/// Record an additional-scope choice from `enable`: `--accept` saves it,
/// otherwise a settings dialog may reconsider an earlier refusal.
#[allow(clippy::too_many_arguments)]
fn choose_scope(
    config: &HostedCliConfig,
    output_mode: OutputMode,
    accept: bool,
    action: &str,
    notice: &str,
    save: impl FnOnce() -> Result<(), Error>,
    request: impl FnOnce() -> Result<PermissionOutcome, Error>,
    sync: impl FnOnce(),
) -> Result<(), TelemetryCommandError> {
    let granted = if accept {
        save()?;
        true
    } else {
        if !can_prompt(config, output_mode) {
            return Err(needs_terminal(config, action, notice));
        }
        match request()? {
            PermissionOutcome::Granted => true,
            PermissionOutcome::Declined => false,
            PermissionOutcome::Unavailable => return Err(no_answer()),
        }
    };
    if granted && !config.offline {
        sync();
    }
    Ok(())
}

/// Echo a scope notice on stdout only when no dialog showed it.
fn with_notice(accept: bool, notice: &str, line: String) -> String {
    if accept {
        format!("{notice}\n\n{line}")
    } else {
        line
    }
}

fn require_usage(
    client: &Client,
    template_key: &str,
    command: &str,
) -> Result<(), TelemetryCommandError> {
    match client.usage_block_read_only()? {
        Some(block) => Err(usage_error(
            messages::message(template_key),
            &[("reason", &block_reason(block, command))],
        )),
        None => Ok(()),
    }
}

fn execute_history(
    config: &HostedCliConfig,
    action: ScopeAction,
    output_mode: OutputMode,
) -> Result<String, TelemetryCommandError> {
    let client = if action == ScopeAction::Disable {
        config.withdrawal_client()?
    } else {
        config.reporting_client()?
    };
    match action {
        ScopeAction::Status => {
            let status = client.history_status()?;
            match output_mode {
                OutputMode::Json => format_json(&status),
                OutputMode::Human => Ok(scope_line(
                    "history_status",
                    status.decision,
                    status.pending,
                )),
            }
        }
        ScopeAction::Enable { accept } => {
            require_usage(&client, "history_requires_usage", &config.command_name)?;
            choose_scope(
                config,
                output_mode,
                accept,
                "history enable",
                HISTORY_NOTICE,
                || client.set_history_opt_in(true),
                || client.request_history_opt_in_in_settings(&config.purpose),
                || {
                    let _ = client.sync_history_permission();
                },
            )?;
            let status = client.history_status()?;
            match output_mode {
                OutputMode::Json => format_json(&status),
                OutputMode::Human => Ok(with_notice(
                    accept,
                    HISTORY_NOTICE,
                    scope_line("history_status", status.decision, status.pending),
                )),
            }
        }
        ScopeAction::Disable => {
            client.set_history_opt_in(false)?;
            best_effort_sync_withdrawals(config, &client);
            let status = client.history_status()?;
            match output_mode {
                OutputMode::Json => format_json(&status),
                OutputMode::Human => Ok(render(
                    messages::message("history_withdrawn"),
                    &[("pending", bool_label(status.pending))],
                )),
            }
        }
        ScopeAction::Sync => {
            if config.offline {
                return Err(TelemetryCommandError::Offline);
            }
            let synced = client.sync_history_permission()?;
            let status = client.history_status()?;
            match output_mode {
                OutputMode::Json => format_json(&serde_json::json!({
                    "synced": synced,
                    "history": status,
                })),
                OutputMode::Human => Ok(render(
                    messages::message("history_sync"),
                    &[
                        ("synced", bool_label(synced)),
                        ("decision", decision_label(status.decision)),
                        ("pending", bool_label(status.pending)),
                    ],
                )),
            }
        }
    }
}

fn execute_publication(
    config: &HostedCliConfig,
    action: ScopeAction,
    output_mode: OutputMode,
) -> Result<String, TelemetryCommandError> {
    let client = if action == ScopeAction::Disable {
        config.withdrawal_client()?
    } else {
        config.reporting_client()?
    };
    match action {
        ScopeAction::Status => {
            let status = client.public_usage_status()?;
            match output_mode {
                OutputMode::Json => format_json(&status),
                OutputMode::Human => Ok(scope_line(
                    "publication_status",
                    status.decision,
                    status.pending,
                )),
            }
        }
        ScopeAction::Enable { accept } => {
            require_usage(&client, "publication_requires_usage", &config.command_name)?;
            if client.history_status()?.decision != OptInDecision::Granted {
                return Err(usage_error(
                    messages::message("publication_requires_history"),
                    &[("command", &config.command_name)],
                ));
            }
            choose_scope(
                config,
                output_mode,
                accept,
                "publication enable",
                PUBLIC_USAGE_NOTICE,
                || client.set_public_usage_opt_in(true),
                || client.request_public_usage_opt_in_in_settings(&config.purpose),
                || {
                    let _ = client.sync_public_usage_permission();
                },
            )?;
            let status = client.public_usage_status()?;
            match output_mode {
                OutputMode::Json => format_json(&status),
                OutputMode::Human => Ok(with_notice(
                    accept,
                    PUBLIC_USAGE_NOTICE,
                    scope_line("publication_status", status.decision, status.pending),
                )),
            }
        }
        ScopeAction::Disable => {
            client.set_public_usage_opt_in(false)?;
            best_effort_sync_withdrawals(config, &client);
            let status = client.public_usage_status()?;
            match output_mode {
                OutputMode::Json => format_json(&status),
                OutputMode::Human => Ok(render(
                    messages::message("publication_withdrawn"),
                    &[("pending", bool_label(status.pending))],
                )),
            }
        }
        ScopeAction::Sync => {
            if config.offline {
                return Err(TelemetryCommandError::Offline);
            }
            let synced = client.sync_public_usage_permission()?;
            let status = client.public_usage_status()?;
            match output_mode {
                OutputMode::Json => format_json(&serde_json::json!({
                    "synced": synced,
                    "publication": status,
                })),
                OutputMode::Human => Ok(render(
                    messages::message("publication_sync"),
                    &[
                        ("synced", bool_label(synced)),
                        ("decision", decision_label(status.decision)),
                        ("pending", bool_label(status.pending)),
                    ],
                )),
            }
        }
    }
}

fn execute_profile(
    config: &HostedCliConfig,
    action: ProfileAction,
    output_mode: OutputMode,
) -> Result<String, TelemetryCommandError> {
    if is_ci_environment() {
        return Err(TelemetryCommandError::Usage(
            messages::message("profile_ci").into(),
        ));
    }
    let client = config.personal_client()?;
    let profile_line = |status: &ProfilePermissionStatus, reset_pending: bool| {
        render(
            messages::message("profile_status"),
            &[
                ("decision", decision_label(status.decision)),
                ("pending", bool_label(status.pending)),
                ("reset_pending", bool_label(reset_pending)),
            ],
        )
    };
    match action {
        ProfileAction::Status => {
            let status = client.profile_status_v2()?;
            let reset_pending = client.profile_reset_pending_v2().unwrap_or(false);
            match output_mode {
                OutputMode::Json => format_json(&serde_json::json!({
                    "profile": status,
                    "profile_reset_pending": reset_pending,
                })),
                OutputMode::Human => Ok(profile_line(&status, reset_pending)),
            }
        }
        ProfileAction::Enable { accept } => {
            require_usage(&client, "profile_requires_usage", &config.command_name)?;
            if config.resolved_shared_profile_root().is_none() {
                return Err(TelemetryCommandError::Usage(
                    messages::message("profile_root_unavailable").into(),
                ));
            }
            if client.profile_reset_pending_v2()? {
                return Err(usage_error(
                    messages::message("profile_reset_pending"),
                    &[("command", &config.command_name)],
                ));
            }
            choose_scope(
                config,
                output_mode,
                accept,
                "profile enable",
                PROFILE_NOTICE,
                || client.set_profile_linking_v2(true),
                || client.request_profile_linking_v2_in_settings(&config.purpose),
                || {
                    let _ = client.sync_profile_linking_v2();
                },
            )?;
            let status = client.profile_status_v2()?;
            match output_mode {
                OutputMode::Json => format_json(&status),
                OutputMode::Human => Ok(with_notice(
                    accept,
                    PROFILE_NOTICE,
                    scope_line("profile_choice", status.decision, status.pending),
                )),
            }
        }
        ProfileAction::Disable => {
            client.set_profile_linking_v2(false)?;
            best_effort_sync_withdrawals(config, &client);
            let status = client.profile_status_v2()?;
            match output_mode {
                OutputMode::Json => format_json(&status),
                OutputMode::Human => Ok(render(
                    messages::message("profile_disabled"),
                    &[
                        ("tool", &config.tool),
                        ("pending", bool_label(status.pending)),
                    ],
                )),
            }
        }
        ProfileAction::Sync => {
            if config.offline {
                return Err(TelemetryCommandError::Offline);
            }
            let synced = client.sync_profile_linking_v2()?;
            let reset_synced = if client.profile_reset_pending_v2().unwrap_or(false) {
                client.sync_profile_reset_v2()?
            } else {
                false
            };
            let status = client.profile_status_v2()?;
            let reset_pending = client.profile_reset_pending_v2().unwrap_or(false);
            match output_mode {
                OutputMode::Json => format_json(&serde_json::json!({
                    "synced": synced,
                    "reset_synced": reset_synced,
                    "profile": status,
                    "profile_reset_pending": reset_pending,
                })),
                OutputMode::Human => Ok(render(
                    messages::message("profile_sync"),
                    &[
                        ("synced", bool_label(synced)),
                        ("reset_synced", bool_label(reset_synced)),
                        ("decision", decision_label(status.decision)),
                        ("pending", bool_label(status.pending)),
                        ("reset_pending", bool_label(reset_pending)),
                    ],
                )),
            }
        }
        ProfileAction::Reset { all_tools } => {
            if !all_tools {
                return Err(usage_error(
                    messages::message("profile_reset_confirm"),
                    &[("command", &config.command_name)],
                ));
            }
            client.request_profile_reset_v2()?;
            let synced = if config.offline {
                false
            } else {
                client.sync_profile_reset_v2().unwrap_or(false)
            };
            let reset_pending = client.profile_reset_pending_v2().unwrap_or(false);
            match output_mode {
                OutputMode::Json => format_json(&serde_json::json!({
                    "reset_synced": synced,
                    "profile_reset_pending": reset_pending,
                })),
                OutputMode::Human => Ok(render(
                    messages::message("profile_reset"),
                    &[
                        ("synced", bool_label(synced)),
                        ("reset_pending", bool_label(reset_pending)),
                    ],
                )),
            }
        }
    }
}
