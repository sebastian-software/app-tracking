use super::super::{Client, Error, Store, hash};
use serde_json::{Value, json};
use std::io::{Read, Write};
use std::net::{TcpListener, TcpStream};
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio};
use std::time::{Duration, Instant};

// Run the actual worker in another process so the fixture exercises OS locks,
// the persisted handoff, HTTP, and acknowledgement rather than a lock mock.
#[test]
#[ignore = "subprocess fixture for the background worker tests"]
fn worker_process() {
    let Some(path) = std::env::var_os("APP_TRACKING_WORKER_TEST") else {
        return;
    };
    let config: Value = serde_json::from_slice(&std::fs::read(&path).unwrap()).unwrap();
    let client = Client::registered(
        config["origin"].as_str().unwrap(),
        config["root"].as_str().unwrap(),
        "ferriki",
        "1.0.0",
    )
    .unwrap();
    std::fs::write(config["ready"].as_str().unwrap(), b"ready").unwrap();
    std::io::stdin().read_exact(&mut [0]).unwrap();
    let result = client.run_background_worker(config["nonce"].as_str().unwrap());
    let value = match result {
        Ok(accepted) => json!({"accepted": accepted}),
        Err(Error::Busy) => json!({"error": "Busy"}),
        Err(error) => panic!("unexpected worker error: {error}"),
    };
    std::fs::write(config["result"].as_str().unwrap(), value.to_string()).unwrap();
}

struct Worker {
    child: Child,
    result: PathBuf,
}

impl Worker {
    fn start(root: &Path, origin: &str, nonce: &str) -> Self {
        let config = root.join("worker-config.json");
        let ready = root.join("worker-ready");
        let result = root.join("worker-result.json");
        std::fs::write(
            &config,
            json!({"root": root, "origin": origin, "nonce": nonce,
                "ready": ready, "result": result})
            .to_string(),
        )
        .unwrap();
        let child = Command::new(std::env::current_exe().unwrap())
            .args([
                "--exact",
                "client::worker::tests::worker_process",
                "--ignored",
                "--nocapture",
            ])
            .env("APP_TRACKING_WORKER_TEST", config)
            .stdin(Stdio::piped())
            .stdout(Stdio::null())
            .stderr(Stdio::inherit())
            .spawn()
            .unwrap();
        let mut worker = Self { child, result };
        let deadline = Instant::now() + Duration::from_secs(5);
        while !ready.exists() {
            assert!(Instant::now() < deadline, "worker did not reach its entry");
            assert!(worker.child.try_wait().unwrap().is_none());
            std::thread::sleep(Duration::from_millis(1));
        }
        worker.child.stdin.take().unwrap().write_all(b"1").unwrap();
        worker
    }

    fn assert_waiting_for_state(&mut self) {
        // Observe the worker while the real lock is held, then release it well
        // within the bounded retry window. An immediate Busy exit is a failure.
        let deadline = Instant::now() + Duration::from_millis(10);
        while Instant::now() < deadline {
            assert!(
                self.child.try_wait().unwrap().is_none(),
                "worker abandoned a briefly held state lock"
            );
            std::thread::sleep(Duration::from_millis(1));
        }
    }

    fn finish(&mut self) -> Value {
        let deadline = Instant::now() + Duration::from_secs(5);
        loop {
            if let Some(status) = self.child.try_wait().unwrap() {
                assert!(status.success());
                return serde_json::from_slice(&std::fs::read(&self.result).unwrap()).unwrap();
            }
            assert!(Instant::now() < deadline, "worker did not finish");
            std::thread::sleep(Duration::from_millis(1));
        }
    }
}

impl Drop for Worker {
    fn drop(&mut self) {
        let _ = self.child.kill();
        let _ = self.child.wait();
    }
}

