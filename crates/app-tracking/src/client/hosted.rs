use super::{Client, Error, Interaction, PermissionOutcome, Status, Store, cli};
use crate::telemetry::{CONSENT_REVISION, Policy};
use serde::Deserialize;
use std::path::{Path, PathBuf};
use std::sync::LazyLock;

#[derive(Deserialize)]
struct HostedService {
    origin: String,
    notice: String,
    reminder_template: String,
}

static HOSTED: LazyLock<HostedService> = LazyLock::new(|| {
    serde_json::from_str(include_str!(
        "../../../../contracts/hosted-reporting-notice.json"
    ))
    .expect("valid packaged hosted reporting configuration")
});

/// Default API origin for the hosted Sebastian Software reporting service.
pub fn hosted_reporting_origin() -> &'static str {
    &HOSTED.origin
}

/// Standard disclosure for consumers of the hosted Sebastian Software service.
pub fn hosted_reporting_notice() -> &'static str {
    &HOSTED.notice
}

/// Reminder template for consumers of the hosted Sebastian Software service.
/// Contains `{command}` as a placeholder for the host's telemetry command prefix.
pub fn hosted_reporting_reminder_template() -> &'static str {
    &HOSTED.reminder_template
}

/// Format the hosted opt-in reminder disclosure using the host's purpose and
/// telemetry command prefix (for example `"dalo telemetry"`).
pub fn hosted_reporting_reminder_message(purpose: &str, command_name: &str) -> String {
    let command = command_name.trim();
    let management = HOSTED.reminder_template.replace("{command}", command);
    format!("{}\n\n{}\n\n{}", purpose.trim(), management, HOSTED.notice)
}

/// Configuration for a host using registered SDK metrics.
#[derive(Debug)]
#[non_exhaustive]
pub struct HostedOptions {
    /// Override the service origin, for example for an isolated test.
    pub origin: Option<String>,
    /// Absolute private state root. Local contexts can use the SDK default.
    pub state_root: Option<PathBuf>,
    /// Pause network operations while permitting authorized local recording.
    pub offline: bool,
    /// Allow a terminal dialog when the host explicitly requests one.
    pub interaction: Interaction,
}

impl Default for HostedOptions {
    fn default() -> Self {
        Self {
            origin: None,
            state_root: None,
            offline: false,
            interaction: Interaction::Never,
        }
    }
}

/// The CI operator's explicit informed choice.
pub enum CiConsent {
    /// Confirms the CI operator reviewed the hosted disclosure and enabled CI reporting.
    Informed,
}

impl Client {
    /// Configure a passive hosted client with an environment policy snapshot.
    /// A process running in CI must use the separate CI constructor to collect.
    pub fn hosted(tool: &str, version: &str, options: HostedOptions) -> Result<Self, Error> {
        let policy = cli::policy_from_environment(Policy {
            offline: options.offline,
            ..Policy::default()
        });
        Self::configured_hosted(tool, version, options, policy)
    }

    /// Configure a hosted CI client with an existing private per-job state root.
    /// It must be disjoint from the supplied personal root and the SDK default.
    /// Construction validates paths. An explicit operator grant is a separate action.
    pub fn hosted_for_ci(
        tool: &str,
        version: &str,
        mut options: HostedOptions,
        personal_state_root: Option<&Path>,
    ) -> Result<Self, Error> {
        let mut policy = cli::policy_from_environment(Policy {
            offline: options.offline,
            ..Policy::default()
        });
        if !policy.ci || policy.ci_revision.as_deref() != Some(CONSENT_REVISION) {
            return Err(Error::Configuration);
        }
        let root = options.state_root.as_deref().ok_or(Error::Configuration)?;
        let default_personal = cli::default_state_root(tool);
        let root = cli::validate_ci_state_root(root, default_personal.as_deref())?;
        if let Some(personal) = personal_state_root {
            cli::validate_ci_state_root(&root, Some(personal))?;
        }
        options.state_root = Some(root);
        options.interaction = Interaction::Never;
        policy.isolated_ci_state = true;
        Self::configured_hosted(tool, version, options, policy)
    }

    fn configured_hosted(
        tool: &str,
        version: &str,
        options: HostedOptions,
        policy: Policy,
    ) -> Result<Self, Error> {
        let root = options
            .state_root
            .or_else(|| cli::default_state_root(tool))
            .filter(|root| root.is_absolute())
            .ok_or(Error::Configuration)?;
        let origin = options.origin.as_deref().unwrap_or(&HOSTED.origin);
        Ok(Self::registered(origin, root, tool, version)?
            .with_policy(policy)
            .with_interaction(options.interaction))
    }

