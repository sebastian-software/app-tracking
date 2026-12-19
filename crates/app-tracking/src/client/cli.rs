//! Optional synchronous CLI integration. Hosts select commands, output, and
//! project scope. Construction does no reporting or permission prompting.

#[cfg(feature = "clap")]
mod clap_args;
pub(super) mod messages;
mod telemetry_command;

use super::{
    BACKGROUND_WORKER_ARGUMENT, Client, Dimensions, Error, OptInDecision, Recorded, Status,
};
use crate::telemetry::Policy;
use std::ffi::{OsStr, OsString};
use std::path::{Component, Path, PathBuf};
use std::{env, fs, io};

pub use super::UsageBlock;
pub use super::hosted::{
    hosted_reporting_notice, hosted_reporting_origin, hosted_reporting_reminder_message,
    hosted_reporting_reminder_template,
};
#[cfg(feature = "clap")]
pub use clap_args::{
    ProfileCommand, ProfileSubcommand, ScopeCommand, ScopeSubcommand, TelemetryCommand,
    TelemetrySubcommand, run_telemetry,
};
pub use telemetry_command::{
    HostedCliConfig, OutputMode, ProfileAction, ScopeAction, TelemetryAction,
    TelemetryCommandError, TelemetryStatusSnapshot, execute_telemetry,
    execute_telemetry_with_dry_run, offer_hosted_opt_in_reminder,
};

/// Reserved host entry point for the silent CI update background worker.
/// Handle this alongside [`BACKGROUND_WORKER_ARGUMENT`] via
/// [`handle_internal_workers`] before parsing normal CLI arguments.
pub const UPDATE_WORKER_ARGUMENT: &str = "--app-tracking-update-worker-v1";

/// Return true when any recognized CI environment variable is set to a truthy
/// value (`CI`, `CONTINUOUS_INTEGRATION`, `GITHUB_ACTIONS`, `GITLAB_CI`,
/// `BUILDKITE`, `CIRCLECI`, `JENKINS_URL`, `TF_BUILD`).
pub fn is_ci_environment() -> bool {
    crate::wire::env_ci()
}

/// Apply the shared CLI environment vetoes to a host policy. Product flags
/// (including offline mode) are supplied by the host. Environment variables
/// alone never authorize reporting.
pub fn policy_from_environment(policy: Policy) -> Policy {
    resolve_policy(policy, |key| {
        env::var_os(key).map(|value| value.into_string().unwrap_or_else(|_| "invalid".into()))
    })
}

