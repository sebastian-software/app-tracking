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

#[test]
fn inspection_and_vetoes_write_state_only_when_it_changes() {
    let writes = || super::state::STATE_WRITES.with(std::cell::Cell::get);
    let directory = tempfile::tempdir().unwrap();
    let c = client(directory.path());
    c.set_opt_in(true).unwrap();
    let after_opt_in = writes();

    // Plain counts write only the unsynced queue file, never rewriting durable state.json.
    assert_eq!(c.record("rich", values).unwrap(), Recorded::Counted);
    assert_eq!(writes(), after_opt_in);
    assert!(c.directory.join("queue.json").exists());

    // Status and preview only read while nothing expires or is vetoed.
    c.status().unwrap();
    c.preview().unwrap();
    assert_eq!(c.status().unwrap().open_dimensions, 1);
    assert_eq!(writes(), after_opt_in);

    // Repeated counts still skip durable state.json writes.
    for _ in 0..10 {
        assert_eq!(c.record("rich", values).unwrap(), Recorded::Counted);
    }
    assert_eq!(writes(), after_opt_in);
    let preview: serde_json::Value = serde_json::from_str(&c.preview().unwrap()).unwrap();
    assert_eq!(preview["open"][0]["count"], 11);

    // A veto removes the queue file once, then leaves both files alone.
    let vetoed = client(directory.path()).with_policy(Policy {
        do_not_track: true,
        ..Default::default()
    });
    assert_eq!(vetoed.status().unwrap().open_dimensions, 0);
    assert!(!c.directory.join("queue.json").exists());
    assert_eq!(writes(), after_opt_in);
    vetoed.status().unwrap();
    vetoed.preview().unwrap();
    assert_eq!(writes(), after_opt_in);

    // The discard is what a later unvetoed process reads.
    assert_eq!(c.status().unwrap().open_dimensions, 0);
    assert_eq!(writes(), after_opt_in);
}

#[test]
fn split_queue_voids_on_withdrawal_heals_corruption_and_upgrades_embedded_open() {
    let writes = || super::state::STATE_WRITES.with(std::cell::Cell::get);
    let directory = tempfile::tempdir().unwrap();
    let c = client(directory.path());
    c.set_opt_in(true).unwrap();
    let after_opt_in = writes();

    for _ in 0..70 {
        assert_eq!(c.record("rich", values).unwrap(), Recorded::Counted);
    }
    // Never stalls on a periodic durable fold into state.json.
    assert_eq!(writes(), after_opt_in);
    let preview: serde_json::Value = serde_json::from_str(&c.preview().unwrap()).unwrap();
    assert_eq!(preview["open"][0]["count"], 70);

    // Snapshot queue.json before withdrawal to simulate a power loss that undoes unlink.
    let queue_path = c.directory.join("queue.json");
    let saved_queue = std::fs::read(&queue_path).unwrap();
    c.set_opt_in(false).unwrap();
    assert!(!queue_path.exists());
    // Restore the stale queue file with the older generation.
    std::fs::write(&queue_path, &saved_queue).unwrap();
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        std::fs::set_permissions(&queue_path, std::fs::Permissions::from_mode(0o600)).unwrap();
    }
    // Generation mismatch voids the stale queue permanently.
    assert_eq!(c.status().unwrap().open_dimensions, 0);

    // Re-enable and simulate a truncated queue.json after power loss.
    c.set_opt_in(true).unwrap();
    assert_eq!(c.record("rich", values).unwrap(), Recorded::Counted);
    std::fs::write(&queue_path, b"{truncated").unwrap();
    // Authority in state.json remains intact; truncated queue is treated as empty.
    let status = c.status().unwrap();
    assert!(status.opt_in);
    assert_eq!(status.open_dimensions, 0);
    assert_eq!(c.record("rich", values).unwrap(), Recorded::Counted);
    assert_eq!(c.status().unwrap().open_dimensions, 1);

    // Symlinked or overly permissive queue.json is still rejected.
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        std::fs::set_permissions(&queue_path, std::fs::Permissions::from_mode(0o644)).unwrap();
        assert!(matches!(c.status(), Err(Error::State)));
        std::fs::set_permissions(&queue_path, std::fs::Permissions::from_mode(0o600)).unwrap();
    }

    // Upgrade from a pre-split state.json containing embedded `open` rows.
    let pre_split_dir = tempfile::tempdir().unwrap();
    let legacy_shape = client(pre_split_dir.path());
    legacy_shape.set_opt_in(true).unwrap();
    assert_eq!(
        legacy_shape.record("rich", values).unwrap(),
        Recorded::Counted
    );
    let state_path = legacy_shape.directory.join("state.json");
    let q_path = legacy_shape.directory.join("queue.json");
    let mut state_val: serde_json::Value =
        serde_json::from_slice(&std::fs::read(&state_path).unwrap()).unwrap();
    let queue_val: serde_json::Value =
        serde_json::from_slice(&std::fs::read(&q_path).unwrap()).unwrap();
    state_val["open"] = queue_val["open"].clone();
    std::fs::write(&state_path, serde_json::to_vec(&state_val).unwrap()).unwrap();
    std::fs::remove_file(&q_path).unwrap();

    let before_inspect = writes();
    // Pure inspection preserves embedded counts without rewriting state.json.
    assert_eq!(legacy_shape.status().unwrap().open_dimensions, 1);
    assert_eq!(writes(), before_inspect);
    assert!(!q_path.exists());
    // Recording increments cleanly to 2 in queue.json without double-counting.
    assert_eq!(
        legacy_shape.record("rich", values).unwrap(),
        Recorded::Counted
    );
    assert_eq!(writes(), before_inspect);
    let upgraded_preview: serde_json::Value =
        serde_json::from_str(&legacy_shape.preview().unwrap()).unwrap();
    assert_eq!(upgraded_preview["open"][0]["count"], 2);
}

