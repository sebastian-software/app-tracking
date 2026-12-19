//! Unified counter and resource client with library-owned persistent settings.
//!
//! `request_opt_in` owns the permission dialog and saved choice. The optional
//! `request_opt_in_reminder` repeats a deferred choice with increasing delays; `record`
//! and `download` apply the saved choice. `set_opt_in` supports explicit settings changes.
//! Metrics declare their collection route and finite dimensions at construction.
//! Import/construction never collects information or creates state. Reporting
//! uses the event-batch contract, independently of the legacy CLI-only API.

pub mod cli;
mod download;
mod history;
mod hosted;
mod online;
pub use online::OnlineServices;
mod permission;
mod profile;
mod profile_v2;
mod public_usage;
mod state;
mod system;
mod worker;

pub use download::{
    Cancellation, DownloadOptions, Resource, SignedResource, VerifiedDownload, download,
    download_signed,
};
pub use history::{HISTORY_CONSENT_REVISION, HISTORY_NOTICE, HistoryPermissionStatus};
pub use hosted::{
    CiConsent, HostedOptions, hosted_reporting_notice, hosted_reporting_origin,
    hosted_reporting_reminder_message, hosted_reporting_reminder_template,
};
pub use permission::{Interaction, OptInDecision, PermissionOutcome, UsageBlock};
pub use profile::{PROFILE_CONSENT_REVISION, PROFILE_NOTICE, ProfilePermissionStatus};
pub use public_usage::{
    PUBLIC_USAGE_CONSENT_REVISION, PUBLIC_USAGE_NOTICE, PublicUsagePermissionStatus,
};
#[cfg(unix)]
pub(crate) use state::check_parent_safety;
pub(crate) use state::{private_file, read_private_file};
pub(crate) use system::update_platform;
pub use system::{LinuxInfo, SystemInfo};
pub use worker::BACKGROUND_WORKER_ARGUMENT;

use crate::telemetry::Policy;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use state::{State, Store};
use std::collections::{BTreeMap, BTreeSet};
use std::path::PathBuf;
use std::sync::{Mutex, OnceLock, TryLockError};

/// Finite categorical values only; the metric definition validates every key.
pub type Dimensions = BTreeMap<String, String>;

const MAX_SESSION_COUNTS: usize = 4096;

/// Per-metric policy, not a per-call override of the saved user decision.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum Collection {
    /// Collected by default unless reporting is disabled, vetoed, or pending deletion.
    OptOut,
    /// Collected only after an active explicit opt-in decision for the current scope.
    OptIn,
}

/// Level of bounded system metadata attached to a [`Metric`].
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum SystemContext {
    /// Attach no operating system or hardware metadata.
    #[default]
    None,
    /// OS family and executable architecture.
    Platform,
    /// Also coarse OS version and CPU family/generation.
    Full,
}

/// A counter definition shared with the receiver's registered metric catalog.
#[derive(Debug, Clone, Serialize)]
pub struct Metric {
    id: String,
    collection: Collection,
    dimensions: BTreeMap<String, Vec<String>>,
    system: SystemContext,
    project: bool,
}

impl Metric {
    /// Create a counter metric definition with a validated identifier and collection route.
    pub fn counter(id: &str, collection: Collection) -> Result<Self, Error> {
        if !label(id, 64) {
            return Err(Error::Configuration);
        }
        Ok(Self {
            id: id.into(),
            collection,
            dimensions: BTreeMap::new(),
            system: SystemContext::None,
            project: false,
        })
    }

    /// Add one required dimension with an explicit, bounded value vocabulary.
    pub fn dimension(mut self, name: &str, values: &[&str]) -> Result<Self, Error> {
        if !label(name, 32)
            || self.dimensions.len() >= 8
            || self.dimensions.contains_key(name)
            || values.is_empty()
            || values.len() > 256
            || values.iter().any(|v| !label(v, 64))
        {
            return Err(Error::Configuration);
        }
        let mut allowed: Vec<_> = values.iter().map(|s| (*s).to_owned()).collect();
        allowed.sort();
        allowed.dedup();
        if allowed.len() != values.len() {
            return Err(Error::Configuration);
        }
        self.dimensions.insert(name.into(), allowed);
        Ok(self)
    }

    /// Set the bounded [`SystemContext`] level collected for this metric.
    pub fn system_context(mut self, context: SystemContext) -> Self {
        self.system = context;
        self
    }

