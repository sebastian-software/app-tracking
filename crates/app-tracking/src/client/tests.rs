use super::*;
use std::io::{Read, Write};
use std::net::TcpListener;

#[test]
fn shared_cli_settings_fixtures() {
    let contract: serde_json::Value =
        serde_json::from_str(include_str!("../../fixtures/cli-settings.json")).unwrap();
    for case in contract["scenarios"].as_array().unwrap() {
        let directory = tempfile::tempdir().unwrap();
        let p = &case["policy"];
        let c = Client::registered("http://127.0.0.1:1", directory.path(), "ardo", "1.0.0")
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
        for action in case["actions"].as_array().unwrap() {
            match action.as_str().unwrap() {
                "enable" => {
                    c.set_opt_in(true).unwrap();
                    c.set_disabled(false).unwrap();
                }
                "record" => {
                    c.record("cli.invocation", || {
                        [("command".into(), "build".into())].into()
                    })
                    .unwrap();
                }
                "withdraw" => c.set_opt_in(false).unwrap(),
                "disable" => c.set_disabled(true).unwrap(),
                "delete" => c.delete().unwrap(),
                _ => panic!("unknown fixture action"),
            }
        }
        let status = serde_json::to_value(c.status().unwrap()).unwrap();
        assert_eq!(status["decision"], case["decision"], "{case}");
        assert_eq!(status["collect_opt_in"], case["collect"], "{case}");
        assert_eq!(status["deletion_pending"], case["pending"], "{case}");
        assert_eq!(status["disabled"], case["disabled"], "{case}");
        let preview: serde_json::Value = serde_json::from_str(&c.preview().unwrap()).unwrap();
        assert_eq!(
            preview["open"].as_array().unwrap().len() as u64,
            case["rows"].as_u64().unwrap(),
            "{case}"
        );
        assert!(!c.preview().unwrap().contains("token"));
    }
}

pub(super) fn client(root: &std::path::Path) -> Client {
    Client::new(
        "https://tracking.example",
        root,
        "fixture",
        "2.0.0",
        [
            Metric::counter("basic", Collection::OptOut).unwrap(),
            Metric::counter("rich", Collection::OptIn)
                .unwrap()
                .dimension("format", &["po", "fcl"])
                .unwrap()
                .system_context(SystemContext::Full),
        ],
    )
    .unwrap()
}
pub(super) fn values() -> Dimensions {
    [("format".into(), "po".into())].into()
}

#[test]
fn baseline_definitions_cannot_enable_device_collectors() {
    let directory = tempfile::tempdir().unwrap();
    for context in [SystemContext::Platform, SystemContext::Full] {
        assert!(matches!(
            Client::new(
                "https://tracking.example",
                directory.path(),
                "fixture",
                "2.0.0",
                [Metric::counter("basic", Collection::OptOut)
                    .unwrap()
                    .system_context(context)]
            ),
            Err(Error::Configuration)
        ));
    }
    assert!(!directory.path().join("state.json").exists());
}

#[test]
fn project_discovery_is_lazy_and_uses_the_shared_repository_hash() {
    use crate::project::{Origin, RepositoryContext};
    use std::sync::{
        Arc,
        atomic::{AtomicUsize, Ordering},
    };
    let directory = tempfile::tempdir().unwrap();
    let calls = Arc::new(AtomicUsize::new(0));
    let capture = Arc::clone(&calls);
    let c = Client::new(
        "https://tracking.example",
        directory.path(),
        "fixture",
        "2.0.0",
        [Metric::counter("rich", Collection::OptIn)
            .unwrap()
            .project_context()
            .unwrap()],
    )
    .unwrap()
    .with_project_context(move || {
        capture.fetch_add(1, Ordering::Relaxed);
        RepositoryContext {
            origin: Origin::Present("git@github.com:example/project.git".into()),
            package_json: None,
        }
    });
    c.record("rich", Dimensions::new).unwrap();
    assert_eq!(calls.load(Ordering::Relaxed), 0);
    c.set_opt_in(true).unwrap();
    c.record("rich", Dimensions::new).unwrap();
    c.record("rich", Dimensions::new).unwrap();
    assert_eq!(calls.load(Ordering::Relaxed), 1);
    let expected = crate::project::identify(true, || RepositoryContext {
        origin: Origin::Present("https://github.com/example/project".into()),
        package_json: None,
    })
    .unwrap();
    let preview: serde_json::Value = serde_json::from_str(&c.preview().unwrap()).unwrap();
    assert_eq!(preview["open"][0]["project_id"], expected.hash());
    assert_eq!(preview["open"][0]["count"], 2);
    assert!(!c.preview().unwrap().contains("github.com"));
}