#[test]
fn close_caps_batch_total_count_at_ten_million() {
    let directory = tempfile::tempdir().unwrap();
    let metric = Metric::counter("high", Collection::OptIn)
        .unwrap()
        .dimension(
            "bucket",
            &[
                "b0", "b1", "b2", "b3", "b4", "b5", "b6", "b7", "b8", "b9", "b10",
            ],
        )
        .unwrap();
    let c = Client::new(
        "https://updates.example.com",
        directory.path(),
        "dalo",
        "1.0.0",
        [metric],
    )
    .unwrap();
    c.set_opt_in(true).unwrap();
    for index in 0..11 {
        let bucket = format!("b{index}");
        assert_eq!(
            c.record("high", || [("bucket".into(), bucket)].into())
                .unwrap(),
            Recorded::Counted
        );
    }
    let mut store = Store::open(&c, false).unwrap().unwrap();
    for row in store.state.open.values_mut() {
        row.count = 1_000_000;
    }
    store.state.close(&c).unwrap();
    assert_eq!(store.state.batches.len(), 1);
    assert_eq!(store.state.open.len(), 1);
    let body: serde_json::Value = serde_json::from_str(&store.state.batches[0].body).unwrap();
    let rows = body["rows"].as_array().unwrap();
    assert_eq!(rows.len(), 10);
    let total: u64 = rows.iter().map(|r| r["count"].as_u64().unwrap()).sum();
    assert_eq!(total, 10_000_000);
    store.save().unwrap();
    drop(store);
    // Reopening validates the capped batch cleanly.
    assert_eq!(c.status().unwrap().queued_batches, 1);
}

#[test]
fn clock_rollback_clamps_next_attempt_and_keeps_future_grant_effective() {
    let directory = tempfile::tempdir().unwrap();
    let c = client(directory.path());
    c.set_opt_in(true).unwrap();
    let future = now().unwrap() + 10 * 86_400_000;
    {
        let mut store = Store::open(&c, false).unwrap().unwrap();
        let identity = store.state.identity.as_mut().unwrap();
        identity.consented_at = future;
        store.state.next_attempt = future;
        store.save().unwrap();
    }
    // Future consented_at must not disable an active grant.
    let status = c.status().unwrap();
    assert!(status.opt_in);
    assert!(status.collect_opt_in);
    assert_eq!(c.record("rich", values).unwrap(), Recorded::Counted);

    // Scheduling clamps a far-future next_attempt back to at most one day ahead.
    let before = now().unwrap();
    assert!(!c.schedule(|_| Ok(())).unwrap());
    let store = Store::open(&c, false).unwrap().unwrap();
    assert!(store.state.next_attempt <= before + 86_400_000 + 5_000);
    assert!(store.state.next_attempt >= before + 86_400_000 - 5_000);
}