    /// Ask explicitly in settings using the hosted disclosure and the host's purpose.
    /// Custom service operators supply their own disclosure to the regular settings API.
    pub fn request_hosted_opt_in_in_settings(
        &self,
        purpose: &str,
    ) -> Result<PermissionOutcome, Error> {
        if self.origin != HOSTED.origin || purpose.trim().is_empty() {
            return Err(Error::Configuration);
        }
        self.request_opt_in_in_settings(&format!("{}\n\n{}", purpose.trim(), HOSTED.notice))
    }

    /// Offer an optional reminder using the hosted disclosure, product purpose,
    /// and host telemetry command prefix (for example `"dalo telemetry"`).
    pub fn request_hosted_opt_in_reminder(
        &self,
        purpose: &str,
        command_name: &str,
    ) -> Result<PermissionOutcome, Error> {
        if self.origin != HOSTED.origin
            || purpose.trim().is_empty()
            || command_name.trim().is_empty()
        {
            return Err(Error::Configuration);
        }
        if self.manage_online_services {
            return self.prompt_services(purpose, command_name, false);
        }
        self.request_opt_in_reminder(&hosted_reporting_reminder_message(purpose, command_name))
    }

    /// Save a separate CI grant after explicit operator approval.
    pub fn enable_ci_reporting(&self, _: CiConsent) -> Result<Status, Error> {
        if !self.policy.ci || self.veto() || self.is_background_worker() {
            return Err(Error::Configuration);
        }
        let mut store = Store::open(self, true)?.ok_or(Error::State)?;
        let network = store.network_guard()?;
        self.save_settings_choice(&mut store, true)?;
        drop(network);
        drop(store);
        self.status()
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::client::{OnceRecorded, OptInDecision};

    #[test]
    fn hosted_defaults_are_passive() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path().join("private");
        let client = Client::hosted(
            "ferriki",
            "1.0.0",
            HostedOptions {
                state_root: Some(root.clone()),
                offline: true,
                ..HostedOptions::default()
            },
        )
        .unwrap();
        assert_eq!(client.origin, hosted_reporting_origin());
        assert_eq!(client.interaction, Interaction::Never);
        assert!(client.policy.offline);
        assert_eq!(client.status().unwrap().decision, OptInDecision::Undecided);
        assert_eq!(
            client.request_hosted_opt_in_in_settings("fixture").unwrap(),
            PermissionOutcome::Unavailable
        );
        assert!(!root.exists());
        assert!(!client.flush_in_background().unwrap());
        assert!(
            hosted_reporting_notice()
                .contains("https://app-tracking.sebastian-software.com/privacy")
        );
    }

    #[test]
    fn hosted_ci_requires_a_disjoint_root_and_an_explicit_grant() {
        const CHILD: &str = "APP_TRACKING_HOSTED_CI_TEST";
        if std::env::var_os(CHILD).is_none() {
            let result = std::process::Command::new(std::env::current_exe().unwrap())
                .args([
                    "--exact",
                    "client::hosted::tests::hosted_ci_requires_a_disjoint_root_and_an_explicit_grant",
                ])
                .env(CHILD, "1")
                .env("CI", "1")
                .env("APP_TRACKING_CI", CONSENT_REVISION)
                .env_remove("DO_NOT_TRACK")
                .env_remove("APP_TRACKING_TELEMETRY")
                .output()
                .unwrap();
            assert!(
                result.status.success(),
                "{}",
                String::from_utf8_lossy(&result.stdout)
            );
            return;
        }

        let dir = tempfile::tempdir().unwrap();
        let root = dir.path().to_path_buf();
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            std::fs::set_permissions(&root, std::fs::Permissions::from_mode(0o700)).unwrap();
        }
        let options = || HostedOptions {
            state_root: Some(root.clone()),
            origin: Some("http://127.0.0.1:1".into()),
            offline: true,
            ..HostedOptions::default()
        };
        assert!(matches!(
            Client::hosted_for_ci("ferriki", "1.0.0", options(), Some(&root)),
            Err(Error::Configuration)
        ));
        let ordinary = Client::hosted("ferriki", "1.0.0", options()).unwrap();
        assert!(ordinary.enable_ci_reporting(CiConsent::Informed).is_err());
        let client = Client::hosted_for_ci("ferriki", "1.0.0", options(), None).unwrap();
        let observation = || [("kind".into(), "grammar".into())].into();
        assert_eq!(
            client
                .record_once("resource.download", observation())
                .unwrap(),
            OnceRecorded::Suppressed
        );
        assert!(std::fs::read_dir(&root).unwrap().next().is_none());
        assert!(
            client
                .enable_ci_reporting(CiConsent::Informed)
                .unwrap()
                .collect_opt_in
        );
        assert_eq!(
            client
                .record_once("resource.download", observation())
                .unwrap(),
            OnceRecorded::Counted
        );
        assert!(!ordinary.status().unwrap().collect_opt_in);
        assert!(!client.flush_in_background().unwrap());
    }
}