    /// Enable hashed repository project identity for this opt-in metric.
    /// Returns [`Error::Configuration`] when `collection` is not [`Collection::OptIn`].
    pub fn project_context(mut self) -> Result<Self, Error> {
        if self.collection != Collection::OptIn {
            return Err(Error::Configuration);
        }
        self.project = true;
        Ok(self)
    }

    fn valid(&self, values: &Dimensions) -> bool {
        values.len() == self.dimensions.len()
            && self
                .dimensions
                .iter()
                .all(|(key, allowed)| values.get(key).is_some_and(|value| allowed.contains(value)))
    }
}

/// Errors returned by [`Client`] reporting, consent, and verified download operations.
#[derive(Debug, thiserror::Error)]
#[non_exhaustive]
pub enum Error {
    /// Invalid origin URL, tool slug, semantic version, metric definition, or resource descriptor.
    #[error("invalid client, metric, or resource configuration")]
    Configuration,
    /// Private local state directory or file is unreadable, unsafe, or corrupt.
    #[error("private client state unavailable or invalid")]
    State,
    /// Another process holds the local client state or profile lock.
    #[error("client state is busy")]
    Busy,
    /// System clock is outside the supported Unix timestamp range.
    #[error("client clock outside supported range")]
    Clock,
    /// Operating system cryptographic randomness source failed.
    #[error("secure randomness unavailable")]
    Randomness,
    /// A previous expired or unconfirmed identity must be deleted before renewing consent.
    #[error("delete the previous reporting identity before renewing an expired grant")]
    PreviousIdentity,
    /// Detached background reporting worker could not be spawned.
    #[error("background reporting worker unavailable")]
    Background,
    /// Requested additional permission (history, public usage, or profile) lacks an active prerequisite grant.
    #[error("additional permission requires an active usage-reporting grant")]
    AdditionalPermission,
    /// Interactive terminal permission dialog could not read input or write output.
    #[error("permission dialog input or output unavailable")]
    Interaction,
    /// Operation requires network access while offline mode is active.
    #[error("resource unavailable in offline mode")]
    Offline,
    /// Verified resource download was cancelled via [`Cancellation::cancel`].
    #[error("resource download cancelled")]
    Cancelled,
    /// Network request failed or exceeded its deadline.
    #[error("resource request failed or exceeded its deadline")]
    Network,
    /// Remote server returned an unexpected HTTP status code.
    #[error("resource server returned HTTP {0}")]
    HttpStatus(u16),
    /// Downloaded resource failed byte-length, size-limit, or SHA-256 verification.
    #[error("resource size or SHA-256 verification failed")]
    Integrity,
    /// Temporary file storage for a verified download could not be created or accessed.
    #[error("temporary resource storage unavailable")]
    DownloadStorage,
}

/// Outcome of a single counter observation recorded with [`Client::record`].
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Recorded {
    /// The observation was accepted and incremented in local state.
    Counted,
    /// The observation was suppressed by saved consent, disable state, or process policy.
    Suppressed,
    /// Local open-dimension capacity was reached and the observation was accounted as dropped.
    CapacityReached,
}

/// Result of attempting a counter once per client instance.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum OnceRecorded {
    /// The observation was accepted for the first time in this client instance.
    Counted,
    /// This metric and dimension combination was already counted by this client instance.
    AlreadyCounted,
    /// The observation was suppressed by saved consent, disable state, or process policy.
    Suppressed,
    /// Local open-dimension capacity was reached and the observation was accounted as dropped.
    CapacityReached,
}

/// Local snapshot of reporting consent, disable flags, and queued unsent data.
#[derive(Debug, Clone, Serialize)]
pub struct Status {
    /// Saved personal online preferences. Ordinary reporting uses the existing decision.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub online_services: Option<OnlineServices>,
    /// Whether the saved opt-in choice is currently enabled (`true`).
    pub opt_in: bool,
    /// Saved opt-in decision (`undecided`, `granted`, or `declined`).
    pub decision: OptInDecision,
    /// Whether opt-in metrics can currently be collected under saved state and process policy.
    pub collect_opt_in: bool,
    /// Whether reporting is disabled in saved local state.
    pub disabled: bool,
    /// Whether authenticated remote deletion is queued and awaiting confirmation.
    pub deletion_pending: bool,
    /// Number of distinct open metric-dimension buckets awaiting batching.
    pub open_dimensions: usize,
    /// Number of sealed event batches queued for background delivery.
    pub queued_batches: usize,
    /// Total number of observations dropped due to local queue capacity limits.
    pub dropped: u64,
}

type ProjectSource = Box<dyn FnOnce() -> crate::project::RepositoryContext + Send>;

