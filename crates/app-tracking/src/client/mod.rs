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
mod permission;
mod profile;
mod profile_v2;
mod public_usage;
mod state;
mod system;
mod worker;

pub use download::{
    Cancellation, DownloadOptions, Resource, SignedResource, VerifiedDownload, download_signed,
};
pub use history::{HISTORY_CONSENT_REVISION, HISTORY_NOTICE, HistoryPermissionStatus};
pub use hosted::{
    CiConsent, HostedOptions, hosted_reporting_notice, hosted_reporting_origin,
    hosted_reporting_reminder_message, hosted_reporting_reminder_template,
};
pub use permission::{Interaction, OptInDecision, PermissionOutcome};
pub use profile::{PROFILE_CONSENT_REVISION, PROFILE_NOTICE, ProfilePermissionStatus};
pub use public_usage::{
    PUBLIC_USAGE_CONSENT_REVISION, PUBLIC_USAGE_NOTICE, PublicUsagePermissionStatus,
};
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
    OptOut,
    OptIn,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum SystemContext {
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

    pub fn system_context(mut self, context: SystemContext) -> Self {
        self.system = context;
        self
    }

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

#[derive(Debug, thiserror::Error)]
#[non_exhaustive]
pub enum Error {
    #[error("invalid client, metric, or resource configuration")]
    Configuration,
    #[error("private client state unavailable or invalid")]
    State,
    #[error("client state is busy")]
    Busy,
    #[error("client clock outside supported range")]
    Clock,
    #[error("secure randomness unavailable")]
    Randomness,
    #[error("delete the previous reporting identity before renewing an expired grant")]
    PreviousIdentity,
    #[error("background reporting worker unavailable")]
    Background,
    #[error("additional permission requires an active usage-reporting grant")]
    AdditionalPermission,
    #[error("permission dialog input or output unavailable")]
    Interaction,
    #[error("resource unavailable in offline mode")]
    Offline,
    #[error("resource download cancelled")]
    Cancelled,
    #[error("resource request failed or exceeded its deadline")]
    Network,
    #[error("resource server returned HTTP {0}")]
    HttpStatus(u16),
    #[error("resource size or SHA-256 verification failed")]
    Integrity,
    #[error("temporary resource storage unavailable")]
    DownloadStorage,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Recorded {
    Counted,
    Suppressed,
    CapacityReached,
}

/// Result of attempting a counter once per client instance.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum OnceRecorded {
    Counted,
    AlreadyCounted,
    Suppressed,
    CapacityReached,
}

#[derive(Debug, Clone, Serialize)]
pub struct Status {
    pub opt_in: bool,
    pub decision: OptInDecision,
    pub collect_opt_in: bool,
    pub disabled: bool,
    pub deletion_pending: bool,
    pub open_dimensions: usize,
    pub queued_batches: usize,
    pub dropped: u64,
}

type ProjectSource = Box<dyn FnOnce() -> crate::project::RepositoryContext + Send>;

/// One counting attempt together with the saved settings it read.
pub(super) struct Observed {
    pub recorded: Recorded,
    pub disabled: bool,
    pub deletion_pending: bool,
}

impl Observed {
    fn suppressed(state: Option<&State>) -> Self {
        Self {
            recorded: Recorded::Suppressed,
            disabled: state.is_some_and(|state| state.disabled),
            deletion_pending: state.is_some_and(|state| state.deleting),
        }
    }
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
    system: OnceLock<SystemInfo>,
    project: OnceLock<Option<crate::project::ProjectIdentity>>,
    project_source: Mutex<Option<ProjectSource>>,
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
        let mut catalog: Catalog =
            serde_json::from_str(include_str!("../../fixtures/event-catalog.json"))
                .map_err(|_| Error::Configuration)?;
        let definitions = catalog.tools.remove(tool).ok_or(Error::Configuration)?;
        let mut metrics = Vec::new();
        for (id, definition) in definitions {
            let mut metric =
                Metric::counter(&id, definition.collection)?.system_context(definition.system);
            if definition.project {
                metric = metric.project_context()?;
            }
            for (name, values) in definition.dimensions {
                let refs: Vec<_> = values.iter().map(String::as_str).collect();
                metric = metric.dimension(&name, &refs)?;
            }
            metrics.push(metric);
        }
        Self::new(origin, state_root, tool, version, metrics)
    }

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
            system: OnceLock::new(),
            project: OnceLock::new(),
            project_source: Mutex::new(None),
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
                            let activity = id.consented_at.max(id.last_accepted_at);
                            at >= activity && at - activity < 7_776_000_000
                        })
                    })))
    }

    /// Persist an explicit decision. False selects the baseline route and
    /// removes unsent opt-in data; it never enables a declined metric by fallback.
    pub fn set_opt_in(&self, enabled: bool) -> Result<(), Error> {
        let mut store = Store::open(self, true)?.ok_or(Error::State)?;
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
        store.save()
    }

    /// Stop collection and request authenticated deletion. The background worker
    /// retries bounded deletion pages; settings remain disabled afterward. A
    /// pending request keeps its current retry schedule.
    pub fn delete(&self) -> Result<(), Error> {
        let mut store = Store::open(self, true)?.ok_or(Error::State)?;
        let _network = store.network_guard()?;
        if store.state.deleting {
            return Ok(());
        }
        store.state.opt_in = Some(false);
        store.state.withdraw_history()?;
        store.state.withdraw_profile()?;
        store.state.disabled = true;
        store.state.clear();
        store.state.deleting = store.state.identity.is_some();
        store.state.generation = store.state.generation.saturating_add(1);
        store.state.next_attempt = 0;
        store.save()
    }

    /// Persist an analytics opt-out covering both collection routes.
    pub fn set_disabled(&self, disabled: bool) -> Result<(), Error> {
        let mut store = Store::open(self, true)?.ok_or(Error::State)?;
        let _network = store.network_guard()?;
        store.state.disabled = disabled;
        store.state.generation = store.state.generation.saturating_add(1);
        store.state.job = None;
        if disabled {
            store.state.withdraw_history()?;
            store.state.withdraw_profile()?;
            store.state.clear();
        }
        store.save()
    }

    pub fn status(&self) -> Result<Status, Error> {
        let store = self.inspect()?;
        let state = store.as_ref().map(|s| &s.state);
        Ok(Status {
            opt_in: state.is_some_and(|s| s.opt_in == Some(true)),
            decision: OptInDecision::from(state.and_then(|s| s.opt_in)),
            collect_opt_in: state.is_some_and(|s| self.allowed(s, Collection::OptIn)),
            disabled: state.is_some_and(|s| s.disabled),
            deletion_pending: state.is_some_and(|s| s.deleting),
            open_dimensions: state.map_or(0, |s| s.open.len()),
            queued_batches: state.map_or(0, |s| s.batches.len()),
            dropped: state.map_or(0, |s| s.dropped),
        })
    }

    /// Local payload inspection. Never includes the reporting credential.
    pub fn preview(&self) -> Result<String, Error> {
        let store = self.inspect()?;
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
        store.save()?;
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

    /// Count locally. The closure and system collectors run only after gating.
    /// Network delivery is scheduled separately with `flush_in_background`.
    pub fn record(
        &self,
        metric: &str,
        values: impl FnOnce() -> Dimensions,
    ) -> Result<Recorded, Error> {
        self.record_observed(metric, values)
            .map(|observed| observed.recorded)
    }

    /// Hand the lazy project source to another stream of the same invocation.
    pub(super) fn take_project_source(&self) -> Option<ProjectSource> {
        self.project_source
            .lock()
            .ok()
            .and_then(|mut source| source.take())
    }

    /// `record`, plus what the same state access saw of the saved settings,
    /// so a caller that chooses between streams needs no second access.
    pub(super) fn record_observed(
        &self,
        metric: &str,
        values: impl FnOnce() -> Dimensions,
    ) -> Result<Observed, Error> {
        let definition = self.metrics.get(metric).ok_or(Error::Configuration)?;
        if self.veto() || self.is_background_worker() {
            return Ok(Observed::suppressed(None));
        }
        // Opt-out metrics may create state, but opt-in probes never do so.
        let Some(mut store) = Store::open(self, definition.collection == Collection::OptOut)?
        else {
            return Ok(Observed::suppressed(None));
        };
        if !self.allowed(&store.state, definition.collection) {
            return Ok(Observed::suppressed(Some(&store.state)));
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
        let day = now()? / 86_400_000;
        if store.state.open.values().any(|row| row.day > day)
            || store.state.batches.iter().any(|batch| batch.day > day)
        {
            return Err(Error::Clock);
        }
        store.state.prune(day);
        let project = if definition.project && definition.collection == Collection::OptIn {
            self.project
                .get_or_init(|| {
                    self.project_source.lock().ok().and_then(|mut source| {
                        source
                            .take()
                            .and_then(|source| crate::project::identify(true, source))
                    })
                })
                .as_ref()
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
        // Expiry, a changed catalog, or a capacity drop go to `state.json`.
        // A plain count on an otherwise unchanged state goes to the log.
        let otherwise_unchanged =
            store.state.opt_in_scope.as_ref() == Some(&self.opt_in_scope) && store.unchanged();
        let outcome = store.state.count(key.clone(), row);
        if outcome == Recorded::CapacityReached {
            store.state.dropped = store.state.dropped.saturating_add(1);
            store.save()?;
        } else {
            store.save_count(&key, otherwise_unchanged)?;
        }
        Ok(Observed {
            recorded: outcome,
            disabled: false,
            deletion_pending: false,
        })
    }
}

#[cfg(test)]
mod tests;
