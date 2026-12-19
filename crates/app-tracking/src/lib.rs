//! Advisory version checks, consent-gated [`project`] identity, and reporting.
//! [`telemetry`] preserves the legacy CLI lifecycle. [`client`] provides shared
//! counters, saved settings, system context, and verified resource downloads.
//! Import/construction performs no collection. Hosts choose policy, private
//! state, observation boundaries, and the reserved background-worker entry.
//! Explicit [`client::Client::request_opt_in`] or
//! [`client::Client::request_opt_in_reminder`] calls can display permission
//! dialogs. Automatic operations print nothing; updates are never installed or executed.
//!
//! Call [`UpdateClient::check`] once at a host-controlled point in a command. The
//! call completes synchronously; a due request has a 200 ms network deadline.
//! The host chooses the endpoint, cache directory, eligibility, and presentation.
//!
//! ```no_run
//! use app_tracking::{Mode, Tool, UpdateClient};
//!
//! # fn main() -> Result<(), Box<dyn std::error::Error>> {
//! let tool = Tool::new("dalo", "1.0.0", "github", "stable")?;
//! let client = UpdateClient::new("https://updates.example.com", "/my/cache/updates", tool)?;
//! if let Ok(Some(update)) = client.check(Mode::Enabled) {
//!     eprintln!("Update available: {}. See {}", update.latest_version, update.release_url);
//! }
//! # Ok(())
//! # }
//! ```
#![warn(missing_docs)]

mod cache;
pub mod client;
pub use client::cli;
pub mod project;
mod repository_device;
pub mod telemetry;
mod wire;

use std::cmp::Ordering;
use std::path::PathBuf;
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use semver::Version;
use ureq::http::Uri;

use cache::{State, Store};

/// Total DNS, connection, TLS, response-header, and response-body network budget.
/// Filesystem scheduling and operating-system overhead are additional.
pub const NETWORK_BUDGET: Duration = Duration::from_millis(200);
const HOUR: u64 = 3_600;
const DAY: u64 = 86_400;
const RETRY_BASE: u64 = 300;
const CLOCK_SKEW: u64 = 300;

/// Explicit host policy. The host maps its configuration/environment to this mode.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Mode {
    /// Check when due and offer a notice when its throttle permits.
    Enabled,
    /// Do not access the network or filesystem, or offer a notice.
    Disabled,
    /// Do not access the network or filesystem, or offer a notice.
    Offline,
}

/// Validated host identity and running version for the update client.
#[derive(Debug, Clone)]
pub struct Tool {
    id: String,
    installed: Version,
    distribution: String,
    channel: String,
}

impl Tool {
    /// Use the same distribution as the host's installation-aware update guidance.
    /// The current service supports only the stable channel.
    pub fn new(
        id: &str,
        installed: &str,
        distribution: &str,
        channel: &str,
    ) -> Result<Self, Error> {
        if !slug(id, 64) || !slug(distribution, 32) || !slug(channel, 32) {
            return Err(Error::InvalidConfiguration);
        }
        let installed = Version::parse(installed).map_err(|_| Error::InvalidConfiguration)?;
        Ok(Self {
            id: id.into(),
            installed,
            distribution: distribution.into(),
            channel: channel.into(),
        })
    }
}

fn slug(value: &str, limit: usize) -> bool {
    !value.is_empty()
        && value.len() <= limit
        && value.as_bytes()[0].is_ascii_lowercase()
        && value
            .bytes()
            .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'-')
}

/// An offered notice, throttled across processes to once per release per day.
/// Guidance is supplied and rendered by the host, never received as a command.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Update {
    /// Latest available semantic version string reported by the update service.
    pub latest_version: String,
    /// HTTPS URL pointing to the release notes or download page.
    pub release_url: String,
    /// The service marked this result stale, or local retention passed one hour.
    pub stale: bool,
}

/// Advisory failures. Hosts should keep their command's output and exit status.
/// Errors intentionally omit response bodies, URLs, and filesystem paths.
#[derive(Debug, thiserror::Error)]
#[non_exhaustive]
pub enum Error {
    /// Origin URL, tool slug, semantic version, or system clock is invalid.
    #[error("invalid update-check configuration")]
    InvalidConfiguration,
    /// Local update cache directory or state file could not be read or written.
    #[error("update cache unavailable")]
    Cache,
    /// Update HTTP request failed or exceeded [`NETWORK_BUDGET`].
    #[error("update request failed or exceeded its deadline")]
    Network,
    /// Update service returned an unexpected HTTP status code.
    #[error("update service returned HTTP {0}")]
    HttpStatus(u16),
    /// Update service response failed schema, version, or URL validation.
    #[error("invalid update response")]
    InvalidResponse,
    /// Detached background update worker could not be spawned.
    #[error("background update worker unavailable")]
    Background,
}