#[test]
fn decision_survives_reconstruction_and_gates_before_collection() {
    let directory = tempfile::tempdir().unwrap();
    let c = client(directory.path());
    assert_eq!(
        c.record("rich", || panic!("must not collect")).unwrap(),
        Recorded::Suppressed
    );
    assert!(!c.directory.exists());
    assert!(c.system.get().is_none());
    assert_eq!(
        c.record("basic", Dimensions::new).unwrap(),
        Recorded::Counted
    );
    c.set_opt_in(true).unwrap();
    let c = client(directory.path());
    assert!(c.status().unwrap().opt_in);
    assert_eq!(c.record("rich", values).unwrap(), Recorded::Counted);
    assert!(c.system.get().is_some());
    c.set_opt_in(false).unwrap();
    let c = client(directory.path());
    assert!(!c.status().unwrap().opt_in);
    assert_eq!(
        c.record("rich", || panic!("must not collect")).unwrap(),
        Recorded::Suppressed
    );
    assert_eq!(c.status().unwrap().open_dimensions, 1);
    c.set_disabled(true).unwrap();
    assert_eq!(
        c.record("basic", || panic!("must not collect")).unwrap(),
        Recorded::Suppressed
    );
    assert_eq!(c.status().unwrap().open_dimensions, 0);
}

#[test]
fn process_vetoes_prevent_probes_and_offline_defers_only_delivery() {
    for policy in [
        Policy {
            do_not_track: true,
            ..Policy::default()
        },
        Policy {
            host_disabled: true,
            ..Policy::default()
        },
        Policy {
            telemetry: Some("invalid".into()),
            ..Policy::default()
        },
        Policy {
            ci: true,
            ..Policy::default()
        },
    ] {
        let directory = tempfile::tempdir().unwrap();
        let c = client(directory.path()).with_policy(policy);
        c.set_opt_in(true).unwrap();
        assert_eq!(
            c.record("basic", || panic!("vetoed collection")).unwrap(),
            Recorded::Suppressed
        );
        assert_eq!(
            c.record("rich", || panic!("vetoed collection")).unwrap(),
            Recorded::Suppressed
        );
        assert!(!c.status().unwrap().collect_opt_in);
        assert!(c.system.get().is_none());
    }
    let directory = tempfile::tempdir().unwrap();
    let c = client(directory.path()).with_policy(Policy {
        offline: true,
        ..Policy::default()
    });
    c.set_opt_in(true).unwrap();
    assert_eq!(c.record("rich", values).unwrap(), Recorded::Counted);
    assert!(!c.schedule(|_| panic!("offline worker launch")).unwrap());
    assert_eq!(c.status().unwrap().open_dimensions, 1);
}

#[cfg(unix)]
#[test]
fn permissive_or_symlinked_state_cannot_be_loaded_or_overwritten() {
    use std::os::unix::fs::{PermissionsExt, symlink};
    let directory = tempfile::tempdir().unwrap();
    let c = client(directory.path());
    c.record("basic", Dimensions::new).unwrap();
    let state = c.directory.join("state.json");
    std::fs::set_permissions(&state, std::fs::Permissions::from_mode(0o644)).unwrap();
    assert!(matches!(c.status(), Err(Error::State)));
    std::fs::remove_file(&state).unwrap();
    let foreign = directory.path().join("foreign");
    std::fs::write(&foreign, b"synthetic foreign content").unwrap();
    symlink(&foreign, &state).unwrap();
    assert!(matches!(c.set_opt_in(true), Err(Error::State)));
    assert_eq!(
        std::fs::read(foreign).unwrap(),
        b"synthetic foreign content"
    );
}