fn prepare(root: &Path, origin: &str, deleting: bool) -> (Client, String) {
    let client = Client::registered(origin, root, "ferriki", "1.0.0").unwrap();
    client.set_opt_in(true).unwrap();
    if deleting {
        client.delete().unwrap();
    } else {
        client
            .record("language.use", || {
                [
                    ("language".into(), "rust".into()),
                    ("source".into(), "explicit".into()),
                ]
                .into()
            })
            .unwrap();
    }
    let mut nonce = String::new();
    assert!(
        client
            .schedule(|value| {
                nonce = value.into();
                Ok(())
            })
            .unwrap()
    );
    (client, nonce)
}

fn request(listener: &TcpListener) -> (TcpStream, String, String) {
    listener.set_nonblocking(true).unwrap();
    let deadline = Instant::now() + Duration::from_secs(5);
    let mut socket = loop {
        match listener.accept() {
            Ok((socket, _)) => break socket,
            Err(error) if error.kind() == std::io::ErrorKind::WouldBlock => {
                assert!(
                    Instant::now() < deadline,
                    "worker did not send its operation"
                );
                std::thread::sleep(Duration::from_millis(1));
            }
            Err(error) => panic!("fixture accept failed: {error}"),
        }
    };
    socket.set_nonblocking(false).unwrap();
    socket
        .set_read_timeout(Some(Duration::from_secs(5)))
        .unwrap();
    let mut headers = Vec::new();
    while !headers.ends_with(b"\r\n\r\n") {
        let mut byte = [0];
        socket.read_exact(&mut byte).unwrap();
        headers.push(byte[0]);
    }
    let headers = String::from_utf8(headers).unwrap();
    let length = headers
        .lines()
        .find_map(|line| {
            let (name, value) = line.split_once(':')?;
            name.eq_ignore_ascii_case("content-length")
                .then(|| value.trim().parse::<usize>().unwrap())
        })
        .unwrap_or(0);
    let mut body = vec![0; length];
    socket.read_exact(&mut body).unwrap();
    (socket, headers, String::from_utf8(body).unwrap())
}

#[test]
fn spawned_workers_retry_state_contention_before_upload_and_deletion() {
    for deleting in [false, true] {
        for at_acknowledgement in [false, true] {
            let root = tempfile::tempdir().unwrap();
            let listener = TcpListener::bind("127.0.0.1:0").unwrap();
            let origin = format!("http://{}", listener.local_addr().unwrap());
            let (client, nonce) = prepare(root.path(), &origin, deleting);
            let initial =
                (!at_acknowledgement).then(|| Store::open(&client, false).unwrap().unwrap());
            let mut worker = Worker::start(root.path(), &origin, &nonce);
            if initial.is_some() {
                worker.assert_waiting_for_state();
                drop(initial);
            }
            let (mut socket, headers, body) = request(&listener);
            assert!(
                headers
                    .to_ascii_lowercase()
                    .contains("authorization: bearer ")
            );
            let response = if deleting {
                assert!(headers.starts_with("DELETE /v1/event-installations/"));
                String::new()
            } else {
                assert!(headers.starts_with("POST /v1/event-batches "));
                let batch: Value = serde_json::from_str(&body).unwrap();
                assert_eq!(batch["rows"][0]["count"], 1);
                json!({"batch_id": batch["batch_id"], "payload_sha256": hash(body.as_bytes())})
                    .to_string()
            };
            let acknowledgement =
                at_acknowledgement.then(|| Store::open(&client, false).unwrap().unwrap());
            let status = if deleting { 204 } else { 200 };
            write!(socket, "HTTP/1.1 {status} Fixture\r\nCache-Control: no-store\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{response}", response.len()).unwrap();
            drop(socket);
            if acknowledgement.is_some() {
                worker.assert_waiting_for_state();
                drop(acknowledgement);
            }
            assert_eq!(worker.finish(), json!({"accepted": true}));
            let status = client.status().unwrap();
            assert_eq!(status.queued_batches, 0);
            assert!(!status.deletion_pending);
            assert!(!client.run_background_worker(&nonce).unwrap());
            assert_eq!(
                listener.accept().unwrap_err().kind(),
                std::io::ErrorKind::WouldBlock
            );
        }
    }
}