/// One service origin, tool, distribution, and channel. No request occurs on construction.
#[derive(Debug)]
pub struct UpdateClient {
    hosted: Option<Box<client::cli::HostedCliConfig>>,
    resource: String,
    cache_dir: PathBuf,
    tool: Tool,
    service_metrics: bool,
}

impl UpdateClient {
    /// `origin` must be an HTTPS origin without credentials, query, or fragment.
    /// Plain HTTP is accepted only for numeric loopback integration tests.
    /// Scope `cache_dir` to one endpoint; wrappers/native entry points must share it.
    pub fn new(origin: &str, cache_dir: impl Into<PathBuf>, tool: Tool) -> Result<Self, Error> {
        let base: Uri = origin.parse().map_err(|_| Error::InvalidConfiguration)?;
        let host = base.host().unwrap_or("");
        let loopback = host
            .trim_start_matches('[')
            .trim_end_matches(']')
            .parse::<std::net::IpAddr>()
            .is_ok_and(|ip| ip.is_loopback());
        if !(base.scheme_str() == Some("https") || (base.scheme_str() == Some("http") && loopback))
            || base.authority().is_none_or(|a| a.as_str().contains('@'))
            || base.query().is_some()
            || origin.contains('#')
            || base.path() != "/"
        {
            return Err(Error::InvalidConfiguration);
        }
        let resource = format!(
            "{}/v1/versions/{}/{}/{}",
            origin.trim_end_matches('/'),
            tool.id,
            tool.distribution,
            tool.channel
        );
        Ok(Self {
            resource,
            cache_dir: cache_dir.into(),
            tool,
            hosted: None,
            service_metrics: true,
        })
    }

    /// Build a CI update client backed by a dedicated `ci` subdirectory under
    /// `cache_dir` so background CI checks never interfere with or consume
    /// local interactive update notices.
    pub fn for_ci(origin: &str, cache_dir: impl Into<PathBuf>, tool: Tool) -> Result<Self, Error> {
        Self::new(origin, cache_dir.into().join("ci"), tool)
    }

    /// Allow aggregate statistics about functional version requests, including
    /// tool version, OS, CI flag, and launcher Node.js major when available.
    /// False uses a generic User-Agent and sends
    /// `DNT: 1` while preserving update checks. Map host analytics opt-out and
    /// `DO_NOT_TRACK` here; this does not authorize additional usage reporting.
    pub fn with_service_metrics(mut self, enabled: bool) -> Self {
        self.service_metrics = enabled;
        self
    }

    /// Complete an eligible check before returning. No detached update thread is used.
    ///
    /// `Ok(None)` means current, throttled, disabled/offline, or another process
    /// owns the check. A successful fresh lookup suppresses requests for one hour.
    /// Failures/stale responses back off for 5, 10, 20, 40, then 60 minutes.
    /// A persistent pre-request claim also suppresses retries after abrupt exit.
    pub fn check(&self, mode: Mode) -> Result<Option<Update>, Error> {
        self.check_with_repository_origin(mode, || project::Origin::Unavailable)
    }

    /// Check for updates with an optional tool-scoped repository–device statistic.
    ///
    /// Supply the origin only when the host's policy has explicit permission for
    /// the pair. The callback runs only for an eligible network request with
    /// service statistics enabled. Missing metadata leaves the update intact.
    pub fn check_with_repository_origin(
        &self,
        mode: Mode,
        repository_origin: impl FnOnce() -> project::Origin,
    ) -> Result<Option<Update>, Error> {
        if mode != Mode::Enabled {
            return Ok(None);
        }
        let now = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map_err(|_| Error::InvalidConfiguration)?
            .as_secs();
        self.check_at_with_origin_mode(mode, now, repository_origin, true)
    }

    /// Perform an eligible update check without recording or consuming an
    /// interactive notice. Intended for silent CI background workers.
    pub fn check_silently(&self, mode: Mode) -> Result<(), Error> {
        self.check_silently_with_repository_origin(mode, || project::Origin::Unavailable)
    }

    /// Perform an eligible update check with an optional repository–device
    /// statistic without recording or consuming an interactive notice.
    pub fn check_silently_with_repository_origin(
        &self,
        mode: Mode,
        repository_origin: impl FnOnce() -> project::Origin,
    ) -> Result<(), Error> {
        if mode != Mode::Enabled {
            return Ok(());
        }
        let now = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map_err(|_| Error::InvalidConfiguration)?
            .as_secs();
        self.check_at_with_origin_mode(mode, now, repository_origin, false)?;
        Ok(())
    }