fn resolve_policy(mut policy: Policy, read: impl Fn(&str) -> Option<String>) -> Policy {
    let truthy = |key| {
        read(key)
            .as_deref()
            .is_some_and(|value| !matches!(value.to_ascii_lowercase().as_str(), "" | "0" | "false"))
    };
    if let Some(value) = read("APP_TRACKING_TELEMETRY")
        && (value != "on" || policy.telemetry.is_none())
    {
        policy.telemetry = Some(value);
    }
    policy.do_not_track |= truthy("DO_NOT_TRACK");
    policy.ci |= crate::wire::detect_ci(&read);
    policy.ci_revision = read("APP_TRACKING_CI").or(policy.ci_revision);
    policy
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum PathPlatform {
    MacOs,
    Windows,
    Unix,
}

fn current_platform() -> PathPlatform {
    if cfg!(target_os = "macos") {
        PathPlatform::MacOs
    } else if cfg!(windows) {
        PathPlatform::Windows
    } else {
        PathPlatform::Unix
    }
}

fn absolute_clean_env(read: &impl Fn(&str) -> Option<OsString>, key: &str) -> Option<PathBuf> {
    let path = PathBuf::from(read(key)?);
    if !path.is_absolute() || path.components().any(|part| part == Component::ParentDir) {
        return None;
    }
    Some(path)
}

fn resolve_state_root(
    tool: &str,
    platform: PathPlatform,
    read: impl Fn(&str) -> Option<OsString>,
) -> Option<PathBuf> {
    if !super::label(tool, 64) {
        return None;
    }
    if let Some(explicit) = absolute_clean_env(&read, "APP_TRACKING_STATE_DIR") {
        return Some(explicit);
    }
    let base = match platform {
        PathPlatform::Windows => absolute_clean_env(&read, "LOCALAPPDATA")?,
        PathPlatform::MacOs => absolute_clean_env(&read, "XDG_STATE_HOME").or_else(|| {
            absolute_clean_env(&read, "HOME")
                .map(|home| home.join("Library").join("Application Support"))
        })?,
        PathPlatform::Unix => absolute_clean_env(&read, "XDG_STATE_HOME").or_else(|| {
            absolute_clean_env(&read, "HOME").map(|home| home.join(".local").join("state"))
        })?,
    };
    Some(base.join(tool).join("app-tracking"))
}

fn resolve_shared_profile_root(
    platform: PathPlatform,
    read: impl Fn(&str) -> Option<OsString>,
) -> Option<PathBuf> {
    let base = match platform {
        PathPlatform::Windows => absolute_clean_env(&read, "LOCALAPPDATA")?,
        PathPlatform::MacOs => absolute_clean_env(&read, "XDG_STATE_HOME").or_else(|| {
            absolute_clean_env(&read, "HOME")
                .map(|home| home.join("Library").join("Application Support"))
        })?,
        PathPlatform::Unix => absolute_clean_env(&read, "XDG_STATE_HOME").or_else(|| {
            absolute_clean_env(&read, "HOME").map(|home| home.join(".local").join("state"))
        })?,
    };
    Some(base.join("sebastian-software").join("app-tracking"))
}

fn resolve_cache_root(
    tool: &str,
    platform: PathPlatform,
    read: impl Fn(&str) -> Option<OsString>,
) -> Option<PathBuf> {
    if !super::label(tool, 64) {
        return None;
    }
    let base = match platform {
        PathPlatform::Windows => absolute_clean_env(&read, "LOCALAPPDATA")?,
        PathPlatform::MacOs => absolute_clean_env(&read, "XDG_CACHE_HOME").or_else(|| {
            absolute_clean_env(&read, "HOME").map(|home| home.join("Library").join("Caches"))
        })?,
        PathPlatform::Unix => absolute_clean_env(&read, "XDG_CACHE_HOME")
            .or_else(|| absolute_clean_env(&read, "HOME").map(|home| home.join(".cache")))?,
    };
    Some(base.join(tool))
}

/// Resolve a per-tool reporting root using the current platform conventions.
/// Honors `APP_TRACKING_STATE_DIR` and explicit `XDG_STATE_HOME` overrides.
/// Computes a path without creating any files.
pub fn default_state_root(tool: &str) -> Option<PathBuf> {
    resolve_state_root(tool, current_platform(), |key| env::var_os(key))
}

/// Resolve the shared v2 profile root across Sebastian Software tools using
/// the current platform conventions. Honors explicit `XDG_STATE_HOME` overrides.
/// Computes a path without creating any files.
pub fn default_shared_profile_root() -> Option<PathBuf> {
    resolve_shared_profile_root(current_platform(), |key| env::var_os(key))
}

/// Resolve a per-tool update cache root using the current platform conventions.
/// Honors explicit `XDG_CACHE_HOME` overrides. Computes a path without creating
/// any files.
pub fn default_cache_root(tool: &str) -> Option<PathBuf> {
    resolve_cache_root(tool, current_platform(), |key| env::var_os(key))
}

/// Evaluate whether functional update-request service statistics and
/// repository–device pair statistics are permitted under the shared privacy
/// contract.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ServiceStatisticsPolicy {
    /// Personal service permissions. Absence never permits a repository-device hash.
    pub online_services: Option<super::OnlineServices>,
    /// A personal grant never authorizes pair collection in CI.
    pub ci: bool,
    /// Whether `DO_NOT_TRACK` is active in the environment.
    pub do_not_track: bool,
    /// Raw `APP_TRACKING_TELEMETRY` environment value when present.
    pub telemetry: Option<String>,
    /// Whether the host disabled telemetry via its own flag, config, or environment variable.
    pub host_telemetry_disabled: bool,
    /// Whether service statistics were disabled via host settings or `APP_TRACKING_SERVICE_STATISTICS`.
    pub host_service_metrics_disabled: bool,
    /// Whether the user's personal state has reporting disabled.
    pub personal_disabled: bool,
    /// Whether the active (personal or CI) reporting state is disabled.
    pub active_disabled: bool,
    /// Saved opt-in decision from the inspected reporting status.
    pub decision: OptInDecision,
    /// Whether opt-in collection is currently active under the inspected status.
    pub collect_opt_in: bool,
    /// Whether authenticated remote deletion is currently pending.
    pub deletion_pending: bool,
    /// Whether saved reporting state could not be inspected safely (fail closed).
    pub state_unavailable: bool,
    /// Whether a legacy v1 telemetry store vetoes service statistics.
    pub legacy_blocks_service_statistics: bool,
    /// Whether a legacy v1 telemetry store vetoes repository–device statistics.
    pub legacy_blocks_repository_device: bool,
}