#[test]
fn bounded_dimensions_and_context_do_not_cross_routes() {
    let directory = tempfile::tempdir().unwrap();
    let c = client(directory.path());
    c.set_opt_in(true).unwrap();
    assert!(
        c.record("rich", || [("format".into(), "private-path".into())].into())
            .is_err()
    );
    c.record("rich", values).unwrap();
    c.record("basic", Dimensions::new).unwrap();
    let mut nonce = String::new();
    c.schedule(|value| {
        nonce = value.into();
        Ok(())
    })
    .unwrap();
    c.deliver(&nonce, |body, token| {
        let value: serde_json::Value = serde_json::from_str(body).unwrap();
        if value["collection"] == "opt_out" {
            assert!(token.is_none());
            assert!(value.get("installation_id").is_none());
            assert!(value["rows"][0].get("system").is_none());
        } else { assert!(token.is_some()); }
        Some(serde_json::json!({"batch_id":value["batch_id"], "payload_sha256":hash(body.as_bytes())}).to_string())
    }).unwrap();
}

#[test]
fn withdrawal_invalidates_a_prepared_worker_and_no_late_send_occurs() {
    let directory = tempfile::tempdir().unwrap();
    let c = client(directory.path());
    c.set_opt_in(true).unwrap();
    c.record("rich", values).unwrap();
    let mut nonce = String::new();
    c.schedule(|value| {
        nonce = value.into();
        Ok(())
    })
    .unwrap();
    c.set_opt_in(false).unwrap();
    assert!(
        !c.deliver(&nonce, |_, _| panic!("withdrawal must cancel"))
            .unwrap()
    );
    assert_eq!(c.status().unwrap().queued_batches, 0);
}

#[test]
fn immutable_batch_survives_a_lost_ack_and_is_not_counted_again() {
    let directory = tempfile::tempdir().unwrap();
    let c = client(directory.path());
    c.record("basic", Dimensions::new).unwrap();
    let mut nonce = String::new();
    c.schedule(|value| {
        nonce = value.into();
        Ok(())
    })
    .unwrap();
    let mut first = String::new();
    assert!(
        !c.deliver(&nonce, |body, _| {
            first = body.into();
            None
        })
        .unwrap()
    );
    {
        let mut store = Store::open(&c, false).unwrap().unwrap();
        store.state.next_attempt = 0;
        store.save().unwrap();
    }
    c.schedule(|value| {
        nonce = value.into();
        Ok(())
    })
    .unwrap();
    assert!(c.deliver(&nonce, |body, _| {
        assert_eq!(body, first);
        let value: serde_json::Value = serde_json::from_str(body).unwrap();
        Some(serde_json::json!({"batch_id":value["batch_id"], "payload_sha256":hash(body.as_bytes())}).to_string())
    }).unwrap());
    assert_eq!(c.status().unwrap().queued_batches, 0);
}

fn resource_server(
    status: u16,
    body: &[u8],
    extra: &str,
) -> (String, std::thread::JoinHandle<String>) {
    let listener = TcpListener::bind("127.0.0.1:0").unwrap();
    let origin = format!("http://{}", listener.local_addr().unwrap());
    let body = body.to_vec();
    let extra = extra.to_owned();
    let handle = std::thread::spawn(move || {
        let (mut socket, _) = listener.accept().unwrap();
        socket
            .set_read_timeout(Some(std::time::Duration::from_secs(2)))
            .unwrap();
        let mut request = Vec::new();
        let mut byte = [0];
        while !request.ends_with(b"\r\n\r\n") {
            socket.read_exact(&mut byte).unwrap();
            request.push(byte[0]);
        }
        let headers = std::str::from_utf8(&request).unwrap();
        let length = headers
            .lines()
            .find_map(|line| {
                let (name, value) = line.split_once(':')?;
                if name.eq_ignore_ascii_case("Content-Length") {
                    value.trim().parse::<usize>().ok()
                } else {
                    None
                }
            })
            .unwrap_or_default();
        let headers_end = request.len();
        request.resize(headers_end + length, 0);
        socket.read_exact(&mut request[headers_end..]).unwrap();
        write!(
            socket,
            "HTTP/1.1 {status} Fixture\r\nContent-Length: {}\r\n{extra}Connection: close\r\n\r\n",
            body.len()
        )
        .unwrap();
        socket.write_all(&body).unwrap();
        String::from_utf8(request).unwrap()
    });
    (origin, handle)
}