    /// Launch a short-lived, detached background worker (`cli::UPDATE_WORKER_ARGUMENT`)
    /// when a CI check is due. Returns `Ok(true)` if a worker was spawned and
    /// `Ok(false)` when disabled, offline, already inside a worker, locked, or
    /// still within the fresh cache window.
    pub fn spawn_ci_background_check(&self, mode: Mode) -> Result<bool, Error> {
        if mode != Mode::Enabled
            || self
                .hosted
                .as_ref()
                .is_some_and(|c| c.online_services || c.offline)
        {
            return Ok(false);
        }
        if std::env::args_os().nth(1).is_some_and(|arg| {
            arg == cli::UPDATE_WORKER_ARGUMENT
                || arg == client::BACKGROUND_WORKER_ARGUMENT
                || arg == telemetry::BACKGROUND_WORKER_ARGUMENT
        }) {
            return Ok(false);
        }
        let now = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map_err(|_| Error::InvalidConfiguration)?
            .as_secs();
        let file = format!(
            "{}.{}.{}",
            self.tool.id, self.tool.distribution, self.tool.channel
        );
        let Some(store) = Store::claim(&self.cache_dir, &file)? else {
            return Ok(false);
        };
        let state = store.load(&self.resource, now)?;
        let due = now >= state.next_check;
        drop(store);
        if !due {
            return Ok(false);
        }
        telemetry::background::spawn_update_worker(cli::UPDATE_WORKER_ARGUMENT)
            .map_err(|_| Error::Background)?;
        Ok(true)
    }

    #[cfg(test)]
    fn check_at(&self, mode: Mode, now: u64) -> Result<Option<Update>, Error> {
        self.check_at_with_origin_mode(mode, now, || project::Origin::Unavailable, true)
    }

    #[cfg(test)]
    fn check_at_with_origin(
        &self,
        mode: Mode,
        now: u64,
        repository_origin: impl FnOnce() -> project::Origin,
    ) -> Result<Option<Update>, Error> {
        self.check_at_with_origin_mode(mode, now, repository_origin, true)
    }

    fn check_at_with_origin_mode(
        &self,
        mode: Mode,
        now: u64,
        repository_origin: impl FnOnce() -> project::Origin,
        consume_notice: bool,
    ) -> Result<Option<Update>, Error> {
        if mode != Mode::Enabled {
            return Ok(None);
        }
        let policy = self
            .hosted
            .as_ref()
            .map(|config| config.service_statistics_policy());
        if let Some(config) = &self.hosted
            && (config.offline
                || (config.online_services
                    && !policy.as_ref().is_some_and(|p| {
                        !p.state_unavailable
                            && !p.deletion_pending
                            && p.online_services.is_some_and(|s| s.updates)
                    })))
        {
            return Ok(None);
        }
        let file = format!(
            "{}.{}.{}",
            self.tool.id, self.tool.distribution, self.tool.channel
        );
        let Some(store) = Store::claim(&self.cache_dir, &file)? else {
            return Ok(None);
        };
        let mut state = store.load(&self.resource, now)?;
        let due = now >= state.next_check;
        if due {
            // Persist the claim before opening a connection. If the process dies,
            // a following invocation will not immediately create another request.
            state.defer(now);
            store.save(&state)?;
            match wire::fetch(
                &self.resource,
                &self.tool,
                &state,
                now,
                self.service_metrics
                    && policy
                        .as_ref()
                        .is_none_or(|p| p.service_statistics_allowed()),
                || {
                    if policy
                        .as_ref()
                        .is_none_or(|p| p.repository_device_statistics_allowed())
                    {
                        repository_origin()
                    } else {
                        project::Origin::Unavailable
                    }
                },
            ) {
                Ok((release, etag)) => {
                    state.etag = etag;
                    if !release.stale {
                        state.failures = 0;
                        state.next_check = now.saturating_add(HOUR + 1);
                    }
                    state.release = Some(release);
                }
                Err(error) => {
                    // The pre-request claim and bounded backoff are already durable.
                    return Err(error);
                }
            }
        }
        let update = if consume_notice {
            self.notice(&mut state, now)
        } else {
            None
        };
        if due || update.is_some() {
            store.save(&state)?;
        }
        Ok(update)
    }

    fn notice(&self, state: &mut State, now: u64) -> Option<Update> {
        let release = state.release.as_ref()?;
        release.validate(&self.tool, now).ok()?;
        let latest = Version::parse(&release.latest_version).ok()?;
        if latest.cmp_precedence(&self.tool.installed) != Ordering::Greater {
            return None;
        }
        if state
            .noticed_version
            .as_deref()
            .and_then(|v| Version::parse(v).ok())
            .is_some_and(|noticed| latest.cmp_precedence(&noticed) != Ordering::Greater)
            && now.saturating_sub(state.noticed_at) < DAY
        {
            return None;
        }
        state.noticed_version = Some(release.latest_version.clone());
        state.noticed_at = now;
        Some(Update {
            latest_version: release.latest_version.clone(),
            release_url: release.release_url.clone(),
            stale: release.stale || now.saturating_sub(release.checked_seconds().ok()?) >= HOUR,
        })
    }
}

#[cfg(test)]
mod tests;