#[test]
fn invalid_open_rows_are_dropped_and_privacy_controls_recover_corrupt_state() {
    use std::fs;
    let directory = tempfile::tempdir().unwrap();
    let c = client(directory.path());
    c.set_opt_in(true).unwrap();
    assert_eq!(c.record("rich", values).unwrap(), Recorded::Counted);
    let state_file = c.directory.join("state.json");
    let queue_file = c.directory.join("queue.json");

    // 1. An invalid open row is dropped on load (count added to dropped) instead of breaking load.
    let json: serde_json::Value = serde_json::from_slice(&fs::read(&state_file).unwrap()).unwrap();
    let saved_id = json["identity"]["id"].as_str().unwrap().to_owned();
    let mut queue_json: serde_json::Value =
        serde_json::from_slice(&fs::read(&queue_file).unwrap()).unwrap();
    let mut bad_row = queue_json["open"]
        .as_object()
        .unwrap()
        .values()
        .next()
        .unwrap()
        .clone();
    bad_row["metric"] = serde_json::json!("obsolete.metric");
    bad_row["count"] = serde_json::json!(5);
    queue_json["open"]
        .as_object_mut()
        .unwrap()
        .insert("obsolete-key".into(), bad_row);
    fs::write(&queue_file, serde_json::to_vec(&queue_json).unwrap()).unwrap();
    let after_drop = c.status().unwrap();
    assert_eq!(after_drop.open_dimensions, 1);
    assert_eq!(after_drop.dropped, 5);

    // 2. An unknown future field blocks enabling, but delete() recovers and preserves identity.
    let mut future = json;
    future["future_sdk_field"] = serde_json::json!(true);
    fs::write(&state_file, serde_json::to_vec(&future).unwrap()).unwrap();
    assert!(matches!(c.set_opt_in(true), Err(Error::State)));
    assert!(matches!(c.set_disabled(false), Err(Error::State)));
    c.delete().unwrap();
    let after_delete = c.status().unwrap();
    assert!(after_delete.disabled);
    assert!(after_delete.deletion_pending);
    let recovered: serde_json::Value =
        serde_json::from_slice(&fs::read(&state_file).unwrap()).unwrap();
    assert_eq!(
        recovered["identity"]["id"].as_str(),
        Some(saved_id.as_str())
    );

    // 3. Truncated JSON still lets set_disabled(true) and set_opt_in(false) succeed.
    fs::write(&state_file, b"{broken").unwrap();
    c.set_disabled(true).unwrap();
    assert!(c.status().unwrap().disabled);

    fs::write(&state_file, b"{broken").unwrap();
    c.set_opt_in(false).unwrap();
    assert_eq!(c.status().unwrap().decision, OptInDecision::Declined);
}

#[cfg(unix)]
#[test]
fn unsticky_world_writable_parent_directory_is_rejected() {
    use std::os::unix::fs::PermissionsExt;
    let dir = tempfile::tempdir().unwrap();
    let shared = dir.path().join("shared-world-writable");
    std::fs::create_dir(&shared).unwrap();
    std::fs::set_permissions(&shared, std::fs::Permissions::from_mode(0o777)).unwrap();
    let state_root = shared.join("private");
    let c = client(&state_root);
    assert!(matches!(c.set_opt_in(true), Err(Error::State)));
    assert!(!state_root.exists());
    // Setting the sticky bit (like /tmp) makes a shared parent acceptable.
    std::fs::set_permissions(&shared, std::fs::Permissions::from_mode(0o1777)).unwrap();
    c.set_opt_in(true).unwrap();
    assert!(c.status().unwrap().opt_in);
}