#[test]
fn download_is_verified_with_declined_reporting_and_sends_no_identifiers() {
    let directory = tempfile::tempdir().unwrap();
    let c = client(directory.path());
    c.set_opt_in(false).unwrap();
    let bytes = b"synthetic grammar";
    let (origin, server) = resource_server(200, bytes, "");
    let resource = Resource::new(
        "grammar.rust",
        &format!("{origin}/grammar"),
        bytes.len() as u64,
        &hash(bytes),
    )
    .unwrap()
    .reporting("rich", values());
    let mut result = c.download(&resource, &DownloadOptions::default()).unwrap();
    let mut stored = Vec::new();
    result.reader().unwrap().read_to_end(&mut stored).unwrap();
    assert_eq!(stored, bytes);
    assert_eq!(c.status().unwrap().open_dimensions, 0);
    let request = server.join().unwrap().to_lowercase();
    assert!(!request.contains("authorization"));
    assert!(!request.contains("installation"));
    assert!(!request.contains("project"));
}

#[test]
fn deletion_keeps_authority_until_a_contract_valid_completion() {
    for (status, body, extra, completed) in [
        (
            404,
            br#"{"error":{"code":"not_found"}}"#.as_slice(),
            "Cache-Control: no-store\r\n",
            false,
        ),
        (
            404,
            br#"{"error":{"code":"installation_not_found"}}"#.as_slice(),
            "Cache-Control: no-store\r\n",
            true,
        ),
        (204, b"".as_slice(), "", false),
        (204, b"".as_slice(), "Cache-Control: no-store\r\n", true),
    ] {
        let root = tempfile::tempdir().unwrap();
        let (origin, server) = resource_server(status, body, extra);
        let c = Client::new(&origin, root.path(), "fixture", "1.0.0", []).unwrap();
        c.set_opt_in(true).unwrap();
        c.delete().unwrap();
        let mut nonce = String::new();
        c.schedule(|value| {
            nonce = value.into();
            Ok(())
        })
        .unwrap();
        assert_eq!(c.run_background_worker(&nonce).unwrap(), completed);
        assert_eq!(c.status().unwrap().deletion_pending, !completed);
        server.join().unwrap();
    }
}

#[test]
fn integrity_redirect_offline_and_cancellation_fail_before_success_count() {
    let directory = tempfile::tempdir().unwrap();
    let c = client(directory.path());
    for (status, extra, expected) in [
        (200, "", "integrity"),
        (
            302,
            "Location: https://not-contacted.invalid/\r\n",
            "status",
        ),
    ] {
        let (origin, server) = resource_server(status, b"bad", extra);
        let resource = Resource::new("grammar.rust", &origin, 3, &hash(b"yes"))
            .unwrap()
            .reporting("basic", Dimensions::new());
        let result = c.download(&resource, &DownloadOptions::default());
        match expected {
            "integrity" => assert!(matches!(result, Err(Error::Integrity))),
            _ => assert!(matches!(result, Err(Error::HttpStatus(302)))),
        }
        server.join().unwrap();
    }
    let resource = Resource::new(
        "grammar.rust",
        "https://not-contacted.invalid/file",
        3,
        &hash(b"yes"),
    )
    .unwrap();
    let offline = client(directory.path()).with_policy(Policy {
        offline: true,
        ..Policy::default()
    });
    assert!(matches!(
        offline.download(&resource, &DownloadOptions::default()),
        Err(Error::Offline)
    ));
    let options = DownloadOptions::default();
    options.cancellation.cancel();
    assert!(matches!(
        c.download(&resource, &options),
        Err(Error::Cancelled)
    ));
    assert!(!c.directory.exists());
}

