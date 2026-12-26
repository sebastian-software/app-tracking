use super::super::Store;
use super::*;
use crate::client::{OptInDecision, PermissionOutcome};
use crate::telemetry::CONSENT_REVISION;

fn reporting(path: &Path, policy: Policy) -> Client {
    Client::registered("https://tracking.example.com", path, "dalo", "1.0.0")
        .unwrap()
        .with_policy(policy)
}

fn command() -> Dimensions {
    [("command".into(), "status".into())].into()
}

#[test]
fn cli_counts_once_and_withdraws_without_touching_update_policy() {
    let temp = tempfile::tempdir().unwrap();
    let path = temp.path().join("private");
    let policy = Policy {
        offline: true,
        ..Policy::default()
    };
    let mut disabled = CliClient::new(reporting(&path, policy.clone()));
    assert_eq!(
        disabled
            .record_invocation("cli.invocation", command())
            .unwrap(),
        InvocationRecorded::Reporting(Recorded::Suppressed),
    );
    assert!(!path.exists());

    let client = reporting(&path, policy);
    client.set_opt_in(true).unwrap();
    let mut cli = CliClient::new(client);
    assert_eq!(
        cli.record_invocation("cli.invocation", command()).unwrap(),
        InvocationRecorded::Reporting(Recorded::Counted),
    );
    assert_eq!(
        cli.record_invocation("cli.invocation", command()).unwrap(),
        InvocationRecorded::AlreadyRecorded,
    );
    assert!(!cli.complete().unwrap());
    let preview: serde_json::Value = serde_json::from_str(&cli.preview().unwrap()).unwrap();
    assert_eq!(preview["open"][0]["count"], 1);
    assert_eq!(cli.withdraw_reporting().unwrap().open_dimensions, 0);
    let request = cli.delete_reporting().unwrap();
    assert!(request.status.deletion_pending);
    assert!(!request.handed_off.unwrap());
    let mut store = Store::open(&cli.reporting, false).unwrap().unwrap();
    store.state.next_attempt = 123;
    store.save().unwrap();
    drop(store);
    assert!(cli.delete_reporting().unwrap().status.deletion_pending);
    let store = Store::open(&cli.reporting, false).unwrap().unwrap();
    assert_eq!(store.state.next_attempt, 123);
}

#[test]
fn ci_uses_an_isolated_root_and_requires_explicit_authorization() {
    let dir = tempfile::tempdir().unwrap();
    let personal = dir.path().join("personal");
    let ci = tempfile::tempdir_in(dir.path()).unwrap();
    #[cfg(unix)]
    {
        use std::os::unix::fs::{PermissionsExt, symlink};
        fs::set_permissions(ci.path(), fs::Permissions::from_mode(0o700)).unwrap();
        let alias = dir.path().join("alias");
        symlink(ci.path(), &alias).unwrap();
        assert!(validate_ci_state_root(&alias.join(""), None).is_err());
    }
    assert!(validate_ci_state_root(dir.path(), Some(&personal)).is_err());
    assert!(validate_ci_state_root(Path::new("relative"), None).is_err());
    assert_eq!(
        validate_ci_state_root(ci.path(), Some(&personal)).unwrap(),
        fs::canonicalize(ci.path()).unwrap(),
    );
    let policy = Policy {
        ci: true,
        ci_revision: Some(CONSENT_REVISION.into()),
        isolated_ci_state: true,
        offline: true,
        ..Policy::default()
    };
    let mut cli = CliClient::new(reporting(ci.path(), policy));
    assert_eq!(
        cli.record_invocation("cli.invocation", command()).unwrap(),
        InvocationRecorded::Reporting(Recorded::Suppressed),
    );
    assert_eq!(
        cli.enable_ci_reporting().unwrap().decision,
        OptInDecision::Granted
    );
    let local = CliClient::new(reporting(&personal, Policy::default()));
    assert!(local.enable_ci_reporting().is_err());
    assert!(!personal.exists());
}

#[test]
fn shared_environment_applies_only_restrictions() {
    let policy = resolve_policy(
        Policy {
            telemetry: Some("off".into()),
            ..Policy::default()
        },
        |key| match key {
            "APP_TRACKING_TELEMETRY" => Some("on".into()),
            "APP_TRACKING_CONSENT" => Some(CONSENT_REVISION.into()),
            "APP_TRACKING_CI" => Some(CONSENT_REVISION.into()),
            "CI" => Some("1".into()),
            "DO_NOT_TRACK" => Some("0".into()),
            _ => None,
        },
    );
    assert_eq!(policy.telemetry.as_deref(), Some("off"));
    assert!(!policy.do_not_track);
    assert!(policy.ci);
    assert!(!policy.isolated_ci_state);
    assert!(policy.environment_consent.is_none());
}

#[test]
fn worker_factory_is_only_called_for_the_reserved_entry() {
    assert!(handle_worker([OsString::from("status")], || panic!("unexpected client")).is_none());
    assert!(matches!(
        handle_worker([OsString::from(BACKGROUND_WORKER_ARGUMENT)], || panic!(
            "missing nonce"
        )),
        Some(Err(Error::Background)),
    ));
    let temp = tempfile::tempdir().unwrap();
    assert!(matches!(
        handle_worker(
            [BACKGROUND_WORKER_ARGUMENT.into(), "invalid".into()],
            || {
                Ok(reporting(
                    temp.path(),
                    Policy {
                        offline: true,
                        ..Policy::default()
                    },
                ))
            }
        ),
        Some(Err(Error::Configuration)),
    ));
}

#[test]
fn internal_workers_dispatch_reporting_and_update_without_touching_normal_commands() {
    assert!(
        handle_internal_workers(
            [OsString::from("status")],
            || panic!("unexpected reporting"),
            || panic!("unexpected update"),
        )
        .is_none()
    );
    let mut update_ran = false;
    assert_eq!(
        handle_internal_workers(
            [OsString::from(UPDATE_WORKER_ARGUMENT)],
            || panic!("unexpected reporting"),
            || {
                update_ran = true;
                Ok(())
            },
        )
        .unwrap()
        .unwrap(),
        WorkerDispatch::Update
    );
    assert!(update_ran);
    assert!(matches!(
        handle_internal_workers(
            [
                OsString::from(UPDATE_WORKER_ARGUMENT),
                OsString::from("extra")
            ],
            || panic!("unexpected reporting"),
            || panic!("extra arg should fail"),
        ),
        Some(Err(Error::Background))
    ));
}

#[test]
fn os_idiomatic_default_paths_honor_platform_and_explicit_overrides() {
    #[cfg(unix)]
    {
        let mac_env = |key: &str| match key {
            "HOME" => Some(OsString::from("/Users/alice")),
            _ => None,
        };
        assert_eq!(
            resolve_state_root("dalo", PathPlatform::MacOs, mac_env),
            Some(PathBuf::from(
                "/Users/alice/Library/Application Support/dalo/app-tracking"
            ))
        );
        assert_eq!(
            resolve_shared_profile_root(PathPlatform::MacOs, mac_env),
            Some(PathBuf::from(
                "/Users/alice/Library/Application Support/sebastian-software/app-tracking"
            ))
        );
        assert_eq!(
            resolve_cache_root("dalo", PathPlatform::MacOs, mac_env),
            Some(PathBuf::from("/Users/alice/Library/Caches/dalo"))
        );

        let xdg_mac_env = |key: &str| match key {
            "HOME" => Some(OsString::from("/Users/alice")),
            "XDG_STATE_HOME" => Some(OsString::from("/Users/alice/.xdg/state")),
            "XDG_CACHE_HOME" => Some(OsString::from("/Users/alice/.xdg/cache")),
            _ => None,
        };
        assert_eq!(
            resolve_state_root("dalo", PathPlatform::MacOs, xdg_mac_env),
            Some(PathBuf::from("/Users/alice/.xdg/state/dalo/app-tracking"))
        );
        assert_eq!(
            resolve_shared_profile_root(PathPlatform::MacOs, xdg_mac_env),
            Some(PathBuf::from(
                "/Users/alice/.xdg/state/sebastian-software/app-tracking"
            ))
        );
        assert_eq!(
            resolve_cache_root("dalo", PathPlatform::MacOs, xdg_mac_env),
            Some(PathBuf::from("/Users/alice/.xdg/cache/dalo"))
        );

        let explicit_state = |key: &str| match key {
            "APP_TRACKING_STATE_DIR" => Some(OsString::from("/custom/state/dalo")),
            "HOME" => Some(OsString::from("/Users/alice")),
            _ => None,
        };
        assert_eq!(
            resolve_state_root("dalo", PathPlatform::MacOs, explicit_state),
            Some(PathBuf::from("/custom/state/dalo"))
        );

        let linux_env = |key: &str| match key {
            "HOME" => Some(OsString::from("/home/alice")),
            _ => None,
        };
        assert_eq!(
            resolve_state_root("dalo", PathPlatform::Unix, linux_env),
            Some(PathBuf::from("/home/alice/.local/state/dalo/app-tracking"))
        );
        assert_eq!(
            resolve_shared_profile_root(PathPlatform::Unix, linux_env),
            Some(PathBuf::from(
                "/home/alice/.local/state/sebastian-software/app-tracking"
            ))
        );
        assert_eq!(
            resolve_cache_root("dalo", PathPlatform::Unix, linux_env),
            Some(PathBuf::from("/home/alice/.cache/dalo"))
        );

        assert_eq!(
            resolve_state_root("../bad", PathPlatform::Unix, linux_env),
            None
        );
        assert_eq!(
            resolve_cache_root("../bad", PathPlatform::Unix, linux_env),
            None
        );
    }

    #[cfg(windows)]
    {
        let win_env = |key: &str| match key {
            "LOCALAPPDATA" => Some(OsString::from(r"C:\Users\Alice\AppData\Local")),
            _ => None,
        };
        assert_eq!(
            resolve_state_root("dalo", PathPlatform::Windows, win_env),
            Some(PathBuf::from(
                r"C:\Users\Alice\AppData\Local\dalo\app-tracking"
            ))
        );
        assert_eq!(
            resolve_shared_profile_root(PathPlatform::Windows, win_env),
            Some(PathBuf::from(
                r"C:\Users\Alice\AppData\Local\sebastian-software\app-tracking"
            ))
        );
        assert_eq!(
            resolve_cache_root("dalo", PathPlatform::Windows, win_env),
            Some(PathBuf::from(r"C:\Users\Alice\AppData\Local\dalo"))
        );
        let explicit_state = |key: &str| match key {
            "APP_TRACKING_STATE_DIR" => Some(OsString::from(r"C:\Custom\State\dalo")),
            "LOCALAPPDATA" => Some(OsString::from(r"C:\Users\Alice\AppData\Local")),
            _ => None,
        };
        assert_eq!(
            resolve_state_root("dalo", PathPlatform::Windows, explicit_state),
            Some(PathBuf::from(r"C:\Custom\State\dalo"))
        );
        assert_eq!(
            resolve_state_root("../bad", PathPlatform::Windows, win_env),
            None
        );
        assert_eq!(
            resolve_cache_root("../bad", PathPlatform::Windows, win_env),
            None
        );
    }
}