pub(super) struct ObservedInvocation {
    pub recorded: Recorded,
    pub status: Status,
    pub flush_due: bool,
}

/// A single tool/service/profile. Clone-free construction has no side effects.
pub struct Client {
    origin: String,
    directory: PathBuf,
    tool: String,
    version: String,
    metrics: BTreeMap<String, Metric>,
    opt_in_scope: String,
    session_counts: Mutex<BTreeSet<[u8; 32]>>,
    policy: Policy,
    interaction: Interaction,
    manage_online_services: bool,
    system: OnceLock<SystemInfo>,
    project: OnceLock<Option<crate::project::ProjectIdentity>>,
    project_source: Mutex<Option<ProjectSource>>,
    project_directory: Option<PathBuf>,
    profile_root: Option<PathBuf>,
    profile_v2_root: Option<PathBuf>,
}

impl std::fmt::Debug for Client {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str("Client([redacted configuration])")
    }
}

pub(super) fn label(value: &str, max: usize) -> bool {
    !value.is_empty()
        && value.len() <= max
        && value.as_bytes()[0].is_ascii_lowercase()
        && value
            .bytes()
            .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b"._-".contains(&b))
}

pub(super) fn endpoint(value: &str, origin_only: bool) -> bool {
    let Ok(uri) = value.parse::<ureq::http::Uri>() else {
        return false;
    };
    let loopback = uri
        .host()
        .unwrap_or("")
        .trim_start_matches('[')
        .trim_end_matches(']')
        .parse::<std::net::IpAddr>()
        .is_ok_and(|ip| ip.is_loopback());
    (uri.scheme_str() == Some("https") || (uri.scheme_str() == Some("http") && loopback))
        && uri.authority().is_some_and(|a| !a.as_str().contains('@'))
        && uri.query().is_none()
        && !value.contains('#')
        && (!origin_only || uri.path() == "/")
}

pub(super) fn now() -> Result<u64, Error> {
    let duration = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map_err(|_| Error::Clock)?;
    u64::try_from(duration.as_millis()).map_err(|_| Error::Clock)
}

pub(super) fn random() -> Result<String, Error> {
    let mut bytes = [0; 32];
    getrandom::fill(&mut bytes).map_err(|_| Error::Randomness)?;
    Ok(bytes.iter().map(|b| format!("{b:02x}")).collect())
}

pub(super) fn hash(bytes: &[u8]) -> String {
    Sha256::digest(bytes)
        .iter()
        .map(|b| format!("{b:02x}"))
        .collect()
}

impl Client {
    /// Use the shipped product definitions. A matching server catalog must be
    /// deployed before emitting newly registered metrics.
    pub fn registered(
        origin: &str,
        state_root: impl Into<PathBuf>,
        tool: &str,
        version: &str,
    ) -> Result<Self, Error> {
        #[derive(Deserialize)]
        struct Definition {
            collection: Collection,
            dimensions: BTreeMap<String, Vec<String>>,
            system: SystemContext,
            #[serde(default)]
            project: bool,
        }
        #[derive(Deserialize)]
        struct Catalog {
            tools: BTreeMap<String, BTreeMap<String, Definition>>,
        }
        static PARSED: OnceLock<Option<BTreeMap<String, Vec<Metric>>>> = OnceLock::new();
        let tools = PARSED
            .get_or_init(|| {
                let catalog: Catalog =
                    serde_json::from_str(include_str!("../../fixtures/event-catalog.json")).ok()?;
                let mut parsed = BTreeMap::new();
                for (tool_id, definitions) in catalog.tools {
                    let mut metrics = Vec::new();
                    for (id, definition) in definitions {
                        let mut metric = Metric::counter(&id, definition.collection)
                            .ok()?
                            .system_context(definition.system);
                        if definition.project {
                            metric = metric.project_context().ok()?;
                        }
                        for (name, values) in definition.dimensions {
                            let refs: Vec<_> = values.iter().map(String::as_str).collect();
                            metric = metric.dimension(&name, &refs).ok()?;
                        }
                        metrics.push(metric);
                    }
                    parsed.insert(tool_id, metrics);
                }
                Some(parsed)
            })
            .as_ref()
            .ok_or(Error::Configuration)?;
        let metrics = tools.get(tool).ok_or(Error::Configuration)?.clone();
        Self::new(origin, state_root, tool, version, metrics)
    }

