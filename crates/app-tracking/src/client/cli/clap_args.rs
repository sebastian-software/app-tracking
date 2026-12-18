//! Optional `clap` derive integration for embedding the entire `telemetry`
//! subcommand tree in English Rust CLIs.

use super::{
    HostedCliConfig, OutputMode, ProfileAction, ScopeAction, TelemetryAction,
    TelemetryCommandError,
    telemetry_command::{dry_run_human, dry_run_json, execute_telemetry_with_dry_run, format_json},
};
use clap::{Args, Subcommand};

/// Embeddable `clap` arguments for a host's `telemetry` subcommand.
#[derive(Debug, Clone, Args)]
pub struct TelemetryCommand {
    /// Selected `telemetry` subcommand; defaults to `status` when omitted.
    #[command(subcommand)]
    pub action: Option<TelemetrySubcommand>,
}

/// Top-level `telemetry` subcommands. Their descriptions match the `commands`
/// list in `contracts/telemetry-command-messages.json`, which the Node.js help uses.
#[derive(Debug, Clone, Subcommand)]
pub enum TelemetrySubcommand {
    /// Inspect usage reporting, optional permissions, and update-check statistics.
    Status,
    /// Preview locally queued unsent usage data (credentials omitted).
    Preview,
    /// Enable optional usage reporting after reviewing the disclosure.
    Enable {
        /// Confirm informed consent non-interactively after reviewing the disclosure.
        #[arg(long)]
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
    History(ScopeCommand),
    /// Manage optional public monthly usage totals.
    Publication(ScopeCommand),
    /// Manage optional local cross-tool profile linking.
    Profile(ProfileCommand),
}

/// Arguments for `telemetry history` and `telemetry publication`.
#[derive(Debug, Clone, Args)]
pub struct ScopeCommand {
    /// Selected scope subcommand; defaults to `status` when omitted.
    #[command(subcommand)]
    pub action: Option<ScopeSubcommand>,
}

/// Subcommands for `telemetry history` and `telemetry publication`.
#[derive(Debug, Clone, Subcommand)]
pub enum ScopeSubcommand {
    /// Enable this optional scope after reviewing its disclosure.
    Enable {
        /// Confirm informed consent non-interactively.
        #[arg(long)]
        accept: bool,
    },
    /// Withdraw this optional scope.
    Disable,
    /// Show the current status of this scope.
    Status,
    /// Synchronize a pending choice with the service.
    Sync,
}

/// Arguments for `telemetry profile`.
#[derive(Debug, Clone, Args)]
pub struct ProfileCommand {
    /// Selected profile subcommand; defaults to `status` when omitted.
    #[command(subcommand)]
    pub action: Option<ProfileSubcommand>,
}

/// Subcommands for `telemetry profile`.
#[derive(Debug, Clone, Subcommand)]
pub enum ProfileSubcommand {
    /// Enable local cross-tool profile linking for this tool.
    Enable {
        /// Confirm informed consent non-interactively.
        #[arg(long)]
        accept: bool,
    },
    /// Unlink this tool from the shared local profile.
    Disable,
    /// Show the current profile linking status.
    Status,
    /// Synchronize pending profile linking or reset changes with the service.
    Sync,
    /// Reset the shared local profile across all linked tools on this machine.
    Reset {
        /// Confirm resetting the shared profile for all linked tools.
        #[arg(long)]
        all_tools: bool,
    },
}

impl From<&ScopeSubcommand> for ScopeAction {
    fn from(value: &ScopeSubcommand) -> Self {
        match value {
            ScopeSubcommand::Enable { accept } => Self::Enable { accept: *accept },
            ScopeSubcommand::Disable => Self::Disable,
            ScopeSubcommand::Status => Self::Status,
            ScopeSubcommand::Sync => Self::Sync,
        }
    }
}

impl From<&ProfileSubcommand> for ProfileAction {
    fn from(value: &ProfileSubcommand) -> Self {
        match value {
            ProfileSubcommand::Enable { accept } => Self::Enable { accept: *accept },
            ProfileSubcommand::Disable => Self::Disable,
            ProfileSubcommand::Status => Self::Status,
            ProfileSubcommand::Sync => Self::Sync,
            ProfileSubcommand::Reset { all_tools } => Self::Reset {
                all_tools: *all_tools,
            },
        }
    }
}

impl TelemetryCommand {
    /// Convert parsed `clap` arguments into the core [`TelemetryAction`].
    pub fn to_action(&self) -> TelemetryAction {
        match &self.action {
            None | Some(TelemetrySubcommand::Status) => TelemetryAction::Status,
            Some(TelemetrySubcommand::Preview) => TelemetryAction::Preview,
            Some(TelemetrySubcommand::Enable { accept }) => {
                TelemetryAction::Enable { accept: *accept }
            }
            Some(TelemetrySubcommand::EnableCi) => TelemetryAction::EnableCi,
            Some(TelemetrySubcommand::Disable) => TelemetryAction::Disable,
            Some(TelemetrySubcommand::Delete) => TelemetryAction::Delete,
            Some(TelemetrySubcommand::Sync) => TelemetryAction::Sync,
            Some(TelemetrySubcommand::History(scope)) => TelemetryAction::History(
                scope
                    .action
                    .as_ref()
                    .map_or(ScopeAction::Status, ScopeAction::from),
            ),
            Some(TelemetrySubcommand::Publication(scope)) => TelemetryAction::Publication(
                scope
                    .action
                    .as_ref()
                    .map_or(ScopeAction::Status, ScopeAction::from),
            ),
            Some(TelemetrySubcommand::Profile(profile)) => TelemetryAction::Profile(
                profile
                    .action
                    .as_ref()
                    .map_or(ProfileAction::Status, ProfileAction::from),
            ),
        }
    }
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

/// Execute a parsed [`TelemetryCommand`] using [`super::execute_telemetry`].
/// When `dry_run` is true, mutating actions describe their planned effect
/// without writing local state or performing network I/O.
pub fn run_telemetry(
    config: &HostedCliConfig,
    command: &TelemetryCommand,
    json: bool,
    dry_run: bool,
) -> Result<String, TelemetryCommandError> {
    let action = command.to_action();
    let mode = if json {
        OutputMode::Json
    } else {
        OutputMode::Human
    };
    if dry_run && is_mutating(action) {
        let name = action_label(action);
        if json {
            return format_json(&dry_run_json(&config.tool, name));
        }
        return Ok(dry_run_human(config, name));
    }
    execute_telemetry_with_dry_run(config, action, mode, dry_run)
}