#[test]
fn shipped_ardo_catalog_gates_and_validates_shared_invocation_scenarios() {
    let scenarios: serde_json::Value =
        serde_json::from_str(include_str!("../../fixtures/ardo-invocations.json")).unwrap();
    let directory = tempfile::tempdir().unwrap();
    let c = Client::registered(
        "https://tracking.example",
        directory.path(),
        scenarios["tool"].as_str().unwrap(),
        scenarios["version"].as_str().unwrap(),
    )
    .unwrap();
    let metric = scenarios["metric"].as_str().unwrap();
    assert_eq!(
        c.record(metric, || panic!("must not collect before consent"))
            .unwrap(),
        Recorded::Suppressed
    );
    assert!(!c.directory.exists());
    c.set_opt_in(true).unwrap();
    for command in scenarios["commands"].as_array().unwrap() {
        assert_eq!(
            c.record(metric, || [(
                "command".into(),
                command.as_str().unwrap().into()
            )]
            .into())
                .unwrap(),
            Recorded::Counted
        );
    }
    for command in scenarios["invalid_commands"].as_array().unwrap() {
        assert!(matches!(
            c.record(metric, || [(
                "command".into(),
                command.as_str().unwrap().into()
            )]
            .into()),
            Err(Error::Configuration)
        ));
    }
    assert!(matches!(
        c.record(metric, || [
            ("command".into(), "build".into()),
            ("site".into(), "private".into())
        ]
        .into()),
        Err(Error::Configuration)
    ));
    let preview: serde_json::Value = serde_json::from_str(&c.preview().unwrap()).unwrap();
    let mut commands: Vec<_> = preview["open"]
        .as_array()
        .unwrap()
        .iter()
        .map(|row| {
            assert_eq!(row["count"], 1);
            assert_eq!(row["collection"], "opt_in");
            row["dimensions"]["command"].as_str().unwrap()
        })
        .collect();
    commands.sort();
    let mut expected: Vec<_> = scenarios["commands"]
        .as_array()
        .unwrap()
        .iter()
        .map(|v| v.as_str().unwrap())
        .collect();
    expected.sort();
    assert_eq!(commands, expected);
    c.set_opt_in(false).unwrap();
    assert_eq!(
        c.record(metric, || [("command".into(), "build".into())].into())
            .unwrap(),
        Recorded::Suppressed
    );
}

#[test]
fn shared_download_resource_ids_are_validated_before_transfer() {
    let cases: serde_json::Value =
        serde_json::from_str(include_str!("../../fixtures/download-resource-ids.json")).unwrap();
    for case in cases.as_array().unwrap() {
        let id = case["id"].as_str().unwrap();
        let result = Resource::new(id, "http://127.0.0.1:1/resource", 0, &hash(b""));
        assert_eq!(result.is_ok(), case["valid"].as_bool().unwrap(), "{id:?}");
        if !case["valid"].as_bool().unwrap() {
            assert!(matches!(result, Err(Error::Configuration)));
        }
    }
}

#[test]
fn signed_downloads_share_the_url_contract_and_isolate_build_credentials() {
    let cases: serde_json::Value =
        serde_json::from_str(include_str!("../../fixtures/signed-download-urls.json")).unwrap();
    let root = tempfile::tempdir().unwrap();
    let c = client(root.path());
    c.set_opt_in(false).unwrap();
    let data = b"verified theme";
    let checksum = hash(data);
    let token = "7".repeat(64);
    for case in cases.as_array().unwrap() {
        let valid = case["valid"].as_bool().unwrap();
        let (cdn, server) = if valid {
            let (origin, thread) = resource_server(200, data, "");
            (origin, Some(thread))
        } else {
            ("http://127.0.0.1:1".into(), None)
        };
        let url = case["url"]
            .as_str()
            .unwrap()
            .replace("{cdn}", &cdn)
            .replace("{signature}", &"A".repeat(43));
        let grant = serde_json::json!({"url":url,"bytes":data.len(),"sha256":checksum}).to_string();
        let (issuer, issued) = resource_server(200, grant.as_bytes(), "");
        let path = "/themes/nord/abcdef01";
        let resource = SignedResource::new(
            "theme.nord",
            &format!("{issuer}/v1/downloads"),
            &cdn,
            path,
            None,
            &checksum,
        )
        .unwrap()
        .reporting("rich", values());
        let options = DownloadOptions::default();
        let result = if case["url"].as_str().unwrap().contains("?expires=") {
            download_signed(&resource, &token, &options)
        } else {
            c.download_signed(&resource, &token, &options)
        };
        if let Some(server) = server {
            let artifact = result.unwrap();
            assert_eq!(std::fs::read(artifact.path()).unwrap(), data);
            let request = server.join().unwrap().to_lowercase();
            assert!(!request.contains("authorization"));
            assert!(!request.contains(&token));
        } else {
            assert!(matches!(result, Err(Error::Integrity)), "{case}");
            assert!(!result.unwrap_err().to_string().contains(&token));
        }
        let request = issued.join().unwrap();
        let (headers, body) = request.split_once("\r\n\r\n").unwrap();
        assert!(headers.starts_with("POST /v1/downloads HTTP/1.1"));
        assert!(
            headers
                .to_lowercase()
                .contains(&format!("authorization: bearer {token}"))
        );
        assert_eq!(
            serde_json::from_str::<serde_json::Value>(body).unwrap(),
            serde_json::json!({"path":path,"sha256":checksum})
        );
        assert_eq!(c.status().unwrap().open_dimensions, 0);
    }
}