impl Default for ServiceStatisticsPolicy {
    fn default() -> Self {
        Self {
            online_services: None,
            ci: false,
            do_not_track: false,
            telemetry: None,
            host_telemetry_disabled: false,
            host_service_metrics_disabled: false,
            personal_disabled: false,
            active_disabled: false,
            decision: OptInDecision::Undecided,
            collect_opt_in: false,
            deletion_pending: false,
            state_unavailable: false,
            legacy_blocks_service_statistics: false,
            legacy_blocks_repository_device: false,
        }
    }
}

pub(crate) fn env_flag_disabled(value: &str) -> bool {
    matches!(
        value.trim().to_ascii_lowercase().as_str(),
        "0" | "false" | "off" | "no" | "disabled"
    )
}

impl ServiceStatisticsPolicy {
    /// Resolve environment-level service-statistics vetoes (`DO_NOT_TRACK`,
    /// `APP_TRACKING_TELEMETRY`, `APP_TRACKING_SERVICE_STATISTICS`) alongside
    /// host-specific telemetry and service-statistics opt-out flags.
    pub fn from_environment(
        host_telemetry_disabled: bool,
        host_service_metrics_disabled: bool,
    ) -> Self {
        Self::from_env_reader(
            host_telemetry_disabled,
            host_service_metrics_disabled,
            |key| env::var_os(key).map(|v| v.to_string_lossy().into_owned()),
        )
    }

    /// Resolve environment vetoes using a caller-provided reader (useful for tests).
    pub fn from_env_reader(
        host_telemetry_disabled: bool,
        host_service_metrics_disabled: bool,
        read: impl Fn(&str) -> Option<String>,
    ) -> Self {
        let do_not_track = read("DO_NOT_TRACK")
            .as_deref()
            .is_some_and(|v| !matches!(v.trim().to_ascii_lowercase().as_str(), "" | "0" | "false"));
        let telemetry = read("APP_TRACKING_TELEMETRY");
        let shared_service_disabled = read("APP_TRACKING_SERVICE_STATISTICS")
            .as_deref()
            .is_some_and(env_flag_disabled);
        Self {
            ci: crate::wire::detect_ci(read),
            do_not_track,
            telemetry,
            host_telemetry_disabled,
            host_service_metrics_disabled: host_service_metrics_disabled || shared_service_disabled,
            ..Self::default()
        }
    }

    /// Apply the active reporting client's status.
    pub fn with_status(mut self, status: &Status) -> Self {
        self.online_services = self.online_services.or(status.online_services);
        self.active_disabled |= status.disabled;
        if status.decision != OptInDecision::Undecided {
            self.decision = status.decision;
        }
        self.collect_opt_in |= status.collect_opt_in;
        self.deletion_pending |= status.deletion_pending;
        self
    }

    /// Apply the user's personal reporting status. A personal `disabled` veto
    /// suppresses service statistics everywhere, including CI runs. The pair
    /// requires its own personal grant.
    pub fn with_personal_status(mut self, status: &Status) -> Self {
        self.online_services = status.online_services;
        self.personal_disabled |= status.disabled;
        if status.decision != OptInDecision::Undecided {
            self.decision = status.decision;
        }
        self.collect_opt_in |= status.collect_opt_in;
        self.deletion_pending |= status.deletion_pending;
        self
    }