#[test]
fn service_statistics_policy_enforces_vetoes_and_personal_disabled_override() {
    let base = ServiceStatisticsPolicy::from_env_reader(false, false, |_| None);
    assert!(base.service_statistics_allowed());
    assert!(!base.repository_device_statistics_allowed());

    // DNT vetoes both.
    let dnt = ServiceStatisticsPolicy::from_env_reader(false, false, |key| {
        (key == "DO_NOT_TRACK").then(|| "1".into())
    });
    assert!(!dnt.service_statistics_allowed());
    assert!(!dnt.repository_device_statistics_allowed());

    // APP_TRACKING_TELEMETRY=off vetoes both.
    let off = ServiceStatisticsPolicy::from_env_reader(false, false, |key| {
        (key == "APP_TRACKING_TELEMETRY").then(|| "off".into())
    });
    assert!(!off.service_statistics_allowed());
    assert!(!off.repository_device_statistics_allowed());

    // Personal disabled veto suppresses service statistics even if active CI status is undecided.
    let personal_disabled = Status {
        online_services: None,
        opt_in: false,
        decision: OptInDecision::Undecided,
        collect_opt_in: false,
        disabled: true,
        deletion_pending: false,
        open_dimensions: 0,
        queued_batches: 0,
        dropped: 0,
    };
    let active_ci_undecided = Status {
        online_services: None,
        opt_in: false,
        decision: OptInDecision::Undecided,
        collect_opt_in: false,
        disabled: false,
        deletion_pending: false,
        open_dimensions: 0,
        queued_batches: 0,
        dropped: 0,
    };
    let ci_under_personal_veto = base
        .clone()
        .with_personal_status(&personal_disabled)
        .with_status(&active_ci_undecided);
    assert!(!ci_under_personal_veto.service_statistics_allowed());
    assert!(!ci_under_personal_veto.repository_device_statistics_allowed());

    // Opted-in or declined allows service statistics but blocks repository-device pairs.
    let declined = Status {
        online_services: None,
        opt_in: false,
        decision: OptInDecision::Declined,
        collect_opt_in: false,
        disabled: false,
        deletion_pending: false,
        open_dimensions: 0,
        queued_batches: 0,
        dropped: 0,
    };
    let declined_policy = base.clone().with_status(&declined);
    assert!(declined_policy.service_statistics_allowed());
    assert!(!declined_policy.repository_device_statistics_allowed());

    let granted = Status {
        online_services: None,
        opt_in: true,
        decision: OptInDecision::Granted,
        collect_opt_in: true,
        disabled: false,
        deletion_pending: false,
        open_dimensions: 0,
        queued_batches: 0,
        dropped: 0,
    };
    let granted_policy = base.clone().with_status(&granted);
    assert!(granted_policy.service_statistics_allowed());
    assert!(!granted_policy.repository_device_statistics_allowed());

    // Legacy hook can block repository-device without blocking base service statistics.
    let legacy = base.clone().with_legacy_status(false, true);
    assert!(legacy.service_statistics_allowed());
    assert!(!legacy.repository_device_statistics_allowed());

    // State unavailable fails closed.
    let unavailable = base.with_state_unavailable();
    assert!(!unavailable.service_statistics_allowed());
    assert!(!unavailable.repository_device_statistics_allowed());
}

fn run_in_clean_local_env(guard_env: &str, test_name: &str) -> bool {
    if std::env::var_os(guard_env).is_some() {
        return true;
    }
    let mut cmd = std::process::Command::new(std::env::current_exe().unwrap());
    cmd.args(["--exact", test_name]).env(guard_env, "1");
    for key in [
        "CI",
        "CONTINUOUS_INTEGRATION",
        "GITHUB_ACTIONS",
        "GITLAB_CI",
        "BUILDKITE",
        "CIRCLECI",
        "JENKINS_URL",
        "TF_BUILD",
        "DO_NOT_TRACK",
        "APP_TRACKING_TELEMETRY",
        "APP_TRACKING_SERVICE_STATISTICS",
        "APP_TRACKING_CI",
        "APP_TRACKING_CI_STATE_DIR",
        "APP_TRACKING_STATE_DIR",
    ] {
        cmd.env_remove(key);
    }
    let output = cmd.output().unwrap();
    assert!(
        output.status.success(),
        "stdout:\n{}\nstderr:\n{}",
        String::from_utf8_lossy(&output.stdout),
        String::from_utf8_lossy(&output.stderr)
    );
    false
}

#[test]
fn execute_telemetry_manages_full_lifecycle_and_scopes() {
    if !run_in_clean_local_env(
        "APP_TRACKING_TELEMETRY_CMD_TEST",
        "client::cli::tests::execute_telemetry_manages_full_lifecycle_and_scopes",
    ) {
        return;
    }
    let dir = tempfile::tempdir().unwrap();
    let config = HostedCliConfig::new(
        "dalo",
        "1.4.2",
        "dalo telemetry",
        "Help prioritize Dalo commands and platform support.",
    )
    .with_origin("http://127.0.0.1:1")
    .with_state_root(dir.path().join("state"))
    .with_shared_profile_root(dir.path().join("profile"))
    .with_cache_root(dir.path().join("cache"))
    .with_offline(true)
    .with_interactive(false);

    // Initial status is undecided and creates no state directory.
    let status_json: serde_json::Value = serde_json::from_str(
        &execute_telemetry(&config, TelemetryAction::Status, OutputMode::Json).unwrap(),
    )
    .unwrap();
    assert_eq!(status_json["tool"], "dalo");
    assert_eq!(status_json["usage"]["decision"], "undecided");
    assert_eq!(status_json["profile_reset_pending"], false);
    assert!(!dir.path().join("state").exists());

    // Non-interactive enable without --accept refuses and prints the disclosure.
    let err = execute_telemetry(
        &config,
        TelemetryAction::Enable { accept: false },
        OutputMode::Human,
    )
    .unwrap_err();
    assert!(err.to_string().contains("dalo telemetry enable --accept"));
    assert!(
        err.to_string()
            .contains("https://app-tracking.sebastian-software.com/privacy")
    );

    // Enable with --accept grants usage reporting.
    let enabled_json: serde_json::Value = serde_json::from_str(
        &execute_telemetry(
            &config,
            TelemetryAction::Enable { accept: true },
            OutputMode::Json,
        )
        .unwrap(),
    )
    .unwrap();
    assert_eq!(enabled_json["usage"]["decision"], "granted");
    assert_eq!(enabled_json["repository_device_statistics_allowed"], false);

    // History -> Publication -> Profile lifecycle.
    let history_json: serde_json::Value = serde_json::from_str(
        &execute_telemetry(
            &config,
            TelemetryAction::History(ScopeAction::Enable { accept: true }),
            OutputMode::Json,
        )
        .unwrap(),
    )
    .unwrap();
    assert_eq!(history_json["decision"], "granted");

    let pub_json: serde_json::Value = serde_json::from_str(
        &execute_telemetry(
            &config,
            TelemetryAction::Publication(ScopeAction::Enable { accept: true }),
            OutputMode::Json,
        )
        .unwrap(),
    )
    .unwrap();
    assert_eq!(pub_json["decision"], "granted");

    let profile_json: serde_json::Value = serde_json::from_str(
        &execute_telemetry(
            &config,
            TelemetryAction::Profile(ProfileAction::Enable { accept: true }),
            OutputMode::Json,
        )
        .unwrap(),
    )
    .unwrap();
    assert_eq!(profile_json["decision"], "granted");

    // Profile reset requires --all-tools.
    assert!(
        execute_telemetry(
            &config,
            TelemetryAction::Profile(ProfileAction::Reset { all_tools: false }),
            OutputMode::Human,
        )
        .is_err()
    );
    let reset_json: serde_json::Value = serde_json::from_str(
        &execute_telemetry(
            &config,
            TelemetryAction::Profile(ProfileAction::Reset { all_tools: true }),
            OutputMode::Json,
        )
        .unwrap(),
    )
    .unwrap();
    assert_eq!(reset_json["profile_reset_pending"], true);

    // Preview succeeds cleanly.
    let preview = execute_telemetry(&config, TelemetryAction::Preview, OutputMode::Human).unwrap();
    assert!(preview.contains("No unsent usage data"));

    // Sync rejects offline mode.
    assert!(matches!(
        execute_telemetry(&config, TelemetryAction::Sync, OutputMode::Human),
        Err(TelemetryCommandError::Offline)
    ));

    // Disable stops usage reporting, all optional scopes, and service statistics.
    let disabled_json: serde_json::Value = serde_json::from_str(
        &execute_telemetry(&config, TelemetryAction::Disable, OutputMode::Json).unwrap(),
    )
    .unwrap();
    assert_eq!(disabled_json["usage"]["disabled"], true);
    assert_eq!(disabled_json["history"]["decision"], "declined");
    assert_eq!(disabled_json["publication"]["decision"], "declined");
    assert_eq!(disabled_json["profile"]["decision"], "declined");
    assert_eq!(disabled_json["service_statistics_allowed"], false);
    assert_eq!(disabled_json["repository_device_statistics_allowed"], false);

    // Delete marks pending deletion for the existing identity.
    let deleted_json: serde_json::Value = serde_json::from_str(
        &execute_telemetry(&config, TelemetryAction::Delete, OutputMode::Json).unwrap(),
    )
    .unwrap();
    assert_eq!(deleted_json["deletion_pending"], true);
    assert_eq!(deleted_json["handed_off"], false);

    // Reminder message embeds command_name and privacy disclosure.
    let reminder = hosted_reporting_reminder_message(&config.purpose, &config.command_name);
    assert!(reminder.contains("dalo telemetry status"));
    assert!(reminder.contains("https://app-tracking.sebastian-software.com/privacy"));
}

fn telemetry_contract() -> serde_json::Value {
    serde_json::from_str(include_str!("../../../fixtures/telemetry-command.json")).unwrap()
}

fn assert_telemetry_shape(
    contract: &serde_json::Value,
    value: &serde_json::Value,
    kind: &str,
    path: &str,
) {
    match kind {
        "boolean" => assert!(value.is_boolean(), "{path}: expected boolean, got {value}"),
        "integer" => assert!(value.is_u64(), "{path}: expected integer, got {value}"),
        "string" => assert!(value.is_string(), "{path}: expected string, got {value}"),
        "decision" => assert!(
            contract["decisions"].as_array().unwrap().contains(value),
            "{path}: unexpected decision {value}"
        ),
        "blocked_by" => assert!(
            value.is_null() || contract["blocked_by"].as_array().unwrap().contains(value),
            "{path}: unexpected blocked_by {value}"
        ),
        shape => {
            let expected = contract["shapes"][shape]
                .as_object()
                .unwrap_or_else(|| panic!("unknown contract shape {shape}"));
            let actual = value
                .as_object()
                .unwrap_or_else(|| panic!("{path}: expected {shape} object, got {value}"));
            let mut expected_keys: Vec<_> = expected.keys().collect();
            let mut actual_keys: Vec<_> = actual.keys().collect();
            expected_keys.sort();
            actual_keys.sort();
            assert_eq!(actual_keys, expected_keys, "{path}: {shape} keys");
            for (key, nested) in expected {
                assert_telemetry_shape(
                    contract,
                    &actual[key],
                    nested.as_str().unwrap(),
                    &format!("{path}.{key}"),
                );
            }
        }
    }
}

