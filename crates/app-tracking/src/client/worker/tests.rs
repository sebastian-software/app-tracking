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
        DeletionOutcome, UploadOutcome, apply_failure_delay, classify_deletion_response,
        classify_upload_response, parse_retry_after_ms,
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
    let batch_id = "0".repeat(64);
    let sha256 = "1".repeat(64);
    for case in contract["upload_cases"].as_array().unwrap() {
        let status = case["status"].as_u64().map(|v| v as u16);
        let cache_control = case["cache_control"].as_str();
        let retry_after = case["retry_after"].as_str();
        let body = case["body"].as_str().unwrap();
        let outcome =
            classify_upload_response(status, cache_control, retry_after, body, &batch_id, &sha256);
        let mut failures = case["prior_failures"].as_u64().unwrap() as u32;
        let (kind, next_attempt) = match outcome {
            UploadOutcome::Accepted => ("accepted", timestamp),
            UploadOutcome::DropBatch => {
                failures = 0;
                ("drop_batch", timestamp)
            }
            UploadOutcome::Retry { retry_after_ms } => (
                "retry",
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

#[test]
fn quota_rejected_day_batch_drops_and_allows_next_day_while_ambiguous_errors_retry() {
    let root = tempfile::tempdir().unwrap();
    let listener = TcpListener::bind("127.0.0.1:0").unwrap();
    let origin = format!("http://{}", listener.local_addr().unwrap());
    let client = Client::registered(&origin, root.path(), "ferriki", "1.0.0").unwrap();
    client.set_opt_in(true).unwrap();

    // Record open rows spanning two UTC days: yesterday (count 3) and today (count 2).
    let today = super::super::now().unwrap() / 86_400_000;
    let yesterday = today - 1;
    assert_eq!(
        client
            .record("language.use", || {
                [
                    ("language".into(), "rust".into()),
                    ("source".into(), "explicit".into()),
                ]
                .into()
            })
            .unwrap(),
        super::super::Recorded::Counted
    );
    assert_eq!(
        client
            .record("language.use", || {
                [
                    ("language".into(), "python".into()),
                    ("source".into(), "explicit".into()),
                ]
                .into()
            })
            .unwrap(),
        super::super::Recorded::Counted
    );
    {
        let mut store = Store::open(&client, false).unwrap().unwrap();
        let rows: Vec<_> = store.state.open.values().cloned().collect();
        store.state.open.clear();
        for mut row in rows {
            if row.dimensions.get("language").map(String::as_str) == Some("rust") {
                row.day = yesterday;
                row.count = 3;
            } else {
                row.day = today;
                row.count = 2;
            }
            let mut one = row.clone();
            one.count = 1;
            let key = serde_json::to_string(&one).unwrap();
            store.state.open.insert(key, row);
        }
        store.save().unwrap();
    }

    // Schedule seals ONLY the earliest UTC day (yesterday), keeping today's row in open.
    let mut nonce = String::new();
    assert!(
        client
            .schedule(|value| {
                nonce = value.into();
                Ok(())
            })
            .unwrap()
    );
    let day1_batch_id = {
        let store = Store::open(&client, false).unwrap().unwrap();
        assert_eq!(store.state.batches.len(), 1);
        assert_eq!(store.state.batches[0].day, yesterday);
        assert_eq!(store.state.open.len(), 1);
        assert_eq!(store.state.open.values().next().unwrap().day, today);
        store.state.batches[0].id.clone()
    };

    let run_upload = |nonce: &str, response_head: &str, response_body: &str| {
        let mut worker = Worker::start(root.path(), &origin, nonce);
        let (mut socket, headers, body) = request(&listener);
        assert!(headers.starts_with("POST /v1/event-batches "));
        write!(
            socket,
            "{response_head}Content-Length: {}\r\nConnection: close\r\n\r\n{response_body}",
            response_body.len()
        )
        .unwrap();
        drop(socket);
        (worker.finish(), body)
    };

    // Ambiguous / retryable responses preserve batch 1 immutably for retry:
    // 1. 400 count_limit WITHOUT Cache-Control: no-store
    let (res, body) = run_upload(
        &nonce,
        "HTTP/1.1 400 Bad Request\r\n",
        "{\"schema_version\":1,\"error\":{\"code\":\"count_limit\"}}",
    );
    assert_eq!(res, json!({"accepted": false}));
    let sent: Value = serde_json::from_str(&body).unwrap();
    assert_eq!(sent["batch_id"], day1_batch_id);
    assert_eq!(sent["rows"].as_array().unwrap().len(), 1);
    assert_eq!(sent["rows"][0]["day"], yesterday);
    {
        let mut store = Store::open(&client, false).unwrap().unwrap();
        assert_eq!(store.state.batches.len(), 1);
        assert_eq!(store.state.batches[0].id, day1_batch_id);
        assert_eq!(store.state.dropped, 0);
        assert_eq!(store.state.failures, 1);
        store.state.next_attempt = 0;
        store.save().unwrap();
    }

    // 2. 400 invalid_request WITH Cache-Control: no-store
    assert!(
        client
            .schedule(|value| {
                nonce = value.into();
                Ok(())
            })
            .unwrap()
    );
    let (res, _) = run_upload(
        &nonce,
        "HTTP/1.1 400 Bad Request\r\nCache-Control: no-store\r\n",
        "{\"schema_version\":1,\"error\":{\"code\":\"invalid_request\"}}",
    );
    assert_eq!(res, json!({"accepted": false}));
    {
        let mut store = Store::open(&client, false).unwrap().unwrap();
        assert_eq!(store.state.batches[0].id, day1_batch_id);
        assert_eq!(store.state.dropped, 0);
        assert_eq!(store.state.failures, 2);
        store.state.next_attempt = 0;
        store.save().unwrap();
    }

    // 3. 429 rate_limited and 503 service_unavailable keep batch 1 immutable.
    for (head, body_text, expected_failures) in [
        (
            "HTTP/1.1 429 Too Many Requests\r\nCache-Control: no-store\r\nRetry-After: 60\r\n",
            "{\"schema_version\":1,\"error\":{\"code\":\"rate_limited\"}}",
            3,
        ),
        (
            "HTTP/1.1 503 Service Unavailable\r\nCache-Control: no-store\r\nRetry-After: 60\r\n",
            "{\"schema_version\":1,\"error\":{\"code\":\"service_unavailable\"}}",
            4,
        ),
    ] {
        assert!(
            client
                .schedule(|value| {
                    nonce = value.into();
                    Ok(())
                })
                .unwrap()
        );
        let (res, _) = run_upload(&nonce, head, body_text);
        assert_eq!(res, json!({"accepted": false}));
        let mut store = Store::open(&client, false).unwrap().unwrap();
        assert_eq!(store.state.batches[0].id, day1_batch_id);
        assert_eq!(store.state.dropped, 0);
        assert_eq!(store.state.failures, expected_failures);
        store.state.next_attempt = 0;
        store.save().unwrap();
    }

    // 4. Permanent 400 count_limit WITH Cache-Control: no-store drops batch 1,
    //    adds its row counts (3) to dropped, resets failures & next_attempt to 0.
    assert!(
        client
            .schedule(|value| {
                nonce = value.into();
                Ok(())
            })
            .unwrap()
    );
    let (res, _) = run_upload(
        &nonce,
        "HTTP/1.1 400 Bad Request\r\nCache-Control: no-store\r\n",
        "{\"schema_version\":1,\"error\":{\"code\":\"count_limit\"}}",
    );
    assert_eq!(res, json!({"accepted": false}));
    {
        let store = Store::open(&client, false).unwrap().unwrap();
        assert!(store.state.batches.is_empty());
        assert_eq!(store.state.dropped, 3);
        assert_eq!(store.state.failures, 0);
        assert!(store.state.job.is_none());
        assert_eq!(store.state.next_attempt, 0);
        assert_eq!(store.state.open.len(), 1);
    }

    // 5. Next schedule immediately seals today's row and uploads it cleanly!
    assert!(
        client
            .schedule(|value| {
                nonce = value.into();
                Ok(())
            })
            .unwrap()
    );
    let mut worker = Worker::start(root.path(), &origin, &nonce);
    let (mut socket, headers, body) = request(&listener);
    assert!(headers.starts_with("POST /v1/event-batches "));
    let day2_batch: Value = serde_json::from_str(&body).unwrap();
    assert_eq!(day2_batch["rows"].as_array().unwrap().len(), 1);
    assert_eq!(day2_batch["rows"][0]["day"], today);
    assert_eq!(day2_batch["rows"][0]["count"], 2);
    let receipt = json!({
        "batch_id": day2_batch["batch_id"],
        "payload_sha256": hash(body.as_bytes()),
    })
    .to_string();
    write!(
        socket,
        "HTTP/1.1 200 OK\r\nCache-Control: no-store\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{receipt}",
        receipt.len()
    )
    .unwrap();
    drop(socket);
    assert_eq!(worker.finish(), json!({"accepted": true}));

    let status = client.status().unwrap();
    assert_eq!(status.queued_batches, 0);
    assert_eq!(status.open_dimensions, 0);
    assert_eq!(status.dropped, 3);
}

#[test]
fn deletion_keeps_credentials_on_generic_404_and_503_until_confirmed_tombstone_404() {
    let root = tempfile::tempdir().unwrap();
    let listener = TcpListener::bind("127.0.0.1:0").unwrap();
    let origin = format!("http://{}", listener.local_addr().unwrap());
    let client = Client::registered(&origin, root.path(), "ferriki", "1.0.0").unwrap();
    client.set_opt_in(true).unwrap();
    client.delete().unwrap();

    let initial_identity = Store::open(&client, false)
        .unwrap()
        .unwrap()
        .state
        .identity
        .clone()
        .unwrap();

    let run_delete = |status: u16, headers_block: &str, body: &str| {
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
            "HTTP/1.1 {status} Test\r\n{headers_block}Content-Length: {}\r\nConnection: close\r\n\r\n{body}",
            body.len()
        )
        .unwrap();
        drop(socket);
        worker.finish()
    };

    // Generic HTML 404, routing not_found 404, missing Cache-Control 404, and 503 must all
    // remain retryable and preserve the user's deletion credentials.
    for (idx, (status, headers_block, body)) in [
        (
            404u16,
            "Cache-Control: no-store\r\n",
            "<html>404 Not Found</html>",
        ),
        (
            404,
            "Cache-Control: no-store\r\n",
            "{\"schema_version\":1,\"error\":{\"code\":\"not_found\"}}",
        ),
        (
            404,
            "",
            "{\"schema_version\":1,\"error\":{\"code\":\"installation_not_found\"}}",
        ),
        (
            503,
            "Cache-Control: no-store\r\nRetry-After: 60\r\n",
            "{\"schema_version\":1,\"error\":{\"code\":\"service_unavailable\"}}",
        ),
    ]
    .into_iter()
    .enumerate()
    {
        assert_eq!(
            run_delete(status, headers_block, body),
            json!({"accepted": false})
        );
        {
            let store = Store::open(&client, false).unwrap().unwrap();
            assert!(store.state.deleting);
            assert_eq!(store.state.failures, (idx + 1) as u32);
            let kept = store.state.identity.as_ref().unwrap();
            assert_eq!(kept.id, initial_identity.id);
            assert_eq!(kept.token, initial_identity.token);
        }
        assert!(client.status().unwrap().deletion_pending);
    }

    // Contract-valid 404 installation_not_found with Cache-Control: no-store completes deletion.
    assert_eq!(
        run_delete(
            404,
            "Cache-Control: no-store\r\n",
            "{\"schema_version\":1,\"error\":{\"code\":\"installation_not_found\"}}"
        ),
        json!({"accepted": true})
    );
    {
        let store = Store::open(&client, false).unwrap().unwrap();
        assert!(!store.state.deleting);
        assert!(store.state.identity.is_none());
        assert_eq!(store.state.failures, 0);
    }
    assert!(!client.status().unwrap().deletion_pending);
}