    /// Fail closed when saved reporting state could not be inspected safely.
    pub fn with_state_unavailable(mut self) -> Self {
        self.state_unavailable = true;
        self
    }

    /// Optional hook for tools migrating from legacy v1 telemetry state.
    pub fn with_legacy_status(
        mut self,
        blocks_service_statistics: bool,
        blocks_repository_device: bool,
    ) -> Self {
        self.legacy_blocks_service_statistics |= blocks_service_statistics;
        self.legacy_blocks_repository_device |= blocks_repository_device;
        self
    }

    /// Return true when extended update-request service statistics (version, OS,
    /// CI flag, Node.js major) may be sent with update checks.
    pub fn service_statistics_allowed(&self) -> bool {
        self.online_services
            .is_none_or(|c| c.updates && c.statistics)
            && !self.state_unavailable
            && !self.do_not_track
            && self.telemetry.as_deref().is_none_or(|v| v == "on")
            && !self.host_telemetry_disabled
            && !self.host_service_metrics_disabled
            && !self.personal_disabled
            && !self.active_disabled
            && !self.legacy_blocks_service_statistics
    }

    /// Only a separate, explicit personal choice authorizes the repository-device hash.
    pub fn repository_device_statistics_allowed(&self) -> bool {
        self.service_statistics_allowed()
            && !self.ci
            && self.online_services.is_some_and(|c| c.repository_device)
            && !self.deletion_pending
            && !self.legacy_blocks_repository_device
    }
}

/// Validate an existing private CI directory selected for this job. A CI root
/// must be separate from the personal state tree. On Unix the directory must
/// be owned by the current user and grant no group or other permissions.
pub fn validate_ci_state_root(root: &Path, personal: Option<&Path>) -> Result<PathBuf, Error> {
    if !root.is_absolute() || root.components().any(|part| part == Component::ParentDir) {
        return Err(Error::Configuration);
    }
    let root = root.components().collect::<PathBuf>();
    let metadata = fs::symlink_metadata(&root).map_err(|_| Error::State)?;
    if !metadata.is_dir() {
        return Err(Error::State);
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::{MetadataExt, PermissionsExt};
        if metadata.permissions().mode() & 0o077 != 0
            || metadata.uid() != rustix::process::geteuid().as_raw()
        {
            return Err(Error::State);
        }
    }
    let canonical = fs::canonicalize(root).map_err(|_| Error::State)?;
    if let Some(personal) = personal {
        let personal = canonical_prefix(personal)?;
        if canonical.starts_with(&personal) || personal.starts_with(&canonical) {
            return Err(Error::Configuration);
        }
    }
    Ok(canonical)
}

fn canonical_prefix(path: &Path) -> Result<PathBuf, Error> {
    if !path.is_absolute() || path.components().any(|part| part == Component::ParentDir) {
        return Err(Error::Configuration);
    }
    match fs::canonicalize(path) {
        Ok(path) => Ok(path),
        Err(error) if error.kind() == io::ErrorKind::NotFound && !path.is_symlink() => {
            let parent = path.parent().ok_or(Error::State)?;
            Ok(canonical_prefix(parent)?.join(path.file_name().ok_or(Error::State)?))
        }
        Err(_) => Err(Error::State),
    }
}

/// Outcome of dispatching an internal SDK background worker at startup.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum WorkerDispatch {
    /// Ran the reporting background worker; boolean indicates whether work was delivered.
    Reporting(bool),
    /// Ran the silent CI update background worker.
    Update,
}

