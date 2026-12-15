use super::{Client, Collection, Error, Store, hash, now, random, state::Job};
use serde::Deserialize;
use std::time::{Duration, Instant};

/// Reserved first CLI argument passed when spawning the detached event-batch worker.
pub const BACKGROUND_WORKER_ARGUMENT: &str = "--app-tracking-events-worker-v1";

const BACKOFF_SECONDS: [u64; 6] = [60, 300, 1800, 3600, 21600, 86400];
const MIN_RETRY_AFTER_SECONDS: u64 = 60;
const MAX_RETRY_AFTER_SECONDS: u64 = 86_400;
const DAY_MS: u64 = 86_400_000;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(super) enum DeletionOutcome {
    Complete,
    Pending { retry_after_ms: Option<u64> },
    Failed { retry_after_ms: Option<u64> },
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(super) enum UploadOutcome {
    Accepted,
    DropBatch,
    Retry { retry_after_ms: Option<u64> },
}

pub(super) fn parse_retry_after_ms(status: u16, header: Option<&str>) -> Option<u64> {
    if !matches!(status, 202 | 429 | 503) {
        return None;
    }
    let trimmed = header?.trim();
    if trimmed.is_empty() || !trimmed.bytes().all(|b| b.is_ascii_digit()) {
        return None;
    }
    let seconds = trimmed
        .parse::<u64>()
        .unwrap_or(MAX_RETRY_AFTER_SECONDS)
        .clamp(MIN_RETRY_AFTER_SECONDS, MAX_RETRY_AFTER_SECONDS);
    Some(seconds.saturating_mul(1000))
}

pub(super) fn classify_deletion_response(
    status: u16,
    cache_control: Option<&str>,
    retry_after: Option<&str>,
    body: &str,
) -> DeletionOutcome {
    let retry_after_ms = parse_retry_after_ms(status, retry_after);
    if cache_control != Some("no-store") {
        return DeletionOutcome::Failed { retry_after_ms };
    }
    match status {
        204 if body.is_empty() => DeletionOutcome::Complete,
        404 => {
            if serde_json::from_str::<serde_json::Value>(body)
                .ok()
                .is_some_and(|value| value["error"]["code"] == "installation_not_found")
            {
                DeletionOutcome::Complete
            } else {
                DeletionOutcome::Failed { retry_after_ms }
            }
        }
        202 => {
            if serde_json::from_str::<serde_json::Value>(body)
                .ok()
                .is_some_and(|value| value["status"] == "pending")
            {
                DeletionOutcome::Pending { retry_after_ms }
            } else {
                DeletionOutcome::Failed { retry_after_ms }
            }
        }
        _ => DeletionOutcome::Failed { retry_after_ms },
    }
}

pub(super) fn classify_upload_response(
    status: Option<u16>,
    cache_control: Option<&str>,
    retry_after: Option<&str>,
    body: &str,
    batch_id: &str,
    payload_sha256: &str,
) -> UploadOutcome {
    let Some(status) = status else {
        return UploadOutcome::Retry {
            retry_after_ms: None,
        };
    };
    let retry_after_ms = parse_retry_after_ms(status, retry_after);
    if cache_control != Some("no-store") {
        return UploadOutcome::Retry { retry_after_ms };
    }
    match status {
        200 => {
            if serde_json::from_str::<Receipt>(body)
                .ok()
                .is_some_and(|r| r.batch_id == batch_id && r.payload_sha256 == payload_sha256)
            {
                UploadOutcome::Accepted
            } else {
                UploadOutcome::Retry { retry_after_ms }
            }
        }
        400 => {
            if serde_json::from_str::<serde_json::Value>(body)
                .ok()
                .is_some_and(|value| value["error"]["code"] == "count_limit")
            {
                UploadOutcome::DropBatch
            } else {
                UploadOutcome::Retry { retry_after_ms }
            }
        }
        _ => UploadOutcome::Retry { retry_after_ms },
    }
}

fn batch_row_count(body: &str) -> u64 {
    serde_json::from_str::<serde_json::Value>(body)
        .ok()
        .and_then(|value| value.get("rows")?.as_array().cloned())
        .map(|rows| {
            rows.iter()
                .filter_map(|row| row.get("count").and_then(serde_json::Value::as_u64))
                .fold(0u64, u64::saturating_add)
        })
        .unwrap_or(0)
}

pub(super) fn apply_failure_delay(
    failures: &mut u32,
    timestamp: u64,
    retry_after_ms: Option<u64>,
) -> u64 {
    *failures = failures.saturating_add(1);
    let backoff_ms = BACKOFF_SECONDS[failures.saturating_sub(1).min(5) as usize] * 1000;
    let delay_ms = retry_after_ms.map_or(backoff_ms, |ra| backoff_ms.max(ra));
    timestamp.saturating_add(delay_ms)
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Receipt {
    batch_id: String,
    payload_sha256: String,
}

#[cfg(test)]
mod tests;

// Only the worker waits for brief foreground state writes. Scheduling and
// foreground controls keep their nonblocking state/network-lock behavior.
fn claim_store(client: &Client) -> Result<Option<Store>, Error> {
    let deadline = Instant::now() + Duration::from_millis(100);
    loop {
        match Store::open(client, false) {
            Err(Error::Busy) if Instant::now() < deadline => {
                std::thread::sleep(Duration::from_millis(5));
            }
            result => return result,
        }
    }
}

impl Client {
    /// Persist a bounded delivery claim and launch this executable once. Hosts
    /// intercept BACKGROUND_WORKER_ARGUMENT before parsing ordinary arguments.
    /// No network or child wait occurs in the calling process.
    pub fn flush_in_background(&self) -> Result<bool, Error> {
        self.schedule(|nonce| {
            crate::telemetry::background::spawn_worker(nonce, BACKGROUND_WORKER_ARGUMENT)
                .map_err(|_| Error::Background)
        })
    }

    pub(super) fn schedule(
        &self,
        launch: impl FnOnce(&str) -> Result<(), Error>,
    ) -> Result<bool, Error> {
        if self.policy.offline {
            return Ok(false);
        }
        let Some(mut store) = Store::open(self, false)? else {
            return Ok(false);
        };
        let network = store.network_guard()?;
        let timestamp = now()?;
        store.state.prune(timestamp / DAY_MS);
        if store.state.next_attempt > timestamp.saturating_add(DAY_MS) {
            store.state.next_attempt = timestamp.saturating_add(DAY_MS);
        }
        if timestamp < store.state.next_attempt {
            store.save()?;
            return Ok(false);
        }
        if store.state.deleting {
            let nonce = random()?;
            store.state.job = Some(Job {
                nonce: nonce.clone(),
                generation: store.state.generation,
                created: timestamp,
                batch: "delete".into(),
            });
            store.state.next_attempt = timestamp.saturating_add(60_000);
            store.save()?;
            drop(network);
            drop(store);
            launch(&nonce)?;
            return Ok(true);
        }
        if self.veto() || store.state.disabled {
            store.state.clear();
            store.save()?;
            return Ok(false);
        }
        if !self.allowed(&store.state, Collection::OptIn) {
            store.state.retain(Collection::OptOut);
        }
        if store.state.batches.is_empty() {
            store.state.close(self)?;
        }
        let Some(batch) = store.state.batches.first() else {
            store.save()?;
            return Ok(false);
        };
        let nonce = random()?;
        store.state.job = Some(Job {
            nonce: nonce.clone(),
            generation: store.state.generation,
            created: timestamp,
            batch: batch.id.clone(),
        });
        store.state.next_attempt = timestamp.saturating_add(60_000);
        store.save()?;
        drop(network);
        drop(store);
        launch(&nonce)?;
        Ok(true)
    }

    /// Consume one authenticated local handoff. Duplicate/stale workers make no
    /// request; the worker rechecks the persisted choice before network I/O.
    pub fn run_background_worker(&self, nonce: &str) -> Result<bool, Error> {
        if self.deliver_deletion(nonce)? {
            return Ok(true);
        }
        self.deliver_with_outcome(nonce, |body, batch_id, payload_sha256, token| {
            let agent: ureq::Agent = crate::wire::http_config()
                .timeout_global(Some(Duration::from_secs(5)))
                .max_redirects(0)
                .max_response_header_size(16_384)
                .http_status_as_error(false)
                .user_agent("app-tracking-events-client")
                .build()
                .into();
            let mut request = agent
                .post(format!("{}/v1/event-batches", self.origin))
                .header("Content-Type", "application/json")
                .header("Accept", "application/json");
            if let Some(token) = token {
                request = request.header("Authorization", format!("Bearer {token}"));
            }
            let Ok(mut response) = request.send(body.as_bytes()) else {
                return UploadOutcome::Retry {
                    retry_after_ms: None,
                };
            };
            let status = response.status().as_u16();
            let cache_control = response
                .headers()
                .get("cache-control")
                .and_then(|v| v.to_str().ok())
                .map(str::to_owned);
            let retry_after = response
                .headers()
                .get("retry-after")
                .and_then(|v| v.to_str().ok())
                .map(str::to_owned);
            let text = if matches!(status, 200 | 400) {
                response
                    .body_mut()
                    .with_config()
                    .limit(2048)
                    .read_to_string()
                    .ok()
            } else {
                Some(String::new())
            };
            match text {
                Some(text) => classify_upload_response(
                    Some(status),
                    cache_control.as_deref(),
                    retry_after.as_deref(),
                    &text,
                    batch_id,
                    payload_sha256,
                ),
                None => UploadOutcome::Retry {
                    retry_after_ms: parse_retry_after_ms(status, retry_after.as_deref()),
                },
            }
        })
    }

    fn deliver_deletion(&self, nonce: &str) -> Result<bool, Error> {
        if self.policy.offline {
            return Ok(false);
        }
        let Some(mut store) = claim_store(self)? else {
            return Ok(false);
        };
        let _network = store.network_guard()?;
        let Some(job) = &store.state.job else {
            return Ok(false);
        };
        if job.nonce != nonce || job.batch != "delete" {
            return Ok(false);
        }
        let timestamp = now()?;
        let generation = job.generation;
        let valid = generation == store.state.generation
            && timestamp >= job.created
            && timestamp - job.created <= 30_000
            && store.state.deleting;
        store.state.job = None;
        store.save()?;
        if !valid {
            return Ok(false);
        }
        let identity = store.state.identity.as_ref().ok_or(Error::State)?.clone();
        drop(store);
        let agent: ureq::Agent = crate::wire::http_config()
            .timeout_global(Some(Duration::from_secs(5)))
            .max_redirects(0)
            .max_response_header_size(16_384)
            .http_status_as_error(false)
            .build()
            .into();
        let response = agent
            .delete(format!(
                "{}/v1/event-installations/{}",
                self.origin, identity.id
            ))
            .header("Authorization", format!("Bearer {}", identity.token))
            .header("App-Tracking-Tool", &self.tool)
            .call();
        let outcome = match response {
            Ok(mut r) => {
                let status = r.status().as_u16();
                let cache_control = r
                    .headers()
                    .get("cache-control")
                    .and_then(|value| value.to_str().ok())
                    .map(str::to_owned);
                let retry_after = r
                    .headers()
                    .get("retry-after")
                    .and_then(|value| value.to_str().ok())
                    .map(str::to_owned);
                let limit = if status == 204 { 1 } else { 2048 };
                let body = r
                    .body_mut()
                    .with_config()
                    .limit(limit)
                    .read_to_string()
                    .ok();
                match body {
                    Some(text) => classify_deletion_response(
                        status,
                        cache_control.as_deref(),
                        retry_after.as_deref(),
                        &text,
                    ),
                    None => DeletionOutcome::Failed {
                        retry_after_ms: parse_retry_after_ms(status, retry_after.as_deref()),
                    },
                }
            }
            Err(_) => DeletionOutcome::Failed {
                retry_after_ms: None,
            },
        };
        let mut store = claim_store(self)?.ok_or(Error::State)?;
        if store.state.generation == generation {
            match outcome {
                DeletionOutcome::Complete => {
                    store.state.identity = None;
                    store.state.deleting = false;
                    store.state.failures = 0;
                    if let Some(profile) = &mut store.state.profile {
                        profile.enabled = false;
                        profile.profile_id = None;
                        profile.confirmed = true;
                    }
                    if let Some(profile) = &mut store.state.profile_v2 {
                        profile.enabled = false;
                        profile.profile_id = None;
                        profile.confirmed = true;
                    }
                    if let Some(public) = &mut store.state.public_usage {
                        public.enabled = false;
                        public.confirmed = true;
                    }
                    if let Some(history) = &mut store.state.history {
                        history.enabled = false;
                        history.confirmed = true;
                    }
                    let delay = if store.state.batches.is_empty() && store.state.open.is_empty() {
                        DAY_MS
                    } else {
                        60_000
                    };
                    store.state.next_attempt = timestamp.saturating_add(delay);
                }
                DeletionOutcome::Pending { retry_after_ms } => {
                    store.state.failures = 0;
                    store.state.next_attempt =
                        timestamp.saturating_add(retry_after_ms.unwrap_or(60_000).max(60_000));
                }
                DeletionOutcome::Failed { retry_after_ms } => {
                    store.state.next_attempt =
                        apply_failure_delay(&mut store.state.failures, timestamp, retry_after_ms);
                }
            }
            store.save()?;
        }
        Ok(matches!(outcome, DeletionOutcome::Complete))
    }

    #[cfg(test)]
    pub(super) fn deliver(
        &self,
        nonce: &str,
        send: impl FnOnce(&str, Option<&str>) -> Option<String>,
    ) -> Result<bool, Error> {
        self.deliver_with_outcome(nonce, |body, batch_id, payload_sha256, token| {
            match send(body, token) {
                Some(text) => classify_upload_response(
                    Some(200),
                    Some("no-store"),
                    None,
                    &text,
                    batch_id,
                    payload_sha256,
                ),
                None => UploadOutcome::Retry {
                    retry_after_ms: None,
                },
            }
        })
    }

    fn deliver_with_outcome(
        &self,
        nonce: &str,
        send: impl FnOnce(&str, &str, &str, Option<&str>) -> UploadOutcome,
    ) -> Result<bool, Error> {
        if nonce.len() != 64
            || !nonce
                .bytes()
                .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
        {
            return Err(Error::Configuration);
        }
        let Some(mut store) = claim_store(self)? else {
            return Ok(false);
        };
        let network = store.network_guard()?;
        let Some(job) = store.state.job.as_ref() else {
            return Ok(false);
        };
        if job.nonce != nonce {
            return Ok(false);
        }
        let timestamp = now()?;
        let generation = job.generation;
        let batch_id = job.batch.clone();
        let valid = generation == store.state.generation
            && timestamp >= job.created
            && timestamp - job.created <= 30_000;
        store.state.job = None;
        store.save()?;
        if !valid || self.veto() || self.policy.offline || store.state.disabled {
            return Ok(false);
        }
        let Some(batch) = store
            .state
            .batches
            .iter()
            .find(|b| b.id == batch_id)
            .cloned()
        else {
            return Ok(false);
        };
        if !self.allowed(&store.state, batch.collection) {
            return Ok(false);
        }
        let token = if batch.collection == Collection::OptIn {
            Some(
                store
                    .state
                    .identity
                    .as_ref()
                    .ok_or(Error::State)?
                    .token
                    .clone(),
            )
        } else {
            None
        };
        drop(store);
        // Keep the network lock through acknowledgement. Controls cannot report
        // a completed withdrawal while this request is still able to start.
        let payload_sha256 = hash(batch.body.as_bytes());
        let outcome = send(&batch.body, &batch.id, &payload_sha256, token.as_deref());
        let mut store = claim_store(self)?.ok_or(Error::State)?;
        if store.state.generation == generation {
            match outcome {
                UploadOutcome::Accepted => {
                    if batch.collection == Collection::OptIn
                        && let Some(identity) = &mut store.state.identity
                    {
                        identity.last_accepted_at = timestamp;
                    }
                    store.state.batches.retain(|b| b.id != batch_id);
                    store.state.failures = 0;
                    let delay = if store.state.batches.is_empty() && store.state.open.is_empty() {
                        DAY_MS
                    } else {
                        60_000
                    };
                    store.state.next_attempt = timestamp.saturating_add(delay);
                }
                UploadOutcome::DropBatch => {
                    if store
                        .state
                        .batches
                        .first()
                        .is_some_and(|b| b.id == batch_id)
                    {
                        let dropped_batch = store.state.batches.remove(0);
                        store.state.dropped = store
                            .state
                            .dropped
                            .saturating_add(batch_row_count(&dropped_batch.body));
                        store.state.failures = 0;
                        store.state.job = None;
                        store.state.next_attempt = 0;
                    }
                }
                UploadOutcome::Retry { retry_after_ms } => {
                    store.state.next_attempt =
                        apply_failure_delay(&mut store.state.failures, timestamp, retry_after_ms);
                }
            }
            store.save()?;
        }
        drop(network);
        Ok(matches!(outcome, UploadOutcome::Accepted))
    }
}