#[test]
fn prolonged_state_contention_leaves_the_handoff_pending() {
    for deleting in [false, true] {
        let root = tempfile::tempdir().unwrap();
        let origin = "http://127.0.0.1:1";
        let (client, nonce) = prepare(root.path(), origin, deleting);
        let store = Store::open(&client, false).unwrap().unwrap();
        assert!(matches!(client.status(), Err(Error::Busy)));
        let mut worker = Worker::start(root.path(), origin, &nonce);
        assert_eq!(worker.finish(), json!({"error": "Busy"}));
        assert_eq!(store.state.job.as_ref().unwrap().nonce, nonce);
        assert_eq!(store.state.deleting, deleting);
    }
}

#[test]
fn shared_worker_retry_contract_fixtures() {
    use super::{
        DeletionOutcome, apply_failure_delay, classify_deletion_response, parse_retry_after_ms,
    };
    let contract: Value =
        serde_json::from_str(include_str!("../../../fixtures/worker-retry.json")).unwrap();
    for case in contract["retry_after_cases"].as_array().unwrap() {
        let status = case["status"].as_u64().unwrap() as u16;
        let header = case["header"].as_str();
        let expected = case["expected_ms"].as_u64();
        assert_eq!(parse_retry_after_ms(status, header), expected, "{case}");
    }
    let timestamp = 1_800_000_000_000u64;
    for case in contract["delete_cases"].as_array().unwrap() {
        let status = case["status"].as_u64().unwrap() as u16;
        let cache_control = case["cache_control"].as_str();
        let retry_after = case["retry_after"].as_str();
        let body = case["body"].as_str().unwrap();
        let outcome = classify_deletion_response(status, cache_control, retry_after, body);
        let mut failures = case["prior_failures"].as_u64().unwrap() as u32;
        let (kind, next_attempt) = match outcome {
            DeletionOutcome::Complete => {
                failures = 0;
                ("complete", timestamp + 86_400_000)
            }
            DeletionOutcome::Pending { retry_after_ms } => {
                failures = 0;
                (
                    "pending",
                    timestamp + retry_after_ms.unwrap_or(60_000).max(60_000),
                )
            }
            DeletionOutcome::Failed { retry_after_ms } => (
                "failed",
                apply_failure_delay(&mut failures, timestamp, retry_after_ms),
            ),
        };
        assert_eq!(kind, case["outcome"].as_str().unwrap(), "{case}");
        assert_eq!(
            failures as u64,
            case["next_failures"].as_u64().unwrap(),
            "{case}"
        );
        assert_eq!(
            next_attempt - timestamp,
            case["delay_ms"].as_u64().unwrap(),
            "{case}"
        );
    }
}