/// Run this before the host parses normal CLI options. Arguments start after
/// `argv[0]`. Only a matching reserved argument builds a reporting client.
pub fn handle_worker(
    args: impl IntoIterator<Item = OsString>,
    client: impl FnOnce() -> Result<Client, Error>,
) -> Option<Result<bool, Error>> {
    let mut args = args.into_iter();
    if args.next().as_deref() != Some(OsStr::new(BACKGROUND_WORKER_ARGUMENT)) {
        return None;
    }
    let nonce = args.next();
    Some(
        nonce
            .as_deref()
            .and_then(OsStr::to_str)
            .filter(|_| args.next().is_none())
            .ok_or(Error::Background)
            .and_then(|nonce| client()?.run_background_worker(nonce)),
    )
}

fn map_telemetry_error(error: crate::telemetry::Error) -> Error {
    match error {
        crate::telemetry::Error::Busy => Error::Busy,
        crate::telemetry::Error::Clock => Error::Clock,
        crate::telemetry::Error::Randomness => Error::Randomness,
        crate::telemetry::Error::Configuration => Error::Configuration,
        crate::telemetry::Error::Background => Error::Background,
        _ => Error::State,
    }
}

fn map_update_error(error: crate::Error) -> Error {
    match error {
        crate::Error::InvalidConfiguration => Error::Configuration,
        crate::Error::Cache => Error::State,
        crate::Error::Network | crate::Error::InvalidResponse => Error::Network,
        crate::Error::HttpStatus(status) => Error::HttpStatus(status),
        crate::Error::Background => Error::Background,
    }
}

/// Run this before the host parses normal CLI options when supporting a legacy
/// `telemetry-v1` stream alongside unified reporting. Arguments start after
/// `argv[0]`. Applies the reporting client's saved `disabled` opt-out before
/// any legacy network delivery.
pub fn handle_legacy_worker(
    args: impl IntoIterator<Item = OsString>,
    clients: impl FnOnce() -> Result<(Client, crate::telemetry::Client), Error>,
) -> Option<Result<crate::telemetry::RunResult, Error>> {
    let mut args = args.into_iter();
    if args.next().as_deref() != Some(OsStr::new(crate::telemetry::BACKGROUND_WORKER_ARGUMENT)) {
        return None;
    }
    let token = args.next();
    Some(
        token
            .as_deref()
            .and_then(OsStr::to_str)
            .filter(|_| args.next().is_none())
            .ok_or(Error::Background)
            .and_then(|token| {
                let (reporting, legacy) = clients()?;
                let mut policy = reporting.policy.clone();
                policy.host_disabled |= reporting.status_read_only().map_or(true, |s| s.disabled);
                legacy
                    .run_background_worker(&policy, token)
                    .map_err(map_telemetry_error)
            }),
    )
}

/// Unified startup dispatcher for both the reporting background worker
/// ([`BACKGROUND_WORKER_ARGUMENT`]) and the silent CI update worker
/// ([`UPDATE_WORKER_ARGUMENT`]). Call at the top of `main()` before CLI parsing
/// with `std::env::args_os().skip(1)`. Neither closure runs for normal commands.
pub fn handle_internal_workers(
    args: impl IntoIterator<Item = OsString>,
    reporting_client: impl FnOnce() -> Result<Client, Error>,
    update_worker: impl FnOnce() -> Result<(), crate::Error>,
) -> Option<Result<WorkerDispatch, Error>> {
    let mut args = args.into_iter();
    let first = args.next()?;
    if first == OsStr::new(BACKGROUND_WORKER_ARGUMENT) {
        let nonce = args.next();
        return Some(
            nonce
                .as_deref()
                .and_then(OsStr::to_str)
                .filter(|_| args.next().is_none())
                .ok_or(Error::Background)
                .and_then(|nonce| reporting_client()?.run_background_worker(nonce))
                .map(WorkerDispatch::Reporting),
        );
    }
    if first == OsStr::new(UPDATE_WORKER_ARGUMENT) {
        if args.next().is_some() {
            return Some(Err(Error::Background));
        }
        return Some(
            update_worker()
                .map(|()| WorkerDispatch::Update)
                .map_err(map_update_error),
        );
    }
    None
}

/// Outcome of a CLI observation against a registered metric.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum InvocationRecorded {
    /// One observation attempt reached the reporting client.
    Reporting(Recorded),
    /// This lifecycle already attempted an observation.
    AlreadyRecorded,
    /// The host already completed this invocation.
    Completed,
}