fn contract_action(argv: &[&str]) -> TelemetryAction {
    let scope = |sub: &str| match sub {
        "status" => ScopeAction::Status,
        "enable" => ScopeAction::Enable { accept: true },
        "disable" => ScopeAction::Disable,
        "sync" => ScopeAction::Sync,
        other => panic!("unmapped scope action {other}"),
    };
    match argv {
        ["status"] => TelemetryAction::Status,
        ["enable", ..] => TelemetryAction::Enable { accept: true },
        ["disable"] => TelemetryAction::Disable,
        ["delete"] => TelemetryAction::Delete,
        ["sync"] => TelemetryAction::Sync,
        ["history", sub, ..] => TelemetryAction::History(scope(sub)),
        ["publication", sub, ..] => TelemetryAction::Publication(scope(sub)),
        ["profile", "status"] => TelemetryAction::Profile(ProfileAction::Status),
        ["profile", "enable", ..] => {
            TelemetryAction::Profile(ProfileAction::Enable { accept: true })
        }
        ["profile", "disable"] => TelemetryAction::Profile(ProfileAction::Disable),
        ["profile", "sync"] => TelemetryAction::Profile(ProfileAction::Sync),
        ["profile", "reset", ..] => {
            TelemetryAction::Profile(ProfileAction::Reset { all_tools: true })
        }
        other => panic!("unmapped contract argv {other:?}"),
    }
}

#[test]
fn telemetry_json_output_matches_shared_contract() {
    if !run_in_clean_local_env(
        "APP_TRACKING_TELEMETRY_CONTRACT_TEST",
        "client::cli::tests::telemetry_json_output_matches_shared_contract",
    ) {
        return;
    }
    let contract = telemetry_contract();
    let dir = tempfile::tempdir().unwrap();
    let make_config = |offline: bool| {
        HostedCliConfig::new(
            "dalo",
            "1.4.2",
            "dalo telemetry",
            "Help prioritize Dalo commands and platform support.",
        )
        .with_origin("http://127.0.0.1:1")
        .with_state_root(dir.path().join("state"))
        .with_shared_profile_root(dir.path().join("profile"))
        .with_cache_root(dir.path().join("cache"))
        .with_offline(offline)
        .with_interactive(false)
    };
    for step in contract["scenario"].as_array().unwrap() {
        let argv: Vec<&str> = step["argv"]
            .as_array()
            .unwrap()
            .iter()
            .map(|arg| arg.as_str().unwrap())
            .collect();
        let config = make_config(!step["online"].as_bool().unwrap_or(false));
        let dry_run = argv.contains(&"--dry-run");
        let output = execute_telemetry_with_dry_run(
            &config,
            contract_action(&argv),
            OutputMode::Json,
            dry_run,
        )
        .unwrap_or_else(|err| panic!("{argv:?} failed: {err}"));
        let value: serde_json::Value = serde_json::from_str(&output).unwrap();
        assert_telemetry_shape(
            &contract,
            &value,
            step["shape"].as_str().unwrap(),
            &argv.join(" "),
        );
    }
}

fn assert_telemetry_values(actual: &serde_json::Value, expected: &serde_json::Value, path: &str) {
    for (key, value) in expected.as_object().unwrap() {
        let nested = format!("{path}.{key}");
        if value.is_object() {
            assert_telemetry_values(&actual[key], value, &nested);
        } else {
            assert_eq!(&actual[key], value, "{nested}");
        }
    }
}

#[test]
fn telemetry_json_output_matches_shared_value_scenarios() {
    if !run_in_clean_local_env(
        "APP_TRACKING_TELEMETRY_VALUE_CONTRACT_TEST",
        "client::cli::tests::telemetry_json_output_matches_shared_value_scenarios",
    ) {
        return;
    }
    let contract = telemetry_contract();
    for scenario in contract["value_scenarios"].as_array().unwrap() {
        let name = scenario["name"].as_str().unwrap();
        let dir = tempfile::tempdir().unwrap();
        let make_config = |offline: bool| {
            HostedCliConfig::new(
                "dalo",
                "1.4.2",
                "dalo telemetry",
                "Help prioritize Dalo commands and platform support.",
            )
            .with_origin("http://127.0.0.1:1")
            .with_state_root(dir.path().join("state"))
            .with_shared_profile_root(dir.path().join("profile"))
            .with_cache_root(dir.path().join("cache"))
            .with_offline(offline)
            .with_interactive(false)
        };
        for step in scenario["steps"].as_array().unwrap() {
            let argv: Vec<&str> = step["argv"]
                .as_array()
                .unwrap()
                .iter()
                .map(|arg| arg.as_str().unwrap())
                .collect();
            let label = format!("{name}: {}", argv.join(" "));
            let config = make_config(!step["online"].as_bool().unwrap_or(false));
            let output = execute_telemetry(&config, contract_action(&argv), OutputMode::Json)
                .unwrap_or_else(|err| panic!("{label} failed: {err}"));
            let value: serde_json::Value = serde_json::from_str(&output).unwrap();
            assert_telemetry_shape(&contract, &value, step["shape"].as_str().unwrap(), &label);
            if let Some(expected) = step.get("expect") {
                assert_telemetry_values(&value, expected, &label);
            }
        }
    }
}

#[cfg(feature = "clap")]
#[test]
fn clap_telemetry_command_parses_and_supports_dry_run() {
    if !run_in_clean_local_env(
        "APP_TRACKING_CLAP_CMD_TEST",
        "client::cli::tests::clap_telemetry_command_parses_and_supports_dry_run",
    ) {
        return;
    }
    use clap::Parser;

    #[derive(Parser)]
    struct TestCli {
        #[command(flatten)]
        telemetry: TelemetryCommand,
    }

    let dir = tempfile::tempdir().unwrap();
    let config = HostedCliConfig::new(
        "dalo",
        "1.4.2",
        "dalo telemetry",
        "Help prioritize Dalo commands.",
    )
    .with_origin("http://127.0.0.1:1")
    .with_state_root(dir.path().join("state"))
    .with_shared_profile_root(dir.path().join("profile"))
    .with_offline(true)
    .with_interactive(false);

    let parsed = TestCli::parse_from(["dalo", "enable", "--accept"]);
    let dry = run_telemetry(&config, &parsed.telemetry, true, true).unwrap();
    let dry_json: serde_json::Value = serde_json::from_str(&dry).unwrap();
    assert_eq!(dry_json["dry_run"], true);
    assert_eq!(dry_json["action"], "enable");
    assert!(!dir.path().join("state").exists());

    let parsed_reset = TestCli::parse_from(["dalo", "profile", "reset", "--all-tools"]);
    assert_eq!(
        parsed_reset.telemetry.to_action(),
        TelemetryAction::Profile(ProfileAction::Reset { all_tools: true })
    );
}

#[test]
fn service_statistics_policy_respects_personal_disabled_veto_in_ci() {
    const MODE_ENV: &str = "APP_TRACKING_CI_PERSONAL_VETO_MODE";
    const DISABLED_ROOT_ENV: &str = "APP_TRACKING_TEST_DISABLED_ROOT";
    const DECLINED_ROOT_ENV: &str = "APP_TRACKING_TEST_DECLINED_ROOT";
    const OPTED_IN_ROOT_ENV: &str = "APP_TRACKING_TEST_OPTED_IN_ROOT";

    if let Ok(mode) = std::env::var(MODE_ENV) {
        let disabled_root = PathBuf::from(std::env::var_os(DISABLED_ROOT_ENV).unwrap());
        let declined_root = PathBuf::from(std::env::var_os(DECLINED_ROOT_ENV).unwrap());
        let opted_in_root = PathBuf::from(std::env::var_os(OPTED_IN_ROOT_ENV).unwrap());
        let make_config = |root: PathBuf| {
            HostedCliConfig::new("dalo", "1.4.2", "dalo telemetry", "Help prioritize Dalo.")
                .with_origin("http://127.0.0.1:1")
                .with_state_root(root)
                .with_ci_state_dir_env_var("DALO_TELEMETRY_CI_STATE")
                .with_offline(true)
                .with_interactive(false)
        };

        assert!(is_ci_environment());
        let disabled_cfg = make_config(disabled_root);
        let disabled_policy = disabled_cfg.service_statistics_policy();
        assert!(!disabled_policy.service_statistics_allowed());
        assert!(!disabled_policy.repository_device_statistics_allowed());

        let status_json: serde_json::Value = serde_json::from_str(
            &execute_telemetry(&disabled_cfg, TelemetryAction::Status, OutputMode::Json).unwrap(),
        )
        .unwrap();
        assert_eq!(status_json["ci"], true);
        assert_eq!(status_json["service_statistics_allowed"], false);
        assert_eq!(status_json["repository_device_statistics_allowed"], false);

        if mode == "no-ci-root" {
            // Ordinary CI run without an isolated CI root must never reuse personal usage consent.
            let opted_in_cfg = make_config(opted_in_root);
            let reporting_status = opted_in_cfg.reporting_client().unwrap().status().unwrap();
            assert!(!reporting_status.opt_in);
            assert!(!reporting_status.collect_opt_in);
            let opted_in_policy = opted_in_cfg.service_statistics_policy();
            assert!(opted_in_policy.service_statistics_allowed());
            assert!(!opted_in_policy.repository_device_statistics_allowed());
        } else if mode == "with-ci-root" {
            // Personal declined choice (not disabled) still blocks repository-device pairs
            // even when an isolated CI state root is configured and undecided.
            let declined_cfg = make_config(declined_root);
            let declined_policy = declined_cfg.service_statistics_policy();
            assert!(declined_policy.service_statistics_allowed());
            assert!(!declined_policy.repository_device_statistics_allowed());

            // Even if CI reporting is explicitly enabled in the isolated CI state root,
            // a personal disabled veto still suppresses CI service statistics.
            execute_telemetry(&disabled_cfg, TelemetryAction::EnableCi, OutputMode::Json).unwrap();
            let after_enable_ci = disabled_cfg.service_statistics_policy();
            assert!(!after_enable_ci.service_statistics_allowed());
            assert!(!after_enable_ci.repository_device_statistics_allowed());
        } else {
            panic!("unexpected test mode: {mode}");
        }
        return;
    }

    let dir = tempfile::tempdir().unwrap();
    let disabled_root = dir.path().join("personal-disabled");
    let declined_root = dir.path().join("personal-declined");
    let opted_in_root = dir.path().join("personal-opted-in");
    let ci_root = dir.path().join("ci-state");
    std::fs::create_dir(&ci_root).unwrap();
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        std::fs::set_permissions(&ci_root, std::fs::Permissions::from_mode(0o700)).unwrap();
    }

    let offline_personal = Policy {
        offline: true,
        ..Policy::default()
    };
    Client::registered("http://127.0.0.1:1", &disabled_root, "dalo", "1.4.2")
        .unwrap()
        .with_policy(offline_personal.clone())
        .set_disabled(true)
        .unwrap();
    Client::registered("http://127.0.0.1:1", &declined_root, "dalo", "1.4.2")
        .unwrap()
        .with_policy(offline_personal.clone())
        .set_opt_in(false)
        .unwrap();
    Client::registered("http://127.0.0.1:1", &opted_in_root, "dalo", "1.4.2")
        .unwrap()
        .with_policy(offline_personal)
        .set_opt_in(true)
        .unwrap();

    for (mode, extra_env) in [
        ("no-ci-root", vec![]),
        (
            "with-ci-root",
            vec![
                ("APP_TRACKING_CI", CONS_REV_STR),
                ("DALO_TELEMETRY_CI_STATE", ci_root.to_str().unwrap()),
            ],
        ),
    ] {
        let mut cmd = std::process::Command::new(std::env::current_exe().unwrap());
        cmd.args([
            "--exact",
            "client::cli::tests::service_statistics_policy_respects_personal_disabled_veto_in_ci",
        ]);
        for key in [
            "CI",
            "CONTINUOUS_INTEGRATION",
            "GITHUB_ACTIONS",
            "GITLAB_CI",
            "BUILDKITE",
            "CIRCLECI",
            "JENKINS_URL",
            "TF_BUILD",
            "DO_NOT_TRACK",
            "APP_TRACKING_TELEMETRY",
            "APP_TRACKING_SERVICE_STATISTICS",
            "APP_TRACKING_CI",
            "APP_TRACKING_CI_STATE_DIR",
            "APP_TRACKING_STATE_DIR",
            "DALO_TELEMETRY_CI_STATE",
        ] {
            cmd.env_remove(key);
        }
        cmd.env(MODE_ENV, mode)
            .env("CI", "1")
            .env(DISABLED_ROOT_ENV, &disabled_root)
            .env(DECLINED_ROOT_ENV, &declined_root)
            .env(OPTED_IN_ROOT_ENV, &opted_in_root);
        for (k, v) in extra_env {
            cmd.env(k, v);
        }
        let output = cmd.output().unwrap();
        assert!(
            output.status.success(),
            "mode={mode}\nstdout:\n{}\nstderr:\n{}",
            String::from_utf8_lossy(&output.stdout),
            String::from_utf8_lossy(&output.stderr)
        );
    }
}

