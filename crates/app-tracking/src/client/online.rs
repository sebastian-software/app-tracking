//! An explicit, per-tool choice for hosted conveniences. The ordinary reporting
//! grant remains the single source of truth for usage data and identity.
use super::{Client, Error, Interaction, PermissionOutcome, Store, permission};
use serde::{Deserialize, Serialize};
use std::io::{BufRead, IsTerminal, Write};
use std::sync::LazyLock;

/// Local settings for managed online services. Nothing is enabled by default.
#[derive(Debug, Default, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct OnlineServices {
    /// Allow version lookups and notices.
    pub updates: bool,
    /// Allow downloads from the tool's managed service.
    pub downloads: bool,
    /// Include the platform and version breakdown in update requests.
    pub statistics: bool,
    /// Include the additional tool-scoped repository and device hash.
    pub repository_device: bool,
}

impl OnlineServices {
    pub(super) fn valid(self) -> bool {
        (!self.statistics || self.updates) && (!self.repository_device || self.statistics)
    }
}

#[derive(Deserialize)]
struct Dialog {
    prompt: String,
    retry: String,
    updates: String,
    downloads: String,
    statistics: String,
    pair: String,
    reports: String,
}
const CONTRACT: &str = include_str!("../../../../contracts/online-services.json");
static DIALOG: LazyLock<Dialog> =
    LazyLock::new(|| serde_json::from_str(CONTRACT).expect("online services contract"));

fn ask(
    input: &mut impl BufRead,
    output: &mut impl Write,
    prompt: &str,
) -> Result<Option<(OnlineServices, bool)>, Error> {
    let mut next = prompt;
    loop {
        output
            .write_all(next.as_bytes())
            .and_then(|_| output.flush())
            .map_err(|_| Error::Interaction)?;
        let Some(answer) = permission::answer_line(input)? else {
            return Ok(None);
        };
        match answer.as_str() {
            "y" | "yes" => {
                return Ok(Some((
                    OnlineServices {
                        updates: true,
                        downloads: true,
                        statistics: true,
                        repository_device: true,
                    },
                    true,
                )));
            }
            "" | "n" | "no" => return Ok(Some((OnlineServices::default(), false))),
            "c" | "customize" => break,
            _ => next = &DIALOG.retry,
        }
    }
    let mut choose = |label: &str| permission::ask(input, output, label);
    let Some(updates) = choose(&DIALOG.updates)? else {
        return Ok(None);
    };
    let Some(downloads) = choose(&DIALOG.downloads)? else {
        return Ok(None);
    };
    let Some(statistics) = (if updates {
        choose(&DIALOG.statistics)?
    } else {
        Some(false)
    }) else {
        return Ok(None);
    };
    let Some(repository_device) = (if statistics {
        choose(&DIALOG.pair)?
    } else {
        Some(false)
    }) else {
        return Ok(None);
    };
    Ok(choose(&DIALOG.reports)?.map(|reports| {
        (
            OnlineServices {
                updates,
                downloads,
                statistics,
                repository_device,
            },
            reports,
        )
    }))
}

impl Client {
    /// Require the saved download permission on this client's direct and signed downloads.
    /// Hosts must route their own mirrors through a separate transport.
    pub fn with_online_services(mut self) -> Self {
        self.manage_online_services = true;
        self
    }

    pub(super) fn managed_download_allowed(&self) -> Result<bool, Error> {
        if !self.manage_online_services {
            return Ok(true);
        }
        if self.policy.ci {
            return Ok(false);
        }
        let status = self.status_read_only()?;
        Ok(!status.deletion_pending && status.online_services.is_some_and(|s| s.downloads))
    }

    pub(super) fn prompt_services(
        &self,
        purpose: &str,
        command: &str,
        settings: bool,
    ) -> Result<PermissionOutcome, Error> {
        let interactive = self.interaction == Interaction::Terminal
            && std::io::stdin().is_terminal()
            && std::io::stderr().is_terminal();
        self.choose_services(purpose, command, settings, interactive, |prompt| {
            ask(
                &mut std::io::stdin().lock(),
                &mut std::io::stderr().lock(),
                prompt,
            )
        })
    }