/// One explicit deletion request and its local worker handoff.
pub struct DeletionRequest {
    /// Persisted status captured before the worker can acquire the state lock.
    pub status: Status,
    /// Whether the client handed off work. Delivery remains pending until the
    /// service acknowledges it.
    pub handed_off: Result<bool, Error>,
}

/// One command's reporting lifecycle. Recording and completion stay silent.
/// The host owns command output and exit status. When a wrapper launches a
/// native command, choose one reporting owner.
pub struct CliClient {
    reporting: Client,
    legacy: Option<crate::telemetry::Client>,
    recorded: bool,
    completed: bool,
    flush_due: bool,
    legacy_handled: bool,
    observed_reporting: Option<Status>,
    observed_legacy_blocks_repo_device: Option<bool>,
}

impl CliClient {
    /// Use an existing configured client and its current storage namespace.
    pub fn new(reporting: Client) -> Self {
        Self {
            reporting,
            legacy: None,
            recorded: false,
            completed: false,
            flush_due: true,
            legacy_handled: false,
            observed_reporting: None,
            observed_legacy_blocks_repo_device: None,
        }
    }

    /// Coordinate a legacy `telemetry-v1` stream alongside unified reporting.
    /// Each invocation counts in at most one stream: unified reporting when its
    /// grant collects or its deletion is pending, otherwise legacy.
    pub fn with_legacy_stream(mut self, legacy: crate::telemetry::Client) -> Self {
        self.legacy = Some(legacy);
        self
    }

    /// Return the reporting status observed during [`Self::record_invocation`],
    /// if an observation has already run.
    pub fn observed_status(&self) -> Option<&Status> {
        self.observed_reporting.as_ref()
    }

    /// Return whether an observed legacy stream blocks
    /// repository–device statistics (opted in, declined, withdrawn, or deleting).
    pub fn observed_legacy_blocks_repository_device(&self) -> Option<bool> {
        self.observed_legacy_blocks_repo_device
    }

    /// Build a [`ServiceStatisticsPolicy`] from the status already observed
    /// during [`Self::record_invocation`] without reopening state files.
    pub fn service_statistics_policy(
        &self,
        host_telemetry_disabled: bool,
        host_service_metrics_disabled: bool,
    ) -> ServiceStatisticsPolicy {
        let mut policy = ServiceStatisticsPolicy::from_environment(
            host_telemetry_disabled,
            host_service_metrics_disabled,
        );
        if let Some(status) = &self.observed_reporting {
            policy = policy.with_status(status);
        } else {
            return policy.with_state_unavailable();
        }
        if let Some(blocks_repo_device) = self.observed_legacy_blocks_repo_device {
            policy = policy.with_legacy_status(false, blocks_repo_device);
        }
        policy
    }

    /// Count at most once. The metric and dimensions must match the catalog.
    /// This call neither prompts nor performs network requests.
    pub fn record_invocation(
        &mut self,
        metric: &str,
        dimensions: Dimensions,
    ) -> Result<InvocationRecorded, Error> {
        if !self
            .reporting
            .metrics
            .get(metric)
            .is_some_and(|definition| definition.valid(&dimensions))
        {
            return Err(Error::Configuration);
        }
        if self.completed {
            return Ok(InvocationRecorded::Completed);
        }
        if std::mem::replace(&mut self.recorded, true) {
            return Ok(InvocationRecorded::AlreadyRecorded);
        }
        let command_category = dimensions.get("command").cloned();
        let observed = self.reporting.record_observed(metric, || dimensions)?;
        let unified_active = observed.recorded != Recorded::Suppressed
            || observed.status.collect_opt_in
            || observed.status.deletion_pending;
        self.observed_reporting = Some(observed.status.clone());
        self.flush_due = observed.flush_due;

        if unified_active || self.legacy.is_none() {
            return Ok(InvocationRecorded::Reporting(observed.recorded));
        }

        let legacy = self.legacy.as_ref().expect("checked is_some above");
        let mut legacy_policy = self.reporting.policy.clone();
        legacy_policy.host_disabled |= observed.status.disabled;
        let command = command_category.as_deref().unwrap_or("other");
        let legacy_dir = legacy.cache_directory(&legacy_policy);
        let project_dir = self.reporting.project_directory().map(Path::to_path_buf);
        let (result, blocks_repo_device) = legacy
            .run_in_background_observed(
                &legacy_policy,
                Some(crate::telemetry::Invocation {
                    command,
                    tool_version: &self.reporting.version,
                }),
                || {
                    if let Some(dir) = project_dir {
                        crate::project::cache::cached_identify(&legacy_dir, &dir)
                    } else {
                        crate::project::identify(true, || {
                            self.reporting.resolve_project_for_legacy()
                        })
                    }
                },
                false,
            )
            .map_err(map_telemetry_error)?;
        self.legacy_handled = true;
        self.flush_due = false;
        self.observed_legacy_blocks_repo_device = Some(blocks_repo_device);
        Ok(InvocationRecorded::Reporting(if result.counted {
            Recorded::Counted
        } else {
            Recorded::Suppressed
        }))
    }