    /// Construct a client for a specific service origin, private state directory,
    /// tool identifier, semantic version, and metric catalog.
    /// Construction validates inputs and performs no disk or network I/O.
    pub fn new(
        origin: &str,
        state_root: impl Into<PathBuf>,
        tool: &str,
        version: &str,
        metrics: impl IntoIterator<Item = Metric>,
    ) -> Result<Self, Error> {
        if !endpoint(origin, true)
            || !label(tool, 64)
            || version.len() > 128
            || !version.is_ascii()
            || semver::Version::parse(version).is_err()
            || !version
                .split(['.', '-', '+'])
                .take(3)
                .all(|part| part.len() <= 10)
        {
            return Err(Error::Configuration);
        }
        let mut catalog = BTreeMap::new();
        for metric in metrics {
            if (metric.collection == Collection::OptOut && metric.system != SystemContext::None)
                || catalog.len() >= 128
                || catalog.insert(metric.id.clone(), metric).is_some()
            {
                return Err(Error::Configuration);
            }
        }
        let origin = origin.trim_end_matches('/').to_owned();
        let opt_in_scope = hash(
            &serde_json::to_vec(
                &catalog
                    .values()
                    .filter(|m| m.collection == Collection::OptIn)
                    .collect::<Vec<_>>(),
            )
            .map_err(|_| Error::Configuration)?,
        );
        let directory = state_root
            .into()
            .join(hash(origin.as_bytes()))
            .join(tool)
            .join("events-v1");
        Ok(Self {
            origin,
            directory,
            tool: tool.into(),
            version: version.into(),
            metrics: catalog,
            opt_in_scope,
            session_counts: Mutex::default(),
            policy: Policy::default(),
            interaction: Interaction::Terminal,
            manage_online_services: false,
            system: OnceLock::new(),
            project: OnceLock::new(),
            project_source: Mutex::new(None),
            project_directory: None,
            profile_root: None,
            profile_v2_root: None,
        })
    }

    /// Process-level restrictions; settings and grants remain library-owned.
    pub fn with_policy(mut self, policy: Policy) -> Self {
        if self.policy.ci != policy.ci {
            self.session_counts = Mutex::default();
        }
        if self.policy.ci {
            self.directory.pop();
        }
        if policy.ci {
            self.directory = self.directory.join("ci");
        }
        self.policy = policy;
        self
    }

    /// Resolve the consuming project lazily, once, after effective opt-in.
    pub fn with_project_context(
        mut self,
        source: impl FnOnce() -> crate::project::RepositoryContext + Send + 'static,
    ) -> Self {
        self.project_source = Mutex::new(Some(Box::new(source)));
        self.project_directory = None;
        self.project = OnceLock::new();
        self
    }

    /// Resolve the consuming project lazily from `directory` after effective opt-in,
    /// using a private stat-validated cache of normalized project hashes.
    /// Raw URLs and local paths are never written to disk.
    pub fn with_project_directory(mut self, directory: impl Into<PathBuf>) -> Self {
        self.project_directory = Some(directory.into());
        self.project_source = Mutex::new(None);
        self.project = OnceLock::new();
        self
    }

    fn scope(&self) -> String {
        format!(
            "{}\n{}\n{}",
            self.origin,
            self.tool,
            if self.policy.ci { "ci" } else { "local" }
        )
    }

    fn veto(&self) -> bool {
        self.policy.do_not_track
            || self.policy.host_disabled
            || self.policy.telemetry.as_deref().is_some_and(|s| s != "on")
            || (self.policy.ci
                && (!self.policy.isolated_ci_state
                    || self.policy.ci_revision.as_deref()
                        != Some(crate::telemetry::CONSENT_REVISION)))
    }

    fn allowed(&self, state: &State, collection: Collection) -> bool {
        !self.veto()
            && !state.disabled
            && !state.deleting
            && (collection == Collection::OptOut
                || (state.opt_in == Some(true)
                    && state.opt_in_scope.as_ref() == Some(&self.opt_in_scope)
                    && state.identity.as_ref().is_some_and(|id| {
                        now().is_ok_and(|at| {
                            let activity = id.consented_at.max(id.last_accepted_at).min(at);
                            at - activity < 7_776_000_000
                        })
                    })))
    }

    /// Persist an explicit decision. False selects the baseline route and
    /// removes unsent opt-in data; it never enables a declined metric by fallback.
    pub fn set_opt_in(&self, enabled: bool) -> Result<(), Error> {
        let mut store = if enabled {
            Store::open(self, true)?.ok_or(Error::State)?
        } else {
            Store::open_for_privacy_control(self)?
        };
        let _network = store.network_guard()?;
        if enabled || store.state.deleting {
            self.save_choice(&mut store, enabled)
        } else {
            self.save_settings_choice(&mut store, false)
        }
    }