#[test]
fn signed_download_authorization_rejects_redirect_and_offline_without_transfer() {
    let root = tempfile::tempdir().unwrap();
    let c = client(root.path());
    let (issuer, server) = resource_server(302, b"", "Location: http://127.0.0.1:1/next\r\n");
    let resource = SignedResource::new(
        "theme.nord",
        &format!("{issuer}/v1/downloads"),
        "http://127.0.0.1:1",
        "/themes/nord/abcdef01",
        Some(1),
        &hash(b"x"),
    )
    .unwrap();
    let token = "7".repeat(64);
    let options = DownloadOptions::default();
    assert!(matches!(
        c.download_signed(&resource, &token, &options),
        Err(Error::HttpStatus(302))
    ));
    server.join().unwrap();
    let offline = client(root.path()).with_policy(Policy {
        offline: true,
        ..Policy::default()
    });
    assert!(matches!(
        offline.download_signed(&resource, &token, &options),
        Err(Error::Offline)
    ));
    options.cancellation.cancel();
    assert!(matches!(
        c.download_signed(&resource, &token, &options),
        Err(Error::Cancelled)
    ));
    assert!(matches!(
        c.download_signed(&resource, "token", &options),
        Err(Error::Configuration)
    ));
}

#[test]
fn session_observations_only_deduplicate_successful_persistence() {
    let dir = tempfile::tempdir().unwrap();
    let root = dir.path().join("private");
    let make = || {
        Client::registered("http://127.0.0.1:1", &root, "ferriki", "1.0.0")
            .unwrap()
            .with_interaction(Interaction::Never)
    };
    let session = make();
    let settings = make();
    let usage = |source: &str| {
        Dimensions::from([
            ("language".into(), "rust".into()),
            ("source".into(), source.into()),
        ])
    };
    assert_eq!(
        session
            .record_once("language.use", usage("explicit"))
            .unwrap(),
        OnceRecorded::Suppressed
    );
    assert!(!root.exists());
    settings.set_opt_in(true).unwrap();
    assert_eq!(
        session
            .record_once("language.use", usage("explicit"))
            .unwrap(),
        OnceRecorded::Counted
    );
    assert_eq!(
        session.request_opt_in_in_settings("fixture").unwrap(),
        PermissionOutcome::Granted
    );
    assert_eq!(
        session
            .record_once("language.use", usage("explicit"))
            .unwrap(),
        OnceRecorded::AlreadyCounted
    );
    assert_eq!(
        session
            .record_once("language.use", usage("dependency"))
            .unwrap(),
        OnceRecorded::Counted
    );
    assert!(matches!(
        session.record_once("language.use", usage("invalid")),
        Err(Error::Configuration)
    ));
    assert_eq!(
        session.category_or_other("language.use", "language", "rust"),
        Some("rust")
    );
    assert_eq!(
        session.category_or_other("language.use", "language", "fixture"),
        Some("other")
    );
    assert_eq!(
        session.category_or_other("language.use", "source", "fixture"),
        None
    );
    assert_eq!(
        session.category_or_other("invalid", "language", "rust"),
        None
    );
    assert_eq!(
        make()
            .record_once("language.use", usage("explicit"))
            .unwrap(),
        OnceRecorded::Counted
    );
    let preview: serde_json::Value = serde_json::from_str(&session.preview().unwrap()).unwrap();
    assert_eq!(preview["open"].as_array().unwrap().len(), 2);
    assert!(
        preview["open"]
            .as_array()
            .unwrap()
            .iter()
            .any(|row| row["dimensions"]["source"] == "explicit" && row["count"] == 2)
    );
}