fn fixture_action(args: &[serde_json::Value]) -> TelemetryAction {
    let args: Vec<&str> = args.iter().map(|arg| arg.as_str().unwrap()).collect();
    match args.as_slice() {
        ["enable", "--accept"] => TelemetryAction::Enable { accept: true },
        ["disable"] => TelemetryAction::Disable,
        ["delete"] => TelemetryAction::Delete,
        ["history", "enable", "--accept"] => {
            TelemetryAction::History(ScopeAction::Enable { accept: true })
        }
        ["history", "disable"] => TelemetryAction::History(ScopeAction::Disable),
        ["publication", "enable", "--accept"] => {
            TelemetryAction::Publication(ScopeAction::Enable { accept: true })
        }
        ["publication", "disable"] => TelemetryAction::Publication(ScopeAction::Disable),
        other => panic!("unknown fixture action: {other:?}"),
    }
}

#[test]
fn personal_controls_act_on_personal_state_in_unconfigured_ci() {
    const PHASE_ENV: &str = "APP_TRACKING_TEST_CI_FALLBACK_PHASE";
    const ROOT_ENV: &str = "APP_TRACKING_TEST_CI_FALLBACK_ROOT";
    const TEST_NAME: &str =
        "client::cli::tests::personal_controls_act_on_personal_state_in_unconfigured_ci";
    let contract: serde_json::Value =
        serde_json::from_str(include_str!("../../../fixtures/cli-settings.json")).unwrap();
    let scenarios = contract["personalControlsInUnconfiguredCi"]
        .as_array()
        .unwrap();
    let config = |root: PathBuf| {
        HostedCliConfig::new("dalo", "1.4.2", "dalo telemetry", "Help prioritize Dalo.")
            .with_origin("http://127.0.0.1:1")
            .with_state_root(root)
            .with_ci_state_dir_env_var("DALO_TELEMETRY_CI_STATE")
            .with_offline(true)
            .with_interactive(false)
    };

    if let Ok(phase) = std::env::var(PHASE_ENV) {
        let base = PathBuf::from(std::env::var_os(ROOT_ENV).unwrap());
        assert_eq!(is_ci_environment(), phase == "ci");
        for (index, case) in scenarios.iter().enumerate() {
            let config = config(base.join(index.to_string()));
            for step in case[phase.as_str()].as_array().unwrap() {
                execute_telemetry(
                    &config,
                    fixture_action(step.as_array().unwrap()),
                    OutputMode::Json,
                )
                .unwrap_or_else(|error| panic!("{case}: {error:?}"));
            }
        }
        return;
    }

    let dir = tempfile::tempdir().unwrap();
    for (phase, ci) in [("local", None), ("ci", Some("1"))] {
        let mut cmd = std::process::Command::new(std::env::current_exe().unwrap());
        cmd.args(["--exact", TEST_NAME]);
        for key in [
            "CI",
            "CONTINUOUS_INTEGRATION",
            "GITHUB_ACTIONS",
            "GITLAB_CI",
            "BUILDKITE",
            "CIRCLECI",
            "JENKINS_URL",
            "TF_BUILD",
            "DO_NOT_TRACK",
            "APP_TRACKING_TELEMETRY",
            "APP_TRACKING_SERVICE_STATISTICS",
            "APP_TRACKING_CI",
            "APP_TRACKING_CI_STATE_DIR",
            "APP_TRACKING_STATE_DIR",
            "DALO_TELEMETRY_CI_STATE",
        ] {
            cmd.env_remove(key);
        }
        cmd.env(PHASE_ENV, phase).env(ROOT_ENV, dir.path());
        if let Some(value) = ci {
            cmd.env("CI", value);
        }
        let output = cmd.output().unwrap();
        assert!(
            output.status.success(),
            "phase={phase}\nstdout:\n{}\nstderr:\n{}",
            String::from_utf8_lossy(&output.stdout),
            String::from_utf8_lossy(&output.stderr)
        );
    }

    for (index, case) in scenarios.iter().enumerate() {
        let root = dir.path().join(index.to_string());
        let personal = Client::registered("http://127.0.0.1:1", &root, "dalo", "1.4.2")
            .unwrap()
            .with_policy(Policy {
                offline: true,
                ..Policy::default()
            });
        let status = serde_json::to_value(personal.status().unwrap()).unwrap();
        assert_eq!(status["decision"], case["decision"], "{case}");
        assert_eq!(status["collect_opt_in"], case["collect"], "{case}");
        assert_eq!(status["disabled"], case["disabled"], "{case}");
        assert_eq!(status["deletion_pending"], case["pending"], "{case}");
        let history = serde_json::to_value(personal.history_status().unwrap()).unwrap();
        assert_eq!(history["decision"], case["history"], "{case}");
        let publication = serde_json::to_value(personal.public_usage_status().unwrap()).unwrap();
        assert_eq!(publication["decision"], case["publication"], "{case}");
        // No command may create an unused CI namespace beside the personal state.
        let mut pending = vec![root];
        while let Some(path) = pending.pop() {
            for entry in std::fs::read_dir(&path).unwrap() {
                let entry = entry.unwrap();
                if entry.file_type().unwrap().is_dir() {
                    assert_ne!(
                        entry.file_name(),
                        "ci",
                        "{case}: {}",
                        entry.path().display()
                    );
                    pending.push(entry.path());
                }
            }
        }
    }
}

#[test]
fn hosted_update_client_applies_saved_and_shared_service_statistics_vetoes() {
    const CASE_ENV: &str = "APP_TRACKING_TEST_UPDATE_STATS_CASE";
    const ROOT_ENV: &str = "APP_TRACKING_TEST_UPDATE_STATS_ROOT";
    const ORIGIN_ENV: &str = "APP_TRACKING_TEST_UPDATE_STATS_ORIGIN";
    const TEST_NAME: &str = "client::cli::tests::hosted_update_client_applies_saved_and_shared_service_statistics_vetoes";
    let contract: serde_json::Value =
        serde_json::from_str(include_str!("../../../fixtures/cli-settings.json")).unwrap();
    let scenarios = contract["updateServiceStatistics"].as_array().unwrap();

    if let Ok(index) = std::env::var(CASE_ENV) {
        let case = &scenarios[index.parse::<usize>().unwrap()];
        let root = PathBuf::from(std::env::var_os(ROOT_ENV).unwrap());
        let config =
            HostedCliConfig::new("dalo", "1.4.2", "dalo telemetry", "Help prioritize Dalo.")
                .with_origin(std::env::var(ORIGIN_ENV).unwrap())
                .with_state_root(root.join("state"))
                .with_cache_root(root.join("cache"))
                .with_interactive(false);
        for action in case["actions"].as_array().unwrap() {
            let action = match action.as_str().unwrap() {
                "disable" => TelemetryAction::Disable,
                other => panic!("unknown fixture action: {other}"),
            };
            execute_telemetry(&config, action, OutputMode::Json).unwrap();
        }
        // Only the request headers matter; the stub answers without a release.
        let _ = config.update_client().unwrap().check(crate::Mode::Enabled);
        return;
    }

    for (index, case) in scenarios.iter().enumerate() {
        let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let origin = format!("http://{}", listener.local_addr().unwrap());
        let server = std::thread::spawn(move || {
            use std::io::{Read, Write};
            let (mut stream, _) = listener.accept().unwrap();
            let mut request = Vec::new();
            let mut buffer = [0_u8; 1024];
            while !request.windows(4).any(|window| window == b"\r\n\r\n") {
                let read = stream.read(&mut buffer).unwrap();
                if read == 0 {
                    break;
                }
                request.extend_from_slice(&buffer[..read]);
            }
            let _ = stream.write_all(
                b"HTTP/1.1 404 Not Found\r\nContent-Length: 0\r\nConnection: close\r\n\r\n",
            );
            String::from_utf8_lossy(&request).to_ascii_lowercase()
        });
        let dir = tempfile::tempdir().unwrap();
        let mut cmd = std::process::Command::new(std::env::current_exe().unwrap());
        cmd.args(["--exact", TEST_NAME]);
        for key in [
            "CI",
            "CONTINUOUS_INTEGRATION",
            "GITHUB_ACTIONS",
            "GITLAB_CI",
            "BUILDKITE",
            "CIRCLECI",
            "JENKINS_URL",
            "TF_BUILD",
            "DO_NOT_TRACK",
            "APP_TRACKING_TELEMETRY",
            "APP_TRACKING_SERVICE_STATISTICS",
            "APP_TRACKING_CI",
            "APP_TRACKING_CI_STATE_DIR",
            "APP_TRACKING_STATE_DIR",
        ] {
            cmd.env_remove(key);
        }
        cmd.env(CASE_ENV, index.to_string())
            .env(ROOT_ENV, dir.path())
            .env(ORIGIN_ENV, &origin);
        for (key, value) in case["env"].as_object().unwrap() {
            cmd.env(key, value.as_str().unwrap());
        }
        let output = cmd.output().unwrap();
        assert!(
            output.status.success(),
            "{case}\nstdout:\n{}\nstderr:\n{}",
            String::from_utf8_lossy(&output.stdout),
            String::from_utf8_lossy(&output.stderr)
        );
        let request = server.join().unwrap();
        let user_agent = request
            .lines()
            .find_map(|line| line.strip_prefix("user-agent: "))
            .unwrap_or_default()
            .to_owned();
        let expected = case["userAgent"].as_str().unwrap().to_ascii_lowercase();
        if expected == "app-tracking-update-client" {
            assert_eq!(user_agent, expected, "{case}");
        } else {
            assert!(
                user_agent.starts_with(&format!("{expected} (")),
                "{case}: {user_agent}"
            );
        }
        assert_eq!(
            request.contains("\r\ndnt: 1\r\n"),
            case["dnt"].as_bool().unwrap(),
            "{case}"
        );
    }
}