    fn save_choice(&self, store: &mut Store, enabled: bool) -> Result<(), Error> {
        if self.apply_choice(&mut store.state, enabled)? {
            store.save()?;
        }
        if !enabled {
            crate::project::cache::remove_cache(&self.directory);
        }
        Ok(())
    }

    fn apply_choice(&self, state: &mut State, enabled: bool) -> Result<bool, Error> {
        if enabled
            && (state.deleting
                || state.identity.as_ref().is_some_and(|id| {
                    now().is_ok_and(|at| {
                        at.saturating_sub(id.consented_at.max(id.last_accepted_at)) >= 7_776_000_000
                    })
                }))
        {
            return Err(Error::PreviousIdentity);
        }
        if state.opt_in == Some(enabled)
            && (!enabled || state.opt_in_scope.as_ref() == Some(&self.opt_in_scope))
        {
            return Ok(false);
        }
        state.opt_in = Some(enabled);
        state.opt_in_scope = enabled.then(|| self.opt_in_scope.clone());
        state.generation = state.generation.saturating_add(1);
        state.job = None;
        if enabled {
            if state.identity.is_none() {
                state.identity = Some(state::Identity {
                    id: random()?,
                    token: random()?,
                    consented_at: now()?,
                    last_accepted_at: 0,
                });
            }
        } else {
            state.withdraw_history()?;
            state.withdraw_profile()?;
            state.retain(Collection::OptOut);
        }
        Ok(true)
    }

    fn save_settings_choice(&self, store: &mut Store, enabled: bool) -> Result<(), Error> {
        if !self.apply_choice(&mut store.state, enabled)? {
            // An explicit setting supersedes an unanswered dialog even when
            // the user reaffirms the saved decision.
            store.state.generation = store.state.generation.saturating_add(1);
            store.state.job = None;
        }
        if enabled {
            store.state.disabled = false;
        }
        store.save()?;
        if !enabled {
            crate::project::cache::remove_cache(&self.directory);
        }
        Ok(())
    }

    /// Stop collection and request authenticated deletion. The background worker
    /// retries bounded deletion pages; settings remain disabled afterward. A
    /// pending request keeps its current retry schedule.
    pub fn delete(&self) -> Result<(), Error> {
        let mut store = Store::open_for_privacy_control(self)?;
        let _network = store.network_guard()?;
        if store.state.deleting {
            return Ok(());
        }
        if store.state.online_services_v1.is_some() {
            store.state.online_services_v1 = Some(OnlineServices::default());
        }
        store.state.opt_in = Some(false);
        store.state.withdraw_history()?;
        store.state.withdraw_profile()?;
        store.state.disabled = true;
        store.state.clear();
        store.state.deleting = store.state.identity.is_some();
        store.state.generation = store.state.generation.saturating_add(1);
        store.state.next_attempt = 0;
        store.save()?;
        crate::project::cache::remove_cache(&self.directory);
        Ok(())
    }

    /// Persist an analytics opt-out covering both collection routes.
    pub fn set_disabled(&self, disabled: bool) -> Result<(), Error> {
        let mut store = if disabled {
            Store::open_for_privacy_control(self)?
        } else {
            Store::open(self, true)?.ok_or(Error::State)?
        };
        let _network = store.network_guard()?;
        store.state.disabled = disabled;
        store.state.generation = store.state.generation.saturating_add(1);
        store.state.job = None;
        if disabled {
            if let Some(choice) = &mut store.state.online_services_v1 {
                choice.statistics = false;
                choice.repository_device = false;
            }
            store.state.withdraw_history()?;
            store.state.withdraw_profile()?;
            store.state.clear();
        }
        store.save()?;
        if disabled {
            crate::project::cache::remove_cache(&self.directory);
        }
        Ok(())
    }

    /// Inspect saved consent, policy eligibility, and local queue counts without network I/O.
    pub fn status(&self) -> Result<Status, Error> {
        let store = self.inspect()?;
        Ok(self.status_of(store.as_ref().map(|s| &s.state)))
    }

    pub(super) fn status_read_only(&self) -> Result<Status, Error> {
        let store = self.inspect_with_save(false)?;
        Ok(self.status_of(store.as_ref().map(|s| &s.state)))
    }

    /// Explain why opt-in collection is off without writing local state.
    /// Returns `None` exactly when [`Status::collect_opt_in`] is true.
    pub(crate) fn usage_block_read_only(&self) -> Result<Option<UsageBlock>, Error> {
        let store = self.inspect_with_save(false)?;
        Ok(self.usage_block_of(store.as_ref().map(|s| &s.state)))
    }