fn writes() -> usize {
    super::state::STATE_WRITES.with(std::cell::Cell::get)
}
fn appends() -> usize {
    super::state::COUNT_APPENDS.with(std::cell::Cell::get)
}
fn open_count(c: &Client) -> u64 {
    let preview: serde_json::Value = serde_json::from_str(&c.preview().unwrap()).unwrap();
    preview["open"]
        .as_array()
        .unwrap()
        .iter()
        .map(|row| row["count"].as_u64().unwrap())
        .sum()
}

#[test]
fn inspection_and_vetoes_write_state_only_when_it_changes() {
    let directory = tempfile::tempdir().unwrap();
    let c = client(directory.path());
    c.set_opt_in(true).unwrap();
    assert_eq!(c.record("rich", values).unwrap(), Recorded::Counted);
    let (saved, logged) = (writes(), appends());

    // Status and preview only read while nothing expires or is vetoed.
    c.status().unwrap();
    c.preview().unwrap();
    assert_eq!(c.status().unwrap().open_dimensions, 1);
    assert_eq!((writes(), appends()), (saved, logged));

    // A veto discards the queue once, then leaves the files alone.
    let vetoed = client(directory.path()).with_policy(Policy {
        do_not_track: true,
        ..Default::default()
    });
    assert_eq!(vetoed.status().unwrap().open_dimensions, 0);
    assert!(!c.directory.join(super::state::COUNT_LOG).exists());
    vetoed.status().unwrap();
    vetoed.preview().unwrap();
    assert_eq!((writes(), appends()), (saved, logged));

    // The discard is what a later unvetoed process reads.
    assert_eq!(c.status().unwrap().open_dimensions, 0);
    assert_eq!((writes(), appends()), (saved, logged));
}

#[test]
fn counts_append_to_a_log_and_fold_into_the_next_durable_save() {
    let directory = tempfile::tempdir().unwrap();
    let c = client(directory.path());
    c.set_opt_in(true).unwrap();
    let (saved, logged) = (writes(), appends());
    let log = c.directory.join(super::state::COUNT_LOG);

    // A plain count appends one unsynced line and leaves state.json alone.
    for _ in 0..3 {
        assert_eq!(c.record("rich", values).unwrap(), Recorded::Counted);
    }
    assert_eq!((writes(), appends()), (saved, logged + 3));
    assert_eq!(std::fs::read_to_string(&log).unwrap().lines().count(), 4);
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        assert_eq!(log.metadata().unwrap().permissions().mode() & 0o777, 0o600);
    }

    // Every reader, including another process, sees the logged counts.
    assert_eq!(open_count(&client(directory.path())), 3);
    assert_eq!(c.status().unwrap().open_dimensions, 1);
    assert_eq!((writes(), appends()), (saved, logged + 3));

    // A full log is folded by the next count, with one durable save.
    for _ in 3..super::state::MAX_LOG_LINES {
        c.record("rich", values).unwrap();
    }
    assert_eq!(writes(), saved);
    c.record("rich", values).unwrap();
    assert_eq!(writes(), saved + 1);
    assert!(!log.exists());
    assert_eq!(open_count(&c), super::state::MAX_LOG_LINES as u64 + 1);

    // A settings change folds as well, and the counts survive it.
    c.record("rich", values).unwrap();
    assert!(log.exists());
    c.set_disabled(false).unwrap();
    assert!(!log.exists());
    assert_eq!(open_count(&c), super::state::MAX_LOG_LINES as u64 + 2);
}

#[test]
fn a_withdrawal_voids_logged_counts_even_if_the_log_file_survives() {
    let directory = tempfile::tempdir().unwrap();
    let c = client(directory.path());
    c.set_opt_in(true).unwrap();
    c.record("rich", values).unwrap();
    c.record("rich", values).unwrap();
    let log = c.directory.join(super::state::COUNT_LOG);
    let stale = std::fs::read(&log).unwrap();

    c.set_opt_in(false).unwrap();
    assert!(!log.exists());
    // Simulate a power loss that kept the durable state but lost the unlink.
    std::fs::write(&log, &stale).unwrap();
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        std::fs::set_permissions(&log, std::fs::Permissions::from_mode(0o600)).unwrap();
    }
    assert_eq!(open_count(&c), 0);
    // Reading it is enough to remove the leftover file.
    assert!(!log.exists());
    assert_eq!(c.record("rich", values).unwrap(), Recorded::Suppressed);

    // A fresh grant starts from nothing; the stale log is replaced, not read.
    c.set_opt_in(true).unwrap();
    assert_eq!(open_count(&c), 0);
    assert_eq!(c.record("rich", values).unwrap(), Recorded::Counted);
    assert_eq!(open_count(&c), 1);
}