const CONS_REV_STR: &str = crate::telemetry::CONSENT_REVISION;

#[test]
fn stale_profile_lock_degrades_telemetry_status_with_recovery_hint() {
    const CHILD_ENV: &str = "APP_TRACKING_TEST_STALE_PROFILE_LOCK_CHILD";
    if std::env::var_os(CHILD_ENV).is_some() {
        let dir = tempfile::tempdir().unwrap();
        let shared = dir.path().join("shared");
        let config = HostedCliConfig::new("dalo", "1.0.0", "dalo telemetry", "Understand usage.")
            .with_state_root(dir.path().join("state"))
            .with_shared_profile_root(&shared)
            .with_offline(true);
        let client = config.reporting_client().unwrap();
        client.set_opt_in(true).unwrap();
        client.set_profile_linking_v2(true).unwrap();
        let lock = shared
            .join("profiles-v2")
            .join(super::super::hash(
                super::super::hosted_reporting_origin().as_bytes(),
            ))
            .join("profile.lock");
        std::fs::create_dir_all(&lock).unwrap();
        let human = execute_telemetry(&config, TelemetryAction::Status, OutputMode::Human).unwrap();
        assert!(human.contains("profile.lock"), "expected hint in: {human}");
        let json_text =
            execute_telemetry(&config, TelemetryAction::Status, OutputMode::Json).unwrap();
        let json: serde_json::Value = serde_json::from_str(&json_text).unwrap();
        assert_eq!(json["profile"]["decision"], "undecided");
        // `profile enable` reports the lock instead of suggesting `--accept`.
        let enable = execute_telemetry(
            &config,
            TelemetryAction::Profile(ProfileAction::Enable { accept: false }),
            OutputMode::Human,
        )
        .unwrap_err();
        assert_eq!(enable.to_string(), super::messages::error("busy"));
        std::fs::remove_dir(&lock).unwrap();
        return;
    }
    let mut cmd = std::process::Command::new(std::env::current_exe().unwrap());
    cmd.args([
        "--exact",
        "client::cli::tests::stale_profile_lock_degrades_telemetry_status_with_recovery_hint",
    ]);
    for key in [
        "CI",
        "CONTINUOUS_INTEGRATION",
        "GITHUB_ACTIONS",
        "GITLAB_CI",
        "BUILDKITE",
        "CIRCLECI",
        "JENKINS_URL",
        "TF_BUILD",
        "DO_NOT_TRACK",
        "APP_TRACKING_TELEMETRY",
        "APP_TRACKING_CI",
        "APP_TRACKING_CI_STATE_DIR",
        "APP_TRACKING_STATE_DIR",
    ] {
        cmd.env_remove(key);
    }
    cmd.env(CHILD_ENV, "1");
    let output = cmd.output().unwrap();
    assert!(
        output.status.success(),
        "stdout:\n{}\nstderr:\n{}",
        String::from_utf8_lossy(&output.stdout),
        String::from_utf8_lossy(&output.stderr)
    );
}

#[test]
fn cli_with_legacy_stream_routes_once_and_reuses_observed_policy() {
    let temp = tempfile::tempdir().unwrap();
    let path = temp.path().join("private");
    let offline = Policy {
        offline: true,
        ..Policy::default()
    };
    let make_legacy =
        || crate::telemetry::Client::new("https://tracking.example.com", &path, "dalo").unwrap();

    // 1. Legacy opted in, unified undecided -> counts ONLY in legacy, blocks repo-device pairs.
    let legacy = make_legacy();
    legacy
        .control(crate::telemetry::Control::Enable, &offline)
        .unwrap();
    let mut cli =
        CliClient::new(reporting(&path, offline.clone())).with_legacy_stream(make_legacy());
    assert_eq!(
        cli.record_invocation("cli.invocation", command()).unwrap(),
        InvocationRecorded::Reporting(Recorded::Counted),
    );
    assert!(!cli.complete().unwrap());
    assert_eq!(cli.status().unwrap().open_dimensions, 0);
    assert_eq!(legacy.status(&offline).unwrap().open_dimensions, 1);
    assert_eq!(cli.observed_legacy_blocks_repository_device(), Some(true));
    let stats = cli.service_statistics_policy(false, false);
    assert!(stats.service_statistics_allowed());
    assert!(!stats.repository_device_statistics_allowed());

    // 2. Unified opted in -> counts ONLY in unified, never touches legacy.
    let client = reporting(&path, offline.clone());
    client.set_opt_in(true).unwrap();
    let mut cli = CliClient::new(client).with_legacy_stream(make_legacy());
    assert_eq!(
        cli.record_invocation("cli.invocation", command()).unwrap(),
        InvocationRecorded::Reporting(Recorded::Counted),
    );
    assert!(!cli.complete().unwrap());
    assert_eq!(cli.status().unwrap().open_dimensions, 1);
    assert_eq!(legacy.status(&offline).unwrap().open_dimensions, 1);
    assert_eq!(cli.observed_legacy_blocks_repository_device(), None);

    // 3. Reporting disabled vetoes legacy and discards legacy queue.
    let client = reporting(&path, offline.clone());
    client.set_disabled(true).unwrap();
    let mut cli = CliClient::new(client).with_legacy_stream(make_legacy());
    assert_eq!(
        cli.record_invocation("cli.invocation", command()).unwrap(),
        InvocationRecorded::Reporting(Recorded::Suppressed),
    );
    assert_eq!(legacy.status(&offline).unwrap().open_dimensions, 0);
    assert!(
        !cli.service_statistics_policy(false, false)
            .service_statistics_allowed()
    );

    // 4. Busy reporting state leaves legacy queue untouched.
    let client = reporting(&path, offline.clone());
    client.set_disabled(false).unwrap();
    client.set_opt_in(false).unwrap();
    legacy
        .run_in_background(
            &offline,
            Some(crate::telemetry::Invocation {
                command: "status",
                tool_version: "1.0.0",
            }),
            || crate::project::RepositoryContext {
                origin: crate::project::Origin::Absent,
                package_json: None,
            },
            false,
        )
        .unwrap();
    assert_eq!(legacy.status(&offline).unwrap().open_dimensions, 1);
    let _busy = Store::open(&reporting(&path, offline.clone()), false)
        .unwrap()
        .unwrap();
    let mut cli =
        CliClient::new(reporting(&path, offline.clone())).with_legacy_stream(make_legacy());
    assert!(matches!(
        cli.record_invocation("cli.invocation", command()),
        Err(Error::Busy)
    ));
    drop(_busy);
    assert_eq!(legacy.status(&offline).unwrap().open_dimensions, 1);
}

#[test]
fn legacy_worker_factory_is_only_called_for_its_reserved_entry() {
    assert!(
        handle_legacy_worker([OsString::from("status")], || panic!("unexpected client")).is_none()
    );
    assert!(matches!(
        handle_legacy_worker(
            [OsString::from(crate::telemetry::BACKGROUND_WORKER_ARGUMENT)],
            || panic!("missing token"),
        ),
        Some(Err(Error::Background)),
    ));
}

#[test]
fn internal_worker_preserves_update_error_categories() {
    assert!(matches!(
        handle_internal_workers(
            [OsString::from(UPDATE_WORKER_ARGUMENT)],
            || panic!("unexpected reporting"),
            || Err(crate::Error::InvalidConfiguration),
        ),
        Some(Err(Error::Configuration)),
    ));
    assert!(matches!(
        handle_internal_workers(
            [OsString::from(UPDATE_WORKER_ARGUMENT)],
            || panic!("unexpected reporting"),
            || Err(crate::Error::Cache),
        ),
        Some(Err(Error::State)),
    ));
    assert!(matches!(
        handle_internal_workers(
            [OsString::from(UPDATE_WORKER_ARGUMENT)],
            || panic!("unexpected reporting"),
            || Err(crate::Error::HttpStatus(503)),
        ),
        Some(Err(Error::HttpStatus(503))),
    ));
    assert!(matches!(
        handle_internal_workers(
            [OsString::from(UPDATE_WORKER_ARGUMENT)],
            || panic!("unexpected reporting"),
            || Err(crate::Error::Network),
        ),
        Some(Err(Error::Network)),
    ));
    assert!(matches!(
        handle_internal_workers(
            [OsString::from(UPDATE_WORKER_ARGUMENT)],
            || panic!("unexpected reporting"),
            || Err(crate::Error::Background),
        ),
        Some(Err(Error::Background)),
    ));
}

#[test]
fn cli_withdraw_and_disable_sync_pending_additional_withdrawals() {
    use std::io::{Read, Write};
    use std::net::TcpListener;

    for disable in [false, true] {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let origin = format!("http://{}", listener.local_addr().unwrap());
        let root = tempfile::tempdir().unwrap();
        let client = Client::registered(&origin, root.path(), "dalo", "1.0.0").unwrap();
        client.set_opt_in(true).unwrap();
        client.set_history_opt_in(true).unwrap();
        client.set_public_usage_opt_in(true).unwrap();

        let server = std::thread::spawn(move || {
            let mut paths = Vec::new();
            for _ in 0..2 {
                let (mut socket, _) = listener.accept().unwrap();
                socket
                    .set_read_timeout(Some(std::time::Duration::from_secs(2)))
                    .unwrap();
                let mut headers = Vec::new();
                let mut byte = [0];
                while !headers.ends_with(b"\r\n\r\n") {
                    socket.read_exact(&mut byte).unwrap();
                    headers.push(byte[0]);
                }
                let headers = String::from_utf8(headers).unwrap();
                let first_line = headers.lines().next().unwrap().to_owned();
                paths.push(first_line);
                let length = headers
                    .to_ascii_lowercase()
                    .lines()
                    .find_map(|line| line.strip_prefix("content-length: "))
                    .unwrap()
                    .parse::<usize>()
                    .unwrap();
                let mut body = vec![0; length];
                socket.read_exact(&mut body).unwrap();
                write!(
                    socket,
                    "HTTP/1.1 200 OK\r\nCache-Control: no-store\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
                    body.len()
                )
                .unwrap();
                socket.write_all(&body).unwrap();
            }
            paths
        });

        let cli = CliClient::new(client);
        if disable {
            cli.disable_reporting().unwrap();
        } else {
            cli.withdraw_reporting().unwrap();
        }
        let paths = server.join().unwrap();
        assert_eq!(paths.len(), 2);
        assert!(paths[0].starts_with("PUT /v1/public-permissions/events/"));
        assert!(paths[1].starts_with("PUT /v1/history-permissions/events/"));
        assert!(!cli.reporting.history_status().unwrap().pending);
        assert!(!cli.reporting.public_usage_status().unwrap().pending);
    }
}