    /// Status and its block reason from one state snapshot, so they agree.
    pub(crate) fn status_with_block(
        &self,
        save: bool,
    ) -> Result<(Status, Option<UsageBlock>), Error> {
        let store = self.inspect_with_save(save)?;
        let state = store.as_ref().map(|s| &s.state);
        let block = self.usage_block_of(state);
        let mut status = self.status_of(state);
        // One eligibility decision, so a clock tick can't split the two.
        status.collect_opt_in = block.is_none();
        Ok((status, block))
    }

    /// The block an explicit enable can't lift by agreeing. Unlike the status
    /// reason, an expired identity wins over a saved refusal or disable,
    /// because a new grant needs the old identity deleted first.
    pub(crate) fn enable_block_read_only(&self) -> Result<Option<UsageBlock>, Error> {
        let store = self.inspect_with_save(false)?;
        let state = store.as_ref().map(|s| &s.state);
        let block = self.usage_block_of(state);
        if matches!(
            block,
            Some(
                UsageBlock::DeletionPending
                    | UsageBlock::DoNotTrack
                    | UsageBlock::Environment
                    | UsageBlock::HostSetting
            )
        ) {
            return Ok(block);
        }
        let expired = state.and_then(|s| s.identity.as_ref()).is_some_and(|id| {
            now().is_ok_and(|at| {
                at.saturating_sub(id.consented_at.max(id.last_accepted_at)) >= 7_776_000_000
            })
        });
        Ok(if expired {
            Some(UsageBlock::Expired)
        } else {
            block
        })
    }

    fn usage_block_of(&self, state: Option<&State>) -> Option<UsageBlock> {
        if state.is_some_and(|s| s.deleting) {
            return Some(UsageBlock::DeletionPending);
        }
        if self.policy.do_not_track {
            return Some(UsageBlock::DoNotTrack);
        }
        if self.policy.telemetry.as_deref().is_some_and(|s| s != "on") {
            return Some(UsageBlock::Environment);
        }
        if self.policy.host_disabled {
            return Some(UsageBlock::HostSetting);
        }
        if self.policy.ci
            && (!self.policy.isolated_ci_state
                || self.policy.ci_revision.as_deref() != Some(crate::telemetry::CONSENT_REVISION))
        {
            return Some(UsageBlock::CiAuthorization);
        }
        let Some(state) = state else {
            return Some(UsageBlock::Undecided);
        };
        if state.disabled {
            return Some(UsageBlock::Disabled);
        }
        match state.opt_in {
            None => return Some(UsageBlock::Undecided),
            Some(false) => return Some(UsageBlock::Declined),
            Some(true) => {}
        }
        if self.allowed(state, Collection::OptIn) {
            return None;
        }
        let expired = state.identity.as_ref().is_some_and(|id| {
            now().is_ok_and(|at| {
                let activity = id.consented_at.max(id.last_accepted_at).min(at);
                at - activity >= 7_776_000_000
            })
        });
        Some(if expired {
            UsageBlock::Expired
        } else {
            UsageBlock::ConsentOutdated
        })
    }

    fn status_of(&self, state: Option<&State>) -> Status {
        Status {
            online_services: state.and_then(|s| s.online_services_v1),
            opt_in: state.is_some_and(|s| s.opt_in == Some(true)),
            decision: OptInDecision::from(state.and_then(|s| s.opt_in)),
            collect_opt_in: state.is_some_and(|s| self.allowed(s, Collection::OptIn)),
            disabled: state.is_some_and(|s| s.disabled),
            deletion_pending: state.is_some_and(|s| s.deleting),
            open_dimensions: state.map_or(0, |s| s.open.len()),
            queued_batches: state.map_or(0, |s| s.batches.len()),
            dropped: state.map_or(0, |s| s.dropped),
        }
    }

    /// Local payload inspection. Never includes the reporting credential.
    pub fn preview(&self) -> Result<String, Error> {
        self.preview_with_save(true)
    }

    pub(super) fn preview_read_only(&self) -> Result<String, Error> {
        self.preview_with_save(false)
    }