#[test]
fn deletion_handles_pending_202_backoff_and_confirms_withdrawals_including_profile_v2() {
    let root = tempfile::tempdir().unwrap();
    let profile_root = tempfile::tempdir().unwrap();
    let listener = TcpListener::bind("127.0.0.1:0").unwrap();
    let origin = format!("http://{}", listener.local_addr().unwrap());
    let client = Client::registered(&origin, root.path(), "ferriki", "1.0.0")
        .unwrap()
        .with_shared_profile_v2(profile_root.path());
    client.set_opt_in(true).unwrap();
    client.set_history_opt_in(true).unwrap();
    client.set_public_usage_opt_in(true).unwrap();
    client.set_profile_linking_v2(true).unwrap();
    client.delete().unwrap();

    // All three additional permissions start withdrawn and pending sync.
    assert!(client.history_status().unwrap().pending);
    assert!(client.public_usage_status().unwrap().pending);
    assert!(client.profile_status_v2().unwrap().pending);

    let run_delete = |status: u16, extra_headers: &str, body: &str| {
        let mut store = Store::open(&client, false).unwrap().unwrap();
        store.state.next_attempt = 0;
        store.save().unwrap();
        drop(store);
        let mut nonce = String::new();
        assert!(
            client
                .schedule(|value| {
                    nonce = value.into();
                    Ok(())
                })
                .unwrap()
        );
        let mut worker = Worker::start(root.path(), &origin, &nonce);
        let (mut socket, headers, _) = request(&listener);
        assert!(headers.starts_with("DELETE /v1/event-installations/"));
        write!(
            socket,
            "HTTP/1.1 {status} Test\r\nCache-Control: no-store\r\n{extra_headers}Content-Length: {}\r\nConnection: close\r\n\r\n{body}",
            body.len()
        )
        .unwrap();
        drop(socket);
        worker.finish()
    };

    // 1. 503 with Retry-After: 600 increments failures and honors the 600s floor.
    let before = super::super::now().unwrap();
    assert_eq!(
        run_delete(
            503,
            "Retry-After: 600\r\n",
            "{\"error\":{\"code\":\"service_unavailable\"}}"
        ),
        json!({"accepted": false})
    );
    {
        let store = Store::open(&client, false).unwrap().unwrap();
        assert_eq!(store.state.failures, 1);
        assert!(store.state.next_attempt >= before + 600_000);
        assert!(store.state.deleting);
    }

    // 2. 202 pending resets failures and schedules ~60s without exponential backoff.
    let before = super::super::now().unwrap();
    assert_eq!(
        run_delete(202, "", "{\"status\":\"pending\"}"),
        json!({"accepted": false})
    );
    {
        let store = Store::open(&client, false).unwrap().unwrap();
        assert_eq!(store.state.failures, 0);
        assert!(store.state.next_attempt >= before + 60_000);
        assert!(store.state.next_attempt <= before + 120_000);
        assert!(store.state.deleting);
    }

    // 3. 204 completes deletion and confirms all withdrawn choices including profile_v2.
    assert_eq!(run_delete(204, "", ""), json!({"accepted": true}));
    assert!(!client.status().unwrap().deletion_pending);
    assert!(!client.history_status().unwrap().pending);
    assert!(!client.public_usage_status().unwrap().pending);
    assert!(!client.profile_status_v2().unwrap().pending);
}

#[test]
fn deletion_acknowledgement_is_generation_checked() {
    let root = tempfile::tempdir().unwrap();
    let listener = TcpListener::bind("127.0.0.1:0").unwrap();
    let origin = format!("http://{}", listener.local_addr().unwrap());
    let client = Client::registered(&origin, root.path(), "ferriki", "1.0.0").unwrap();
    client.set_opt_in(true).unwrap();
    client.delete().unwrap();
    let mut nonce = String::new();
    assert!(
        client
            .schedule(|value| {
                nonce = value.into();
                Ok(())
            })
            .unwrap()
    );
    let mut worker = Worker::start(root.path(), &origin, &nonce);
    let (mut socket, headers, _) = request(&listener);
    assert!(headers.starts_with("DELETE /v1/event-installations/"));

    // While the DELETE request is in flight, bump generation in state.json.
    {
        let mut store = Store::open(&client, false).unwrap().unwrap();
        store.state.generation += 1;
        store.save().unwrap();
    }

    write!(
        socket,
        "HTTP/1.1 204 No Content\r\nCache-Control: no-store\r\nContent-Length: 0\r\nConnection: close\r\n\r\n"
    )
    .unwrap();
    drop(socket);
    assert_eq!(worker.finish(), json!({"accepted": true}));

    // Because generation changed in flight, the stale ack must not clear deleting/identity.
    let store = Store::open(&client, false).unwrap().unwrap();
    assert!(store.state.deleting);
    assert!(store.state.identity.is_some());
}