#[test]
fn dry_run_status_preview_and_policy_probe_never_mutate_or_discard_state() {
    if !run_in_clean_local_env(
        "APP_TRACKING_DRY_RUN_READONLY_TEST",
        "client::cli::tests::dry_run_status_preview_and_policy_probe_never_mutate_or_discard_state",
    ) {
        return;
    }
    let dir = tempfile::tempdir().unwrap();
    let state_root = dir.path().join("state");
    let client = Client::registered("http://127.0.0.1:1", &state_root, "dalo", "1.4.2")
        .unwrap()
        .with_policy(Policy {
            offline: true,
            ..Policy::default()
        });
    client.set_opt_in(true).unwrap();
    assert_eq!(
        client.record("cli.invocation", command).unwrap(),
        Recorded::Counted
    );

    // Also add an expired row in queue.json and a project-cache.json file.
    let state_dir = client.directory.clone();
    let state_file = state_dir.join("state.json");
    let queue_file = state_dir.join("queue.json");
    let project_cache_file = state_dir.join("project-cache.json");
    {
        let mut queue_json: serde_json::Value =
            serde_json::from_slice(&fs::read(&queue_file).unwrap()).unwrap();
        let mut expired = queue_json["open"]
            .as_object()
            .unwrap()
            .values()
            .next()
            .unwrap()
            .clone();
        expired["day"] = serde_json::json!(1);
        let expired_key = serde_json::to_string(&expired).unwrap();
        queue_json["open"]
            .as_object_mut()
            .unwrap()
            .insert(expired_key, expired);
        fs::write(&queue_file, serde_json::to_vec(&queue_json).unwrap()).unwrap();
    }
    fs::write(
        &project_cache_file,
        br#"{"schema_version":1,"salt":"0000000000000000000000000000000000000000000000000000000000000000","entries":{}}"#,
    )
    .unwrap();
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        fs::set_permissions(&project_cache_file, fs::Permissions::from_mode(0o600)).unwrap();
    }

    let state_before = fs::read(&state_file).unwrap();
    let queue_before = fs::read(&queue_file).unwrap();
    let cache_before = fs::read(&project_cache_file).unwrap();

    // Configure an active veto (host_telemetry_disabled = true).
    let vetoed_config = HostedCliConfig::new(
        "dalo",
        "1.4.2",
        "dalo telemetry",
        "Help prioritize Dalo commands.",
    )
    .with_origin("http://127.0.0.1:1")
    .with_state_root(&state_root)
    .with_shared_profile_root(dir.path().join("profile"))
    .with_offline(true)
    .with_host_telemetry_disabled(true)
    .with_interactive(false);

    // 1. Policy probe must not write or prune state/queue/cache.
    let policy = vetoed_config.service_statistics_policy();
    assert!(!policy.service_statistics_allowed());
    assert_eq!(fs::read(&state_file).unwrap(), state_before);
    assert_eq!(fs::read(&queue_file).unwrap(), queue_before);
    assert_eq!(fs::read(&project_cache_file).unwrap(), cache_before);

    // 2. --dry-run status and preview must not write, prune, or discard queued rows.
    let status_out = super::telemetry_command::execute_telemetry_with_dry_run(
        &vetoed_config,
        TelemetryAction::Status,
        OutputMode::Json,
        true,
    )
    .unwrap();
    let status_json: serde_json::Value = serde_json::from_str(&status_out).unwrap();
    assert_eq!(status_json["usage"]["open_dimensions"], 0);
    assert_eq!(fs::read(&state_file).unwrap(), state_before);
    assert_eq!(fs::read(&queue_file).unwrap(), queue_before);
    assert_eq!(fs::read(&project_cache_file).unwrap(), cache_before);

    let preview_out = super::telemetry_command::execute_telemetry_with_dry_run(
        &vetoed_config,
        TelemetryAction::Preview,
        OutputMode::Json,
        true,
    )
    .unwrap();
    let preview_json: serde_json::Value = serde_json::from_str(&preview_out).unwrap();
    assert_eq!(preview_json["open"].as_array().unwrap().len(), 0);
    assert_eq!(fs::read(&state_file).unwrap(), state_before);
    assert_eq!(fs::read(&queue_file).unwrap(), queue_before);
    assert_eq!(fs::read(&project_cache_file).unwrap(), cache_before);

    #[cfg(feature = "clap")]
    {
        use clap::Parser;
        #[derive(Parser)]
        struct TestCli {
            #[command(flatten)]
            telemetry: TelemetryCommand,
        }
        let parsed_status = TestCli::parse_from(["dalo", "status"]);
        run_telemetry(&vetoed_config, &parsed_status.telemetry, true, true).unwrap();
        let parsed_preview = TestCli::parse_from(["dalo", "preview"]);
        run_telemetry(&vetoed_config, &parsed_preview.telemetry, true, true).unwrap();
        assert_eq!(fs::read(&state_file).unwrap(), state_before);
        assert_eq!(fs::read(&queue_file).unwrap(), queue_before);
        assert_eq!(fs::read(&project_cache_file).unwrap(), cache_before);
    }
}

#[test]
fn zero_dependency_dry_run_describes_mutations_without_writing_state() {
    let dir = tempfile::tempdir().unwrap();
    let state_root = dir.path().join("state");
    let config = HostedCliConfig::new(
        "dalo",
        "1.4.2",
        "dalo telemetry",
        "Help prioritize Dalo commands.",
    )
    .with_origin("http://127.0.0.1:1")
    .with_state_root(&state_root)
    .with_shared_profile_root(dir.path().join("profile"))
    .with_cache_root(dir.path().join("cache"))
    .with_interactive(false);

    let human =
        execute_telemetry_with_dry_run(&config, TelemetryAction::Delete, OutputMode::Human, true)
            .unwrap();
    assert_eq!(
        human,
        "Dry run: would execute `dalo telemetry delete` for dalo (no state or network changes made)."
    );
    let json = execute_telemetry_with_dry_run(
        &config,
        TelemetryAction::Profile(ProfileAction::Reset { all_tools: true }),
        OutputMode::Json,
        true,
    )
    .unwrap();
    let value: serde_json::Value = serde_json::from_str(&json).unwrap();
    assert_eq!(
        value,
        serde_json::json!({"dry_run": true, "tool": "dalo", "action": "profile reset"})
    );
    assert!(!state_root.exists());

    let empty = HostedCliConfig::new("dalo", "1.4.2", " ", "Help prioritize Dalo commands.");
    assert!(matches!(
        execute_telemetry_with_dry_run(&empty, TelemetryAction::Delete, OutputMode::Json, true),
        Err(TelemetryCommandError::Client(Error::Configuration))
    ));
}

#[test]
fn shared_cli_settings_scenarios_run_through_cli_client() {
    let contract: serde_json::Value =
        serde_json::from_str(include_str!("../../../fixtures/cli-settings.json")).unwrap();
    for case in contract["scenarios"].as_array().unwrap() {
        let directory = tempfile::tempdir().unwrap();
        let p = &case["policy"];
        let client = Client::registered("http://127.0.0.1:1", directory.path(), "ardo", "1.0.0")
            .unwrap()
            .with_policy(Policy {
                offline: p["offline"].as_bool().unwrap_or(false),
                do_not_track: p["doNotTrack"].as_bool().unwrap_or(false),
                host_disabled: p["hostDisabled"].as_bool().unwrap_or(false),
                telemetry: p["telemetry"].as_str().map(str::to_owned),
                ci: p["ci"].as_bool().unwrap_or(false),
                ci_revision: p["ciRevision"].as_str().map(str::to_owned),
                isolated_ci_state: p["isolatedCiState"].as_bool().unwrap_or(false),
                ..Default::default()
            });
        let mut cli = CliClient::new(client);
        for action in case["actions"].as_array().unwrap() {
            match action.as_str().unwrap() {
                "enable" => {
                    cli.reporting.set_opt_in(true).unwrap();
                    cli.reporting.set_disabled(false).unwrap();
                }
                "record" => {
                    cli.record_invocation(
                        "cli.invocation",
                        [("command".into(), "build".into())].into(),
                    )
                    .unwrap();
                }
                "withdraw" => {
                    cli.withdraw_reporting().unwrap();
                }
                "disable" => {
                    cli.disable_reporting().unwrap();
                }
                "delete" => {
                    let deletion = cli.delete_reporting().unwrap();
                    assert_eq!(
                        deletion.status.deletion_pending,
                        case["pending"].as_bool().unwrap(),
                        "{case}"
                    );
                    assert!(!deletion.handed_off.unwrap(), "{case}");
                }
                other => panic!("unknown fixture action: {other}"),
            }
        }
        let status = serde_json::to_value(cli.status().unwrap()).unwrap();
        assert_eq!(status["decision"], case["decision"], "{case}");
        assert_eq!(status["collect_opt_in"], case["collect"], "{case}");
        assert_eq!(status["deletion_pending"], case["pending"], "{case}");
        assert_eq!(status["disabled"], case["disabled"], "{case}");
        let preview_text = cli.preview().unwrap();
        let preview: serde_json::Value = serde_json::from_str(&preview_text).unwrap();
        assert_eq!(
            preview["open"].as_array().unwrap().len() as u64,
            case["rows"].as_u64().unwrap(),
            "{case}"
        );
        assert!(!preview_text.contains("token"));
        assert_eq!(
            cli.reporting.history_status().unwrap().decision,
            OptInDecision::Undecided,
            "{case}"
        );
        assert_eq!(
            cli.reporting.public_usage_status().unwrap().decision,
            OptInDecision::Undecided,
            "{case}"
        );
        assert_eq!(
            cli.reporting.profile_status().unwrap().decision,
            OptInDecision::Undecided,
            "{case}"
        );
    }
}