    fn preview_with_save(&self, save: bool) -> Result<String, Error> {
        let store = self.inspect_with_save(save)?;
        let open: Vec<_> = store
            .as_ref()
            .map(|s| s.state.open.values().collect())
            .unwrap_or_default();
        let batches: Vec<serde_json::Value> = store
            .as_ref()
            .map(|s| {
                s.state
                    .batches
                    .iter()
                    .map(|b| serde_json::from_str(&b.body).map_err(|_| Error::State))
                    .collect()
            })
            .transpose()?
            .unwrap_or_default();
        serde_json::to_string(&serde_json::json!({"open": open, "batches": batches}))
            .map_err(|_| Error::State)
    }

    fn inspect(&self) -> Result<Option<Store>, Error> {
        self.inspect_with_save(true)
    }

    fn inspect_with_save(&self, save: bool) -> Result<Option<Store>, Error> {
        let Some(mut store) = Store::open(self, false)? else {
            return Ok(None);
        };
        store.state.prune(now()? / 86_400_000);
        if !store.state.deleting {
            if self.veto() || store.state.disabled {
                store.state.clear();
            } else if !self.allowed(&store.state, Collection::OptIn) {
                store.state.retain(Collection::OptOut);
            }
        }
        if save {
            store.save()?;
        }
        Ok(Some(store))
    }

    /// Return a registered value or the catalog's `other` bucket. Unknown metric
    /// and dimension names or categories without that fallback return `None`.
    pub fn category_or_other(&self, metric: &str, dimension: &str, value: &str) -> Option<&str> {
        let categories = self.metrics.get(metric)?.dimensions.get(dimension)?;
        categories
            .iter()
            .find(|candidate| candidate.as_str() == value)
            .or_else(|| {
                categories
                    .iter()
                    .find(|candidate| candidate.as_str() == "other")
            })
            .map(String::as_str)
    }

    /// Count a registered opt-in observation at most once per client instance.
    ///
    /// The metric and its complete dimension set identify the observation.
    /// Only a persisted increment consumes it. A suppressed observation or
    /// failed write remains eligible on a later call. A new client starts a
    /// new session. Concurrent callers may receive `Error::Busy` and retry.
    pub fn record_once(&self, metric: &str, values: Dimensions) -> Result<OnceRecorded, Error> {
        let definition = self.metrics.get(metric).ok_or(Error::Configuration)?;
        if definition.collection != Collection::OptIn || !definition.valid(&values) {
            return Err(Error::Configuration);
        }
        let mut counts = self
            .session_counts
            .try_lock()
            .map_err(|error| match error {
                TryLockError::WouldBlock => Error::Busy,
                TryLockError::Poisoned(_) => Error::State,
            })?;
        let key = serde_json::to_vec(&(metric, &values)).map_err(|_| Error::State)?;
        let key: [u8; 32] = Sha256::digest(key).into();
        if counts.contains(&key) {
            return Ok(OnceRecorded::AlreadyCounted);
        }
        if counts.len() >= MAX_SESSION_COUNTS {
            return Ok(OnceRecorded::CapacityReached);
        }
        Ok(match self.record(metric, || values)? {
            Recorded::Counted => {
                counts.insert(key);
                OnceRecorded::Counted
            }
            Recorded::Suppressed => OnceRecorded::Suppressed,
            Recorded::CapacityReached => OnceRecorded::CapacityReached,
        })
    }

    pub(super) fn resolve_project_for_legacy(&self) -> crate::project::RepositoryContext {
        if let Some(source) = self.project_source.lock().ok().and_then(|mut s| s.take()) {
            return source();
        }
        if let Some(dir) = &self.project_directory {
            return crate::project::discover_repository_context(dir);
        }
        crate::project::RepositoryContext {
            origin: crate::project::Origin::Unavailable,
            package_json: None,
        }
    }

    pub(super) fn project_directory(&self) -> Option<&std::path::Path> {
        self.project_directory.as_deref()
    }

    pub(super) fn resolve_project(&self) -> Option<&crate::project::ProjectIdentity> {
        self.project
            .get_or_init(|| {
                if let Some(dir) = &self.project_directory {
                    return crate::project::cache::cached_identify(&self.directory, dir);
                }
                self.project_source.lock().ok().and_then(|mut source| {
                    source
                        .take()
                        .and_then(|source| crate::project::identify(true, source))
                })
            })
            .as_ref()
    }

    /// Count locally. The closure and system collectors run only after gating.
    /// Network delivery is scheduled separately with `flush_in_background`.
    pub fn record(
        &self,
        metric: &str,
        values: impl FnOnce() -> Dimensions,
    ) -> Result<Recorded, Error> {
        self.record_inner(metric, values, false)
            .map(|observed| observed.recorded)
    }