#[test]
fn a_veto_discards_counts_that_only_the_log_holds() {
    let directory = tempfile::tempdir().unwrap();
    let c = client(directory.path());
    c.set_opt_in(true).unwrap();
    c.record("rich", values).unwrap();
    c.record("rich", values).unwrap();
    let log = c.directory.join(super::state::COUNT_LOG);
    assert!(log.exists());
    let saved = writes();

    let vetoed = client(directory.path()).with_policy(Policy {
        host_disabled: true,
        ..Default::default()
    });
    assert_eq!(vetoed.record("rich", values).unwrap(), Recorded::Suppressed);
    assert_eq!(vetoed.status().unwrap().open_dimensions, 0);
    // state.json never held these counts, so only the log goes.
    assert!(!log.exists());
    assert_eq!(writes(), saved);
    assert_eq!(open_count(&c), 0);
}

#[test]
fn a_damaged_log_keeps_its_complete_lines_and_is_replaced_by_the_next_count() {
    let directory = tempfile::tempdir().unwrap();
    let c = client(directory.path());
    c.set_opt_in(true).unwrap();
    c.record("rich", values).unwrap();
    c.record("rich", values).unwrap();
    let log = c.directory.join(super::state::COUNT_LOG);

    for damage in [
        // A complete blank line also ends replay.
        "\n",
        // A crash in the middle of an append.
        "{\"day\":1,\"met",
        // A complete line that is not a registered row.
        "{\"metric\":\"unknown\"}\n",
    ] {
        let intact = std::fs::read_to_string(&log).unwrap();
        std::fs::write(&log, format!("{intact}{damage}")).unwrap();
        assert_eq!(open_count(&c), 2);
        let saved = writes();
        assert_eq!(c.record("rich", values).unwrap(), Recorded::Counted);
        assert_eq!(writes(), saved + 1);
        assert!(!log.exists());
        assert_eq!(open_count(&c), 3);
        // Start the next round from two logged counts on a fresh base.
        c.set_opt_in(false).unwrap();
        c.set_opt_in(true).unwrap();
        c.record("rich", values).unwrap();
        c.record("rich", values).unwrap();
    }

    // A log for another state file is ignored as a whole.
    let other = std::fs::read_to_string(&log)
        .unwrap()
        .replacen("{\"base\":\"", "{\"base\":\"0", 1);
    std::fs::write(&log, other).unwrap();
    assert_eq!(open_count(&c), 0);
}

#[test]
fn baseline_counts_survive_reopening_without_an_opt_in_grant() {
    let directory = tempfile::tempdir().unwrap();
    let c = client(directory.path());
    for _ in 0..2 {
        assert_eq!(
            c.record("basic", Dimensions::new).unwrap(),
            Recorded::Counted
        );
    }
    assert_eq!(open_count(&client(directory.path())), 2);
}

#[test]
fn a_changed_catalog_discards_the_log_with_the_other_optional_data() {
    let directory = tempfile::tempdir().unwrap();
    let c = client(directory.path());
    c.set_opt_in(true).unwrap();
    c.record("rich", values).unwrap();
    c.set_disabled(false).unwrap();
    c.record("basic", Dimensions::new).unwrap();
    c.record("rich", values).unwrap();
    let log = c.directory.join(super::state::COUNT_LOG);
    assert!(log.exists());

    // The same tool with a changed optional catalog needs a fresh grant and
    // must neither submit nor keep what the old grant collected.
    let changed = Client::new(
        "https://tracking.example",
        directory.path(),
        "fixture",
        "2.0.0",
        [
            Metric::counter("basic", Collection::OptOut).unwrap(),
            Metric::counter("rich", Collection::OptIn)
                .unwrap()
                .dimension("format", &["po", "fcl", "xliff"])
                .unwrap()
                .system_context(SystemContext::Full),
        ],
    )
    .unwrap();
    assert_eq!(open_count(&changed), 1);
    assert!(!changed.status().unwrap().collect_opt_in);
    assert!(!log.exists());
    assert_eq!(open_count(&c), 1);
}