#[test]
fn cli_record_and_complete_clamps_future_retry_deadlines_and_keeps_ordinary_backoff() {
    const DAY_MS: u64 = 86_400_000;
    let dims = || [("command".into(), "build".into())].into();

    // 1. Pending deletion with 30-day-future deadline -> repaired to ~24h, no worker launched.
    {
        let dir = tempfile::tempdir().unwrap();
        let client = Client::registered("http://127.0.0.1:1", dir.path(), "ardo", "1.0.0").unwrap();
        client.set_opt_in(true).unwrap();
        client.delete().unwrap();
        let far_future = super::super::now().unwrap() + 30 * DAY_MS;
        {
            let mut store = super::super::Store::open(&client, false).unwrap().unwrap();
            store.state.next_attempt = far_future;
            store.save().unwrap();
        }
        let before = super::super::now().unwrap();
        let mut cli = CliClient::new(client);
        assert_eq!(
            cli.record_invocation("cli.invocation", dims()).unwrap(),
            InvocationRecorded::Reporting(Recorded::Suppressed)
        );
        assert!(!cli.complete().unwrap());

        // Reopen state from disk and verify clamped ~24h deadline persisted with no job launched.
        let reopened =
            Client::registered("http://127.0.0.1:1", dir.path(), "ardo", "1.0.0").unwrap();
        let store = super::super::Store::open(&reopened, false)
            .unwrap()
            .unwrap();
        assert!(store.state.deleting);
        assert!(store.state.job.is_none());
        assert!(store.state.next_attempt <= before + DAY_MS + 5_000);
        assert!(store.state.next_attempt >= before + DAY_MS - 5_000);
    }

    // 2. Queued usage with 30-day-future deadline -> repaired to ~24h, no worker launched.
    {
        let dir = tempfile::tempdir().unwrap();
        let client = Client::registered("http://127.0.0.1:1", dir.path(), "ardo", "1.0.0").unwrap();
        client.set_opt_in(true).unwrap();
        let far_future = super::super::now().unwrap() + 30 * DAY_MS;
        {
            let mut store = super::super::Store::open(&client, false).unwrap().unwrap();
            store.state.next_attempt = far_future;
            store.save().unwrap();
        }
        let before = super::super::now().unwrap();
        let mut cli = CliClient::new(client);
        assert_eq!(
            cli.record_invocation("cli.invocation", dims()).unwrap(),
            InvocationRecorded::Reporting(Recorded::Counted)
        );
        assert!(!cli.complete().unwrap());

        let reopened =
            Client::registered("http://127.0.0.1:1", dir.path(), "ardo", "1.0.0").unwrap();
        let store = super::super::Store::open(&reopened, false)
            .unwrap()
            .unwrap();
        assert!(store.state.job.is_none());
        assert_eq!(store.state.open.len(), 1);
        assert!(store.state.next_attempt <= before + DAY_MS + 5_000);
        assert!(store.state.next_attempt >= before + DAY_MS - 5_000);
    }

    // 3. Ordinary backoff (+2h) -> deadline untouched, no worker launched.
    for pending_deletion in [false, true] {
        let dir = tempfile::tempdir().unwrap();
        let client = Client::registered("http://127.0.0.1:1", dir.path(), "ardo", "1.0.0").unwrap();
        client.set_opt_in(true).unwrap();
        if pending_deletion {
            client.delete().unwrap();
        }
        let two_hours = super::super::now().unwrap() + 2 * 3_600_000;
        {
            let mut store = super::super::Store::open(&client, false).unwrap().unwrap();
            store.state.next_attempt = two_hours;
            store.save().unwrap();
        }
        let mut cli = CliClient::new(client);
        cli.record_invocation("cli.invocation", dims()).unwrap();
        assert!(!cli.complete().unwrap());

        let reopened =
            Client::registered("http://127.0.0.1:1", dir.path(), "ardo", "1.0.0").unwrap();
        let store = super::super::Store::open(&reopened, false)
            .unwrap()
            .unwrap();
        assert_eq!(store.state.next_attempt, two_hours);
        assert!(store.state.job.is_none());
    }
}

fn message_contract() -> serde_json::Value {
    serde_json::from_str(include_str!(
        "../../../fixtures/telemetry-command-messages.json"
    ))
    .unwrap()
}

const CLEAN_ENVIRONMENT: [&str; 15] = [
    "CI",
    "CONTINUOUS_INTEGRATION",
    "GITHUB_ACTIONS",
    "GITLAB_CI",
    "BUILDKITE",
    "CIRCLECI",
    "JENKINS_URL",
    "TF_BUILD",
    "DO_NOT_TRACK",
    "APP_TRACKING_TELEMETRY",
    "APP_TRACKING_SERVICE_STATISTICS",
    "APP_TRACKING_CI",
    "APP_TRACKING_CI_STATE_DIR",
    "APP_TRACKING_STATE_DIR",
    "APP_TRACKING_CONSENT",
];

fn message_case_action(argv: &[&str]) -> (TelemetryAction, OutputMode) {
    let accept = argv.contains(&"--accept");
    let mode = if argv.contains(&"--json") {
        OutputMode::Json
    } else {
        OutputMode::Human
    };
    let positional: Vec<&str> = argv
        .iter()
        .copied()
        .filter(|arg| !arg.starts_with("--"))
        .collect();
    let scope = |sub: &str| match sub {
        "status" => ScopeAction::Status,
        "enable" => ScopeAction::Enable { accept },
        "disable" => ScopeAction::Disable,
        "sync" => ScopeAction::Sync,
        other => panic!("unmapped scope action {other}"),
    };
    let action = match positional.as_slice() {
        ["status"] => TelemetryAction::Status,
        ["enable"] => TelemetryAction::Enable { accept },
        ["disable"] => TelemetryAction::Disable,
        ["delete"] => TelemetryAction::Delete,
        ["sync"] => TelemetryAction::Sync,
        ["history", sub] => TelemetryAction::History(scope(sub)),
        ["publication", sub] => TelemetryAction::Publication(scope(sub)),
        ["profile", "enable"] => TelemetryAction::Profile(ProfileAction::Enable { accept }),
        other => panic!("unmapped message case argv {other:?}"),
    };
    (action, mode)
}

fn run_message_case(contract: &serde_json::Value, case: &serde_json::Value) {
    let setup = &contract["case_config"];
    let text = |key: &str| setup[key].as_str().unwrap();
    let dir = tempfile::tempdir().unwrap();
    let config = HostedCliConfig::new(
        text("tool"),
        text("version"),
        text("command"),
        text("purpose"),
    )
    .with_origin("http://127.0.0.1:1")
    .with_state_root(dir.path().join("state"))
    .with_shared_profile_root(dir.path().join("profile"))
    .with_cache_root(dir.path().join("cache"))
    .with_offline(setup["offline"].as_bool().unwrap())
    .with_interactive(setup["interactive"].as_bool().unwrap());
    let disclosure = format!("{}\n\n{}", text("purpose"), hosted_reporting_notice());
    let placeholders = [
        ("disclosure", disclosure.as_str()),
        ("history_notice", crate::client::HISTORY_NOTICE),
    ];
    let name = case["name"].as_str().unwrap();
    for step in case["steps"].as_array().unwrap() {
        let argv: Vec<&str> = step["argv"]
            .as_array()
            .unwrap()
            .iter()
            .map(|arg| arg.as_str().unwrap())
            .collect();
        let (action, mode) = message_case_action(&argv);
        let result = execute_telemetry(&config, action, mode);
        if let Some(expected) = step["output"].as_str() {
            let actual = result.unwrap_or_else(|err| panic!("{name}: {argv:?} failed: {err}"));
            assert_eq!(
                actual,
                super::messages::render(expected, &placeholders),
                "{name}: {argv:?}"
            );
        } else if let Some(expected) = step["error"].as_str() {
            let error = result.expect_err(&format!("{name}: {argv:?} should fail"));
            assert_eq!(
                error.to_string(),
                super::messages::render(expected, &placeholders),
                "{name}: {argv:?}"
            );
        } else {
            let json: serde_json::Value = serde_json::from_str(
                &result.unwrap_or_else(|err| panic!("{name}: {argv:?} failed: {err}")),
            )
            .unwrap();
            assert_eq!(json["blocked_by"], step["blocked_by"], "{name}: {argv:?}");
        }
    }
}

#[test]
fn telemetry_wording_matches_shared_message_cases() {
    const CASE_ENV: &str = "APP_TRACKING_MESSAGE_CASE";
    let contract = message_contract();
    let cases = contract["cases"].as_array().unwrap();
    if let Some(index) = std::env::var_os(CASE_ENV) {
        let index: usize = index.to_str().unwrap().parse().unwrap();
        run_message_case(&contract, &cases[index]);
        return;
    }
    for (index, case) in cases.iter().enumerate() {
        let mut cmd = std::process::Command::new(std::env::current_exe().unwrap());
        cmd.args([
            "--exact",
            "client::cli::tests::telemetry_wording_matches_shared_message_cases",
        ]);
        for key in CLEAN_ENVIRONMENT {
            cmd.env_remove(key);
        }
        if let Some(env) = case["env"].as_object() {
            for (key, value) in env {
                cmd.env(key, value.as_str().unwrap());
            }
        }
        cmd.env(CASE_ENV, index.to_string());
        let output = cmd.output().unwrap();
        assert!(
            output.status.success() && String::from_utf8_lossy(&output.stdout).contains("1 passed"),
            "case {}\nstdout:\n{}\nstderr:\n{}",
            case["name"],
            String::from_utf8_lossy(&output.stdout),
            String::from_utf8_lossy(&output.stderr)
        );
    }
}

#[test]
fn every_telemetry_message_template_and_error_renders() {
    let contract = message_contract();
    for section in ["messages", "errors", "status"] {
        for key in contract[section].as_object().unwrap().keys() {
            let text = match section {
                "messages" => super::messages::message(key),
                "errors" => super::messages::error(key),
                _ => super::messages::status(key),
            };
            assert!(!text.is_empty(), "{section}.{key}");
        }
    }
    assert_eq!(
        TelemetryCommandError::Client(Error::HttpStatus(503)).to_string(),
        "The reporting service returned HTTP 503. Try again later."
    );
    assert_eq!(
        TelemetryCommandError::Offline.to_string(),
        TelemetryCommandError::Client(Error::Offline).to_string()
    );
    let blocks = contract["blocked_by"].as_object().unwrap();
    for value in telemetry_contract()["blocked_by"].as_array().unwrap() {
        assert!(blocks.contains_key(value.as_str().unwrap()), "{value}");
    }
}