    /// Perform one state access that applies vetoes, records when permitted,
    /// and returns the observed status and whether background delivery is due.
    pub(super) fn record_observed(
        &self,
        metric: &str,
        values: impl FnOnce() -> Dimensions,
    ) -> Result<ObservedInvocation, Error> {
        self.record_inner(metric, values, true)
    }

    fn record_inner(
        &self,
        metric: &str,
        values: impl FnOnce() -> Dimensions,
        observe_on_veto: bool,
    ) -> Result<ObservedInvocation, Error> {
        const DAY_MS: u64 = 86_400_000;
        let flush_or_clamp_due = |timestamp: u64, next_attempt: u64| {
            timestamp >= next_attempt || next_attempt > timestamp.saturating_add(DAY_MS)
        };
        let definition = self.metrics.get(metric).ok_or(Error::Configuration)?;
        if self.is_background_worker() {
            return Ok(ObservedInvocation {
                recorded: Recorded::Suppressed,
                status: self.status_of(None),
                flush_due: false,
            });
        }
        if self.veto() {
            if !observe_on_veto {
                return Ok(ObservedInvocation {
                    recorded: Recorded::Suppressed,
                    status: self.status_of(None),
                    flush_due: false,
                });
            }
            let store = self.inspect()?;
            let status = self.status_of(store.as_ref().map(|s| &s.state));
            let flush_due = !self.policy.offline
                && store.as_ref().is_some_and(|s| {
                    s.state.deleting
                        && now().is_ok_and(|t| flush_or_clamp_due(t, s.state.next_attempt))
                });
            return Ok(ObservedInvocation {
                recorded: Recorded::Suppressed,
                status,
                flush_due,
            });
        }
        // Opt-out metrics may create state, but opt-in probes never do so.
        let Some(mut store) = Store::open(self, definition.collection == Collection::OptOut)?
        else {
            return Ok(ObservedInvocation {
                recorded: Recorded::Suppressed,
                status: self.status_of(None),
                flush_due: false,
            });
        };
        let timestamp = now()?;
        if !self.allowed(&store.state, definition.collection) {
            let status = self.status_of(Some(&store.state));
            let flush_due = !self.policy.offline
                && store.state.deleting
                && flush_or_clamp_due(timestamp, store.state.next_attempt);
            return Ok(ObservedInvocation {
                recorded: Recorded::Suppressed,
                status,
                flush_due,
            });
        }
        let values = values();
        if !definition.valid(&values) {
            return Err(Error::Configuration);
        }
        let system = match definition.system {
            SystemContext::None => None,
            SystemContext::Platform => Some(system::platform_context()),
            SystemContext::Full => Some(self.system.get_or_init(system::detect).clone()),
        };
        let day = timestamp / DAY_MS;
        if store.state.open.values().any(|row| row.day > day)
            || store.state.batches.iter().any(|batch| batch.day > day)
        {
            return Err(Error::Clock);
        }
        store.state.prune(day);
        let project = if definition.project && definition.collection == Collection::OptIn {
            self.resolve_project()
        } else {
            None
        };
        let row = state::Row {
            day,
            metric: metric.into(),
            collection: definition.collection,
            tool_version: self.version.clone(),
            dimensions: values,
            system,
            project_id: project.map(|p| p.hash().to_owned()),
            project_id_version: project.map(|p| p.normalization_version()),
            count: 1,
        };
        let key = serde_json::to_string(&row).map_err(|_| Error::State)?;
        let total: u64 = store
            .state
            .open
            .values()
            .filter(|r| r.day == day)
            .map(|r| u64::from(r.count))
            .sum();
        let outcome = if total >= 10_000_000 {
            Recorded::CapacityReached
        } else if let Some(existing) = store.state.open.get_mut(&key) {
            if existing.count >= 1_000_000 {
                Recorded::CapacityReached
            } else {
                existing.count += 1;
                Recorded::Counted
            }
        } else if store.state.open.len() >= 4096 {
            Recorded::CapacityReached
        } else {
            store.state.open.insert(key, row);
            Recorded::Counted
        };
        if outcome == Recorded::CapacityReached {
            store.state.dropped = store.state.dropped.saturating_add(1);
        }
        store.save()?;
        let status = self.status_of(Some(&store.state));
        let flush_due = !self.policy.offline
            && flush_or_clamp_due(timestamp, store.state.next_attempt)
            && (store.state.deleting
                || !store.state.batches.is_empty()
                || !store.state.open.is_empty());
        Ok(ObservedInvocation {
            recorded: outcome,
            status,
            flush_due,
        })
    }
}

#[cfg(test)]
mod tests;