    /// Schedule due work at most once without waiting for delivery.
    pub fn complete(&mut self) -> Result<bool, Error> {
        if std::mem::replace(&mut self.completed, true) {
            return Ok(false);
        }
        if self.legacy_handled || !self.flush_due {
            return Ok(false);
        }
        self.reporting.flush_in_background()
    }

    /// Inspect the ordinary reporting decision and queue.
    pub fn status(&self) -> Result<Status, Error> {
        self.reporting.status()
    }

    /// Inspect local payloads without their credentials.
    pub fn preview(&self) -> Result<String, Error> {
        self.reporting.preview()
    }

    /// Ask for a fresh choice from explicit settings, with the SDK dialog.
    pub fn request_reporting_opt_in_in_settings(
        &self,
        reason: &str,
    ) -> Result<super::PermissionOutcome, Error> {
        self.reporting.request_opt_in_in_settings(reason)
    }

    /// Apply the operator's explicit informed CI choice. Configure a validated
    /// per-job root and the current revision first. Use only from a dedicated
    /// settings action, never on an ordinary CI command.
    pub fn enable_ci_reporting(&self) -> Result<Status, Error> {
        self.reporting
            .enable_ci_reporting(super::CiConsent::Informed)
    }

    /// Withdraw ordinary permission and discard unsent usage, synchronizing
    /// any pending additional-permission withdrawals best-effort when online.
    pub fn withdraw_reporting(&self) -> Result<Status, Error> {
        self.reporting.set_opt_in(false)?;
        self.sync_withdrawals();
        self.status()
    }

    /// Disable reporting and discard unsent usage, synchronizing any pending
    /// additional-permission withdrawals best-effort when online.
    pub fn disable_reporting(&self) -> Result<Status, Error> {
        self.reporting.set_disabled(true)?;
        self.sync_withdrawals();
        self.status()
    }

    fn sync_withdrawals(&self) {
        if self.reporting.policy.offline {
            return;
        }
        if self
            .reporting
            .public_usage_status()
            .is_ok_and(|s| s.pending)
        {
            let _ = self.reporting.sync_public_usage_permission();
        }
        if self.reporting.history_status().is_ok_and(|s| s.pending) {
            let _ = self.reporting.sync_history_permission();
        }
        if !self.reporting.policy.ci
            && self.reporting.profile_v2_root.is_some()
            && self.reporting.profile_status_v2().is_ok_and(|s| s.pending)
        {
            let _ = self.reporting.sync_profile_linking_v2();
        }
    }

    /// Persist deletion before attempting a worker handoff. Retry an existing
    /// request without clearing its backoff or claiming acknowledgement.
    pub fn delete_reporting(&self) -> Result<DeletionRequest, Error> {
        self.reporting.delete()?;
        let status = self.status()?;
        Ok(DeletionRequest {
            status,
            handed_off: self.reporting.flush_in_background(),
        })
    }
}

#[cfg(test)]
mod tests;