#[test]
fn settings_actions_reconsider_declined_additional_scopes() {
    if !run_in_clean_local_env(
        "APP_TRACKING_SCOPE_RECONSIDER_TEST",
        "client::cli::tests::settings_actions_reconsider_declined_additional_scopes",
    ) {
        return;
    }
    let dir = tempfile::tempdir().unwrap();
    let config = HostedCliConfig::new("dalo", "1.4.2", "dalo telemetry", "Help.")
        .with_origin("http://127.0.0.1:1")
        .with_state_root(dir.path().join("state"))
        .with_shared_profile_root(dir.path().join("profile"))
        .with_offline(true);
    let client = config.reporting_client().unwrap();
    client.set_opt_in(true).unwrap();
    let never = |_: &str| -> Result<Option<bool>, Error> { panic!("must not ask") };
    let yes = |_: &str| -> Result<Option<bool>, Error> { Ok(Some(true)) };

    client.set_history_opt_in(false).unwrap();
    assert_eq!(
        client
            .request_history_with("Help.", false, true, never)
            .unwrap(),
        PermissionOutcome::Declined
    );
    assert_eq!(
        client
            .request_history_with("Help.", true, false, never)
            .unwrap(),
        PermissionOutcome::Unavailable
    );
    assert_eq!(
        client
            .request_history_with("Help.", true, true, yes)
            .unwrap(),
        PermissionOutcome::Granted
    );
    assert_eq!(
        client.history_status().unwrap().decision,
        OptInDecision::Granted
    );

    client.set_public_usage_opt_in(false).unwrap();
    assert_eq!(
        client
            .request_public_usage_with("Help.", false, true, never)
            .unwrap(),
        PermissionOutcome::Declined
    );
    assert_eq!(
        client
            .request_public_usage_with("Help.", true, true, yes)
            .unwrap(),
        PermissionOutcome::Granted
    );

    client.set_profile_linking_v2(false).unwrap();
    assert_eq!(
        client
            .request_profile_linking_v2_with("Help.", false, true, never)
            .unwrap(),
        PermissionOutcome::Declined
    );
    assert_eq!(
        client
            .request_profile_linking_v2_with("Help.", true, true, yes)
            .unwrap(),
        PermissionOutcome::Granted
    );
    assert_eq!(
        client.profile_status_v2().unwrap().decision,
        OptInDecision::Granted
    );

    // A shared reset blocks the dialog even when this tool's own choice is a
    // refusal, whose status doesn't show the reset.
    client.set_profile_linking_v2(false).unwrap();
    client.request_profile_reset_v2().unwrap();
    assert!(client.profile_reset_pending_v2().unwrap());
    assert!(!client.profile_status_v2().unwrap().reset_pending);
    assert_eq!(
        client
            .request_profile_linking_v2_with("Help.", true, true, never)
            .unwrap(),
        PermissionOutcome::Unavailable
    );
}

#[test]
fn profile_commands_report_a_shared_reset_queued_by_another_personal_state() {
    if !run_in_clean_local_env(
        "APP_TRACKING_SHARED_RESET_TEST",
        "client::cli::tests::profile_commands_report_a_shared_reset_queued_by_another_personal_state",
    ) {
        return;
    }
    let dir = tempfile::tempdir().unwrap();
    let config = |state: &str| {
        HostedCliConfig::new("dalo", "1.4.2", "dalo telemetry", "Help.")
            .with_origin("http://127.0.0.1:1")
            .with_state_root(dir.path().join(state))
            .with_shared_profile_root(dir.path().join("shared"))
            .with_offline(true)
            .with_interactive(false)
    };
    let enable = TelemetryAction::Enable { accept: true };
    let profile_enable = TelemetryAction::Profile(ProfileAction::Enable { accept: true });
    let first = config("first");
    execute_telemetry(&first, enable, OutputMode::Json).unwrap();
    execute_telemetry(&first, profile_enable, OutputMode::Json).unwrap();
    execute_telemetry(
        &first,
        TelemetryAction::Profile(ProfileAction::Reset { all_tools: true }),
        OutputMode::Json,
    )
    .unwrap();
    let fresh = config("fresh");
    execute_telemetry(&fresh, enable, OutputMode::Json).unwrap();
    for action in [
        TelemetryAction::Profile(ProfileAction::Status),
        TelemetryAction::Status,
    ] {
        let json: serde_json::Value =
            serde_json::from_str(&execute_telemetry(&fresh, action, OutputMode::Json).unwrap())
                .unwrap();
        assert_eq!(json["profile_reset_pending"], true, "{action:?}");
    }
    let error = execute_telemetry(&fresh, profile_enable, OutputMode::Json).unwrap_err();
    assert_eq!(
        error.to_string(),
        super::messages::render(
            super::messages::message("profile_reset_pending"),
            &[("command", "dalo telemetry")]
        )
    );
}

#[test]
fn enable_explains_an_expired_identity_behind_a_saved_choice() {
    if !run_in_clean_local_env(
        "APP_TRACKING_EXPIRED_ENABLE_TEST",
        "client::cli::tests::enable_explains_an_expired_identity_behind_a_saved_choice",
    ) {
        return;
    }
    let expected =
        super::messages::enable_blocked(UsageBlock::Expired, "dalo telemetry", "enable").unwrap();
    for decline in [false, true] {
        let dir = tempfile::tempdir().unwrap();
        let config = HostedCliConfig::new("dalo", "1.4.2", "dalo telemetry", "Help.")
            .with_origin("http://127.0.0.1:1")
            .with_state_root(dir.path().join("state"))
            .with_shared_profile_root(dir.path().join("profile"))
            .with_offline(true)
            .with_interactive(false);
        let enable = TelemetryAction::Enable { accept: true };
        execute_telemetry(&config, enable, OutputMode::Json).unwrap();
        let client = config.reporting_client().unwrap();
        {
            let mut store = Store::open(&client, false).unwrap().unwrap();
            let identity = store.state.identity.as_mut().unwrap();
            identity.consented_at = crate::client::now().unwrap() - 91 * 86_400_000;
            identity.last_accepted_at = identity.consented_at;
            store.save().unwrap();
        }
        if decline {
            client.set_opt_in(false).unwrap();
        } else {
            execute_telemetry(&config, TelemetryAction::Disable, OutputMode::Json).unwrap();
        }
        let status: serde_json::Value = serde_json::from_str(
            &execute_telemetry(&config, TelemetryAction::Status, OutputMode::Json).unwrap(),
        )
        .unwrap();
        assert_ne!(status["blocked_by"], "expired");
        let error = execute_telemetry(&config, enable, OutputMode::Json).unwrap_err();
        assert_eq!(error.to_string(), expected);
    }
}

#[test]
fn enable_ci_explains_vetoes() {
    const ROOT_ENV: &str = "APP_TRACKING_TEST_ENABLE_CI_ROOT";
    let config = |root: &std::path::Path| {
        HostedCliConfig::new("dalo", "1.4.2", "dalo telemetry", "Help.")
            .with_origin("http://127.0.0.1:1")
            .with_state_root(root.join("state"))
            .with_ci_state_dir_env_var("DALO_TELEMETRY_CI_STATE")
            .with_offline(true)
            .with_interactive(false)
    };
    if let Some(root) = std::env::var_os(ROOT_ENV) {
        let error = execute_telemetry(
            &config(std::path::Path::new(&root)),
            TelemetryAction::EnableCi,
            OutputMode::Human,
        )
        .unwrap_err();
        let expected =
            super::messages::enable_blocked(UsageBlock::DoNotTrack, "dalo telemetry", "enable-ci")
                .unwrap();
        assert_eq!(error.to_string(), expected);
        assert!(expected.contains("`dalo telemetry enable-ci`"));
        return;
    }
    let dir = tempfile::tempdir().unwrap();
    let ci_root = dir.path().join("ci");
    std::fs::create_dir(&ci_root).unwrap();
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        std::fs::set_permissions(&ci_root, std::fs::Permissions::from_mode(0o700)).unwrap();
    }
    let mut cmd = std::process::Command::new(std::env::current_exe().unwrap());
    cmd.args(["--exact", "client::cli::tests::enable_ci_explains_vetoes"]);
    for key in CLEAN_ENVIRONMENT {
        cmd.env_remove(key);
    }
    cmd.env(ROOT_ENV, dir.path())
        .env("CI", "1")
        .env("DO_NOT_TRACK", "1")
        .env("APP_TRACKING_CI", CONSENT_REVISION)
        .env("DALO_TELEMETRY_CI_STATE", &ci_root);
    let output = cmd.output().unwrap();
    assert!(
        output.status.success() && String::from_utf8_lossy(&output.stdout).contains("1 passed"),
        "stdout:\n{}\nstderr:\n{}",
        String::from_utf8_lossy(&output.stdout),
        String::from_utf8_lossy(&output.stderr)
    );
}

#[test]
fn ci_explanations_win_over_a_missing_state_root() {
    const GUARD_ENV: &str = "APP_TRACKING_TEST_CI_NO_ROOT";
    if std::env::var_os(GUARD_ENV).is_some() {
        let config = HostedCliConfig::new("dalo", "1.4.2", "dalo telemetry", "Help.")
            .with_origin("http://127.0.0.1:1")
            .with_offline(true)
            .with_interactive(false);
        assert_eq!(config.resolved_state_root(), None);
        let enable = execute_telemetry(
            &config,
            TelemetryAction::Enable { accept: true },
            OutputMode::Human,
        )
        .unwrap_err()
        .to_string();
        assert!(enable.contains("`dalo telemetry enable-ci`"), "{enable}");
        let profile = execute_telemetry(
            &config,
            TelemetryAction::Profile(ProfileAction::Enable { accept: true }),
            OutputMode::Human,
        )
        .unwrap_err();
        assert_eq!(profile.to_string(), super::messages::message("profile_ci"));
        let status =
            execute_telemetry(&config, TelemetryAction::Status, OutputMode::Human).unwrap_err();
        assert_eq!(status.to_string(), super::messages::error("state_root"));
        let sync =
            execute_telemetry(&config, TelemetryAction::Sync, OutputMode::Human).unwrap_err();
        assert_eq!(sync.to_string(), super::messages::error("offline"));
        return;
    }
    let mut cmd = std::process::Command::new(std::env::current_exe().unwrap());
    cmd.args([
        "--exact",
        "client::cli::tests::ci_explanations_win_over_a_missing_state_root",
    ]);
    for key in CLEAN_ENVIRONMENT.iter().chain(&[
        "HOME",
        "XDG_STATE_HOME",
        "LOCALAPPDATA",
        "APPDATA",
        "USERPROFILE",
    ]) {
        cmd.env_remove(key);
    }
    cmd.env(GUARD_ENV, "1").env("CI", "1");
    let output = cmd.output().unwrap();
    assert!(
        output.status.success() && String::from_utf8_lossy(&output.stdout).contains("1 passed"),
        "stdout:\n{}\nstderr:\n{}",
        String::from_utf8_lossy(&output.stdout),
        String::from_utf8_lossy(&output.stderr)
    );
}

#[test]
fn json_output_never_opens_a_consent_dialog() {
    let config =
        HostedCliConfig::new("dalo", "1.4.2", "dalo telemetry", "Help.").with_interactive(true);
    assert!(!super::telemetry_command::can_prompt(
        &config,
        OutputMode::Json
    ));
}

#[cfg(feature = "clap")]
#[test]
fn clap_help_descriptions_match_shared_command_list() {
    use clap::{CommandFactory, Parser};

    #[derive(Parser)]
    struct TestCli {
        #[command(flatten)]
        telemetry: TelemetryCommand,
    }

    let command = TestCli::command();
    let contract = message_contract();
    let commands = contract["commands"].as_array().unwrap();
    assert_eq!(command.get_subcommands().count(), commands.len());
    for entry in commands {
        let name = entry["name"].as_str().unwrap();
        let subcommand = command
            .find_subcommand(name)
            .unwrap_or_else(|| panic!("missing subcommand {name}"));
        assert_eq!(
            subcommand.get_about().map(ToString::to_string).as_deref(),
            entry["about"].as_str(),
            "{name}"
        );
    }
}