    fn choose_services(
        &self,
        purpose: &str,
        command: &str,
        settings: bool,
        interactive: bool,
        answer: impl FnOnce(&str) -> Result<Option<(OnlineServices, bool)>, Error>,
    ) -> Result<PermissionOutcome, Error> {
        permission::validate_message(purpose)?;
        permission::validate_message(command)?;
        if self.policy.ci || self.is_background_worker() || !self.manage_online_services {
            return Ok(PermissionOutcome::Unavailable);
        }
        let generation = {
            let store = Store::open(self, false)?;
            if let Some(state) = store.as_ref().map(|s| &s.state) {
                if state.deleting {
                    return Ok(PermissionOutcome::Unavailable);
                }
                if !settings
                    && (state.online_services_v1.is_some()
                        || state.disabled
                        || state.opt_in == Some(false))
                {
                    return Ok(if self.allowed(state, super::Collection::OptIn) {
                        PermissionOutcome::Granted
                    } else {
                        PermissionOutcome::Declined
                    });
                }
            }
            store.map_or(0, |s| s.state.generation)
        };
        if !interactive || (!settings && (self.policy.offline || self.veto())) {
            return Ok(PermissionOutcome::Unavailable);
        }
        let prompt = super::cli::messages::render(
            &DIALOG.prompt,
            &[
                ("tool", &self.tool),
                ("command", command.trim()),
                ("purpose", purpose.trim()),
            ],
        );
        // Never hold a lock while someone is reading or customizing the notice.
        let Some((choice, reports)) = answer(&prompt)? else {
            return Ok(PermissionOutcome::Unavailable);
        };
        if (reports || choice.statistics) && self.veto() {
            return Err(Error::Configuration);
        }
        let mut store = Store::open(self, true)?.ok_or(Error::State)?;
        let _network = store.network_guard()?;
        if store.state.deleting || store.state.generation != generation {
            return Ok(PermissionOutcome::Unavailable);
        }
        store.state.online_services_v1 = Some(choice);
        store.state.disabled = !reports && !choice.statistics;
        if store.state.disabled {
            store.state.clear();
        }
        self.save_settings_choice(&mut store, reports)?;
        Ok(if reports {
            PermissionOutcome::Granted
        } else {
            PermissionOutcome::Declined
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::client::{
        DownloadOptions, Resource,
        cli::{HostedCliConfig, ServiceStatisticsPolicy},
    };

    fn managed(root: &std::path::Path) -> Client {
        Client::registered("http://127.0.0.1:1", root, "ardo", "1.0.0")
            .unwrap()
            .with_online_services()
    }

    fn run(client: &Client, mut input: &[u8], settings: bool) -> PermissionOutcome {
        client
            .choose_services(
                "Improve Ardo.",
                "ardo telemetry",
                settings,
                true,
                |prompt| {
                    assert!(prompt.contains("ardo telemetry services"));
                    ask(&mut input, &mut Vec::new(), prompt)
                },
            )
            .unwrap()
    }

    #[test]
    fn online_services_shared_dialog_cases() {
        let cases: serde_json::Value = serde_json::from_str(CONTRACT).unwrap();
        for case in cases["cases"].as_array().unwrap() {
            let root = tempfile::tempdir().unwrap();
            let client = managed(root.path());
            let outcome = run(&client, case["input"].as_str().unwrap().as_bytes(), false);
            let status = managed(root.path()).status_read_only().unwrap();
            let policy = ServiceStatisticsPolicy::default().with_personal_status(&status);
            if case["expected"].is_null() {
                assert_eq!(outcome, PermissionOutcome::Unavailable);
                assert!(status.online_services.is_none());
                assert!(!policy.repository_device_statistics_allowed());
                continue;
            }
            let saved = status.online_services.unwrap();
            assert_eq!(
                serde_json::json!([
                    saved.updates,
                    saved.downloads,
                    saved.statistics,
                    saved.repository_device,
                    status.opt_in
                ]),
                case["expected"]
            );
            assert_eq!(outcome == PermissionOutcome::Granted, status.opt_in);
            assert_eq!(client.managed_download_allowed().unwrap(), saved.downloads);
            assert_eq!(policy.service_statistics_allowed(), saved.statistics);
            let ci = ServiceStatisticsPolicy::from_env_reader(false, false, |key| {
                (key == "CI").then(|| "1".into())
            })
            .with_personal_status(&status);
            assert!(!ci.repository_device_statistics_allowed());
            assert_eq!(
                policy.repository_device_statistics_allowed(),
                saved.repository_device
            );
            assert_eq!(
                client
                    .choose_services("Improve Ardo.", "ardo telemetry", false, true, |_| panic!(
                        "already answered"
                    ))
                    .unwrap(),
                outcome
            );
        }
    }

    #[test]
    fn managed_update_requests_check_the_saved_choice() {
        use std::{process::Command, time::Duration};
        const CHILD: &str = "APP_TRACKING_TEST_MANAGED_UPDATES";
        if std::env::var_os(CHILD).is_none() {
            let mut command = Command::new(std::env::current_exe().unwrap());
            for key in crate::wire::CI_FLAGS.into_iter().chain([
                "DO_NOT_TRACK",
                "APP_TRACKING_TELEMETRY",
                "APP_TRACKING_SERVICE_STATISTICS",
            ]) {
                command.env_remove(key);
            }
            assert!(
                command
                    .env(CHILD, "1")
                    .args([
                        "--exact",
                        "client::online::tests::managed_update_requests_check_the_saved_choice"
                    ])
                    .status()
                    .unwrap()
                    .success()
            );
            return;
        }
        for (answers, stats, pair) in [
            ("c\ny\nn\nn\nn\n", false, false),
            ("c\ny\nn\ny\nn\nn\n", true, false),
            ("y\n", true, true),
        ] {
            let root = tempfile::tempdir().unwrap();
            let (origin, request, server) =
                crate::tests::server(404, String::new(), "", Duration::ZERO);
            let config = HostedCliConfig::new("ardo", "1.0.0", "ardo telemetry", "Improve Ardo.")
                .with_origin(origin)
                .with_state_root(root.path())
                .with_cache_root(root.path().join("cache"))
                .with_online_services();
            let client = config.reporting_client().unwrap();
            let updates = config.update_client().unwrap();
            run(&client, answers.as_bytes(), false);
            let mut called = false;
            let _ = updates.check_with_repository_origin(crate::Mode::Enabled, || {
                called = true;
                crate::project::Origin::Unavailable
            });
            assert_eq!(called, pair);
            let headers = request
                .recv_timeout(Duration::from_secs(2))
                .unwrap()
                .to_ascii_lowercase();
            assert_eq!(headers.contains("dnt: 1\r\n"), !stats);
            assert_eq!(headers.contains("user-agent: ardo/1.0.0 "), stats);
            server.join().unwrap();
        }
    }

    #[test]
    fn online_services_settings_supersede_prompts_and_legacy_grants() {
        let root = tempfile::tempdir().unwrap();
        let client = managed(root.path());
        client.set_opt_in(true).unwrap();
        let resource =
            Resource::new("grammar", "http://127.0.0.1:1/a", 0, &"0".repeat(64)).unwrap();
        assert!(matches!(
            client.download(&resource, &DownloadOptions::default()),
            Err(Error::Offline)
        ));
        let signed = crate::client::SignedResource::new(
            "theme.nord",
            "http://127.0.0.1:1/v1/downloads",
            "http://127.0.0.1:1",
            "/themes/nord/abcdef01",
            Some(1),
            &"0".repeat(64),
        )
        .unwrap();
        assert!(matches!(
            client.download_signed(&signed, &"7".repeat(64), &DownloadOptions::default()),
            Err(Error::Offline)
        ));
        let config = HostedCliConfig::new("ardo", "1.0.0", "ardo telemetry", "Improve Ardo.")
            .with_online_services()
            .with_state_root(root.path())
            .with_cache_root(root.path().join("cache"))
            .with_origin("http://127.0.0.1:1");
        let updates = config.update_client().unwrap();
        assert!(
            updates
                .check_with_repository_origin(crate::Mode::Enabled, || panic!("no grant"))
                .unwrap()
                .is_none()
        );
        assert!(!root.path().join("cache").exists());
        assert_eq!(run(&client, b"yes\n", false), PermissionOutcome::Granted);
        assert!(client.managed_download_allowed().unwrap());
        let stale = client
            .choose_services("Improve Ardo.", "ardo telemetry", true, true, |prompt| {
                assert_eq!(run(&client, b"n\n", true), PermissionOutcome::Declined);
                ask(&mut b"y\n".as_slice(), &mut Vec::new(), prompt)
            })
            .unwrap();
        assert_eq!(stale, PermissionOutcome::Unavailable);
        assert!(!client.managed_download_allowed().unwrap());
        assert!(
            updates
                .check_with_repository_origin(crate::Mode::Enabled, || panic!("withdrawn"))
                .unwrap()
                .is_none()
        );
        assert!(client.status_read_only().unwrap().disabled);
        assert_eq!(run(&client, b"y\n", true), PermissionOutcome::Granted);
        client.delete().unwrap();
        assert_eq!(run(&client, b"y\n", true), PermissionOutcome::Unavailable);
        assert!(!client.managed_download_allowed().unwrap());
    }
}
