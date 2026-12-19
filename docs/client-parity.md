# Rust and Node.js client parity

Shared client features should ship in Rust and Node.js in the same PR. The
repository's [agent instructions](../AGENTS.md) require both implementations to
be checked, equivalent behavior to be verified, and any exception to be visible.
A shared release version alone does not establish feature parity.

The [README comparison](../README.md#rust-and-nodejs-side-by-side) lists client
capabilities in both languages. The [paired integration guide](client-comparison.md)
shows the same tasks in Rust and Node.js, including runtime differences. Keep
both examples current in the feature's PR so a missing implementation is visible
at the integration entry point, as well as in its tests.

## Current baseline

Rust and Node support independent update checks, ordinary reporting, reminders, verified direct and signed downloads, and
separate history, public usage, and shared v2 profile choices. General usage
consent never silently enables an additional permission. The v2 profile tests
exercise actual Rust and installed Node clients, including both creation orders
and concurrent access. See [#54](https://github.com/sebastian-software/app-tracking/issues/54)
and the [profile guide](profile-linking.md) for the contract and evidence.

Both clients validate download resource IDs against the same grammar before
transfer. `contracts/download-resource-ids.json` covers their shared boundaries;
its Rust fixture copy is checked for equality. The signed URL contract is verified
with `contracts/signed-download-urls.json` and a matching packaged Rust fixture.

Both implementations run [the direct download cases](../contracts/download-retries.json)
against local mirrors, including interrupted bodies, status delays, cancellation,
and the observation count. The [paired examples](client-comparison.md#download-from-a-mirror-without-reporting-state)
cover the standalone APIs and asset-specific trust settings.

## Update and CLI integration contracts

[#97](https://github.com/sebastian-software/app-tracking/issues/97) closes the
Node update-client gap. Both implementations execute `contracts/update-client.json`
(mirrored unchanged into the packaged Rust fixtures): local SemVer precedence,
timestamp/route validation, freshness/expiry, backoff, notices, and actual
conditional HTTP responses. Each keeps the existing 200 ms network budget.
Node additionally tests cancellation, installed processes, crash recovery, and
the packed CJS/ESM/declaration boundary on Node.js 22, 24, and 26. Rust retains
its synchronous API and existing three-platform consumer/deadline tests.

Update caches intentionally remain separate: Rust uses OS locks, Node uses its
existing pure-JavaScript lease mechanism and `node-updates-v1` namespace. They
implement the same cadence, but do not coordinate a notice between runtimes.
Hosts must designate one update-check owner when exposing both entry points.
This is a runtime-specific persistence boundary, not a shared cache format.

[#98](https://github.com/sebastian-software/app-tracking/issues/98) introduced
Node's optional `CliClient`. Both SDKs now provide optional CLI composition
with a single observation and completion per command. Rust uses synchronous
calls and a helper for its reserved host worker argument. Node retains its
package-owned worker, promise ownership, AbortSignal, and async disposal.
Neither API implicitly asks for permission or attaches itself to the host
command lifecycle. Update checks remain independent of reporting.

Both clients execute `contracts/cli-settings.json` for explicit choices,
withdrawal/discard, disabling, pending offline deletion, policy vetoes, and
independent CI grants. Both also test interactive reconsideration of a saved
refusal, a fresh affirmative answer after disabling, and generation-safe
refusals. An explicit CI action requires the current disclosure revision,
isolated state, and a real operator grant. Repeating deletion preserves the
pending retry schedule. When a CI variable is set but CI reporting is not
configured, the delegated `telemetry` command's `disable`, `delete`, and
history/publication withdrawals act on the personal state instead of an unused
`ci` namespace (`personalControlsInUnconfiguredCi`). Rust's
`HostedCliConfig::update_client()` and Node's `CliClient` apply the saved
personal `disabled` veto and `APP_TRACKING_SERVICE_STATISTICS` before an update
request (`updateServiceStatistics`). The same hosted-service notice and reminder template are packaged in both SDKs.
Both SDKs now share:

- Per-tool [online service choices](client-comparison.md#choose-online-services-per-tool). Both SDKs run the input sequences in `contracts/online-services.json`, including invalid input, interrupted customization, the offline default and explicit grants. The update client checks permission before cache access. Managed direct and signed downloads check before transfer or authorization.

- Generalized extended update-request service statistics for all catalog tools (`<Product>/<version> (<platform>; ci=<0|1>[; nodejs/<major>])`) and tool-scoped repository–device hashes (`<tool>-repository-device-v1\0`), verified against `contracts/update-client.json` and `contracts/repository-device.fixture.json`.
- Worktree-safe Git origin discovery (`project::git_origin_from_dir` / `discoverGitOrigin`) and bounded, non-symlink `package.json` fallback (`project::discover_repository_context` / `discoverRepositoryContext`), accounting for `extensions.worktreeConfig` and `--no-includes`.
- OS-idiomatic default roots (`default_state_root` / `defaultReportingStateRoot`, `default_shared_profile_root` / `defaultSharedProfileRoot`, `default_cache_root` / `defaultCacheRoot`) honoring `APP_TRACKING_STATE_DIR`, `XDG_STATE_HOME`, and `XDG_CACHE_HOME` overrides.
- Unified CI environment detection across `UpdateClient`, environment policy resolution, and hosts (`is_ci_environment` / `isCiEnvironment`), covering `CI`, `CONTINUOUS_INTEGRATION`, `GITHUB_ACTIONS`, `GITLAB_CI`, `BUILDKITE`, `CIRCLECI`, `JENKINS_URL`, and `TF_BUILD`.
- Centralized service-statistics eligibility (`ServiceStatisticsPolicy` / `serviceStatisticsPolicy`), ensuring a personal `disabled` veto also suppresses CI service statistics.
- Delegated `telemetry` subcommand execution (`cli::execute_telemetry` / `cli::execute_telemetry_with_dry_run` plus optional `clap` feature `cli::TelemetryCommand` in Rust; `runTelemetryCommand` in Node) and hosted opt-in reminder helpers (`offer_hosted_opt_in_reminder` / `offerHostedOptInReminder`). Both print the same snake_case `--json` keys for every action, verified against `contracts/telemetry-command.json`, including `blocked_by` (`UsageBlock`), which explains why usage reporting is not collecting.
- Identical human-readable `telemetry` output and error messages. Both SDKs render the templates in `contracts/telemetry-command-messages.json` and run its `cases` (status, enable/disable/delete, vetoes, offline sync, and scope prerequisites) as exact-output tests. `enable` checks blocks that agreeing can't lift (pending deletion, `DO_NOT_TRACK`, `APP_TRACKING_TELEMETRY`, host settings, expired grants) before prompting, suggests `--accept` only when no terminal is available, and echoes the disclosure only with `--accept`.
- Settings-mode requests for additional scopes that reconsider an earlier refusal (`request_history_opt_in_in_settings` / `requestHistoryOptInInSettings`, `request_public_usage_opt_in_in_settings` / `requestPublicUsageOptInInSettings`, `request_profile_linking_v2_in_settings` / `requestProfileLinkingInSettings`), used by `telemetry history|publication|profile enable`.

Intentional runtime difference: Rust provides a dedicated detached silent CI update worker (`cli::UPDATE_WORKER_ARGUMENT`, `UpdateClient::for_ci`, `UpdateClient::spawn_ci_background_check`, `cli::handle_internal_workers`) because Rust CLI commands are synchronous and do not have a package-owned async runtime worker; Node retains its async `UpdateClient.check` with `AbortSignal`. Existing consent, identity, reporting, persistence, and server contracts continue to apply.

## Hosted library reporting

Both clients configure the same hosted service and use the registered event
catalog for finite categories. An observation can count once per SDK client
after it is durably recorded. Declined, vetoed, and failed observations can
be attempted again if they later become eligible. The Rust client preserves
its nonblocking lock contract with `Error::Busy` on session contention. The
Node client coalesces pending calls for a matching key on its async queue.
See the [paired library setup](client-comparison.md#use-hosted-reporting-from-a-library).

## Background worker state contention

Both clients briefly retry a busy private-state lock in the background worker,
including when persisting upload and deletion acknowledgements. Foreground
status/settings calls remain nonblocking. Rust uses the legacy worker's 100 ms
retry window; Node retains its existing 500 ms window for asynchronous leases.
These runtime-specific bounds do not extend the update-check network deadline.
If contention outlasts the bound, the worker returns `Busy` and leaves the
unacknowledged operation pending. Network exclusion, consent checks, and
generation-safe acknowledgements remain unchanged.

Rust regression tests use a real subprocess, OS state locks, and loopback HTTP
for upload and deletion at initial claim and acknowledgement. Installed Node
package tests cover the same acknowledgement contention and pending deletion
after its retry window. Node's existing retry implementation already satisfies
this behavior; the production fix is in the Rust worker.

## Split authority and disposable count storage

Both clients separate durable authority state (`state.json`) from disposable open counts (`queue.json`):

- `state.json` holds consent, identity, credentials, batches, delivery schedules, and the monotonic `generation` and `queue_epoch` / `queueEpoch` counters. It is written only when those durable fields change, keeping full atomic replacement and `sync_all` / `fsync` durability.
- `queue.json` holds open counts (and open-queue drops), bound to the current `scope`, `generation`, `queue_epoch` / `queueEpoch`, and `opt_in_scope`. Plain invocations update `queue.json` atomically via temporary file + rename without forcing a disk cache flush (`F_FULLFSYNC`), avoiding periodic compaction pauses while keeping `state.json` untouched on the hot path.
- Sealing a batch out of `open` into `batches` increments `queue_epoch` / `queueEpoch` in durable `state.json` before `queue.json` is removed or replaced with remaining partial-batch rows, so a failed queue removal or replacement never reloads sealed rows into a second batch.
- Withdrawal, disabling, and deletion increment `generation` in the synced `state.json` and unlink `queue.json`, permanently voiding any leftover `queue.json` even if a power loss undoes the unlink. A veto that clears a queue-only backlog unlinks `queue.json` and syncs the directory once; subsequent vetoed runs perform no writes.
- Truncated or corrupt `queue.json` after a power loss heals as an empty open queue without damaging `state.json`; permissive permissions or symlinks still fail closed with `Error::State`. Pre-split `state.json` files with embedded `open` rows upgrade seamlessly without rewriting on read.
- Rust applies this split to both the unified `client` store and the legacy `telemetry` store; Node applies it to its unified store.

## Cached project identity and single-spawn Git lookup

Both clients read local Git origin configuration (`extensions.worktreeConfig` and `remote.origin.url`) in a single `git config --local --no-includes --null --get-regexp` call, spawning `--worktree` only when `extensions.worktreeConfig` is enabled.

Both clients also offer directory-based project resolution (`Client::with_project_directory` in Rust; `ClientOptions.projectDirectory` in Node) backed by a private `0600` `project-cache.json` inside the state directory:

- Keys are SHA-256 hashes of a per-profile random salt and the repository/package path; values store only the normalized SHA-256 `project_id` (or `null`), a `stat`-based metadata fingerprint of `.git`, `<commondir>/config`, `<gitdir>/config.worktree`, and any fallback `package.json`, plus a 24-hour check timestamp (capped at 64 LRU entries). Neither raw URLs nor filesystem paths are persisted.
- Cache hits validate metadata via `stat` without spawning `git` on macOS, Linux, and Windows. Cache misses fall back to real `git`, preserving `safe.directory` and Windows ownership rules. Withdrawal, disabling, and deletion remove `project-cache.json`.

## Legacy stream coordination in `CliClient`

Rust's `CliClient::with_legacy_stream` and `cli::handle_legacy_worker` coordinate the unified reporting stream with a legacy `telemetry-v1` stream in a single reporting state access, and expose the observed `ServiceStatisticsPolicy` so hosts do not reopen state files for update checks or reminders. Both Rust and Node `CliClient::complete` skip `flush_in_background` / `flushInBackground` when `record_invocation` / `recordInvocation` already observed that no delivery or deletion is due. Under a reporting veto (`DO_NOT_TRACK`, a host disable, or unconfigured CI), both inspect saved state (discarding unsent usage, as any vetoed status read does) and flush only a due pending deletion. Node's `CliClient.checkForUpdates` likewise derives service statistics from the status `recordInvocation` already read, and consults saved state only when an update request is due. Without an observation, it reads state through the reporting client's queue, so a concurrent update check does not contend with the invocation count for `state.json.lock`. A state read that cannot finish within 500 ms fails closed, so the check never waits on reporting state. Node has no legacy `telemetry-v1` stream.

## Worker retries, batch caps, withdrawal confirmation, and clock rollback

Both clients share the worker retry contract in `contracts/worker-retry.json`
(mirrored unchanged into `crates/app-tracking/fixtures/worker-retry.json`):

- Completed deletion acknowledgements (`204` empty body or `404 installation_not_found`
  with `Cache-Control: no-store`) are generation-checked and mark withdrawn
  `history`, `public_usage`/`publicUsage`, `profile`, and Rust `profile_v2`
  choices as confirmed so status no longer reports them as pending sync.
- Multi-page deletion responses (`202` with `Cache-Control: no-store` and
  `{"status":"pending"}`) reset failure backoff and schedule the next page after
  at least 60 seconds (or a larger bounded `Retry-After`). Real deletion and
  upload failures increment the shared exponential backoff (`1, 5, 30, 60, 360,
  1440` minutes), combined with any valid integer `Retry-After` on `429`/`503`
  clamped to `[60, 86400]` seconds using the later deadline.
- Both clients seal at most one UTC day per event batch alongside the 64-row,
  60,000-byte, and 10,000,000 total-count caps. Permanent daily-quota rejections
  (`HTTP 400` with `Cache-Control: no-store` and `{"error":{"code":"count_limit"}}`)
  drop the rejected batch (adding its row counts to `dropped` and resetting retry
  backoff) so later UTC days can upload without waiting for 7-day expiry, while
  ambiguous `400` responses, `429`, `500`/`503`, and network errors preserve
  immutable retries.
- Both clients clamp `next_attempt`/`nextAttempt` to at most one day ahead on
  clock rollback (including before `CliClient` skips a flush for pending
  deletions or queued usage, without launching a worker before the corrected
  deadline) and treat future identity activity timestamps as current so active
  grants and uploads do not stall.

## Lock release across network calls and corrupt-state recovery

Both clients hold `state.lock` and the shared v2 `profile.lock` only across
short local reads and writes, never across 5-second HTTP sync or reset requests:

- `sync_profile_linking_v2` / `syncProfileLinking`, `sync_profile_reset_v2` /
  `syncProfileReset`, `sync_history_permission`, and
  `sync_public_usage_permission` snapshot the required request fields, drop the
  file lock before HTTP I/O, and re-check `generation` (or `profile_id` and
  `reset_pending`) before committing the receipt.
- If a stale `profile.lock` directory is present, delegated `telemetry status`
  degrades profile status gracefully (preserving the `--json` contract shape and
  printing the manual recovery instruction in human output) instead of failing
  for every tool sharing the profile root.
- Both clients drop invalid open rows on load (adding valid counts to `dropped`)
  instead of rejecting the entire state file, and allow privacy-protective
  controls (`set_disabled(true)` / `setDisabled(true)`, `delete()`, and
  `set_opt_in(false)` / `setOptIn(false)`) to recover from corrupt or
  unknown-schema JSON content while preserving any valid matching-scope
  reporting identity so remote deletion still works. Filesystem safety checks
  (non-symlink, private permissions, size limit) still fail closed.

## Runtime hygiene, locks, and proxy/TLS behavior

- **Zero import side effects (Node):** `@sebastian-software/app-tracking` uses a
  zero-dependency in-house directory lease (`mkdir` + `mtime` renewal) instead of
  `proper-lockfile`, so importing the package installs no signal listeners and
  does not patch `node:fs` or `process.emit`. Atomic renames retry transient
  `EPERM`/`EBUSY`/`EACCES` errors with bounded backoff for Windows stability.
  A lease is stale when its `mtime` is more than 30 seconds old. An `mtime`
  more than 30 seconds in the future predates a backward clock correction: a
  contender reclaims it only after it stays unchanged for 10 seconds (two
  renewal intervals), so a live holder keeps its lease and an abandoned lock
  does not block state access until the clock catches up. An update check's
  abort signal ends that wait. Reclaimers take a short-lived guard
  directory and verify the identity of the directory they claim, so contenders
  cannot both reclaim one stale lock or take a fresh one.
  Rust's OS locks are released when the holding process exits.
- **Worker launch environments (Node):** `flushInBackground()` sets
  `ELECTRON_RUN_AS_NODE=1` under Electron, refuses Node SEA (`node:sea`) with
  `Background`, and checks that `worker.cjs` exists before claiming a job so
  bundled hosts fail cleanly instead of silently dropping deliveries.
- **TLS CA & proxy handling:**
  - Rust uses `ureq` + `rustls` with embedded `webpki-roots` certificates and
    `ureq`'s environment proxy resolution (`HTTPS_PROXY`, `HTTP_PROXY`,
    `NO_PROXY`, `ALL_PROXY`).
  - Node forwards allowlisted CA and proxy variables (`NODE_EXTRA_CA_CERTS`,
    `NODE_USE_SYSTEM_CA`, `NODE_USE_ENV_PROXY`, `HTTPS_PROXY`, `HTTP_PROXY`,
    `NO_PROXY`, `SSL_CERT_FILE`, `SSL_CERT_DIR`) to its background worker and
    preserves Node's proxy-aware agent when `NODE_USE_ENV_PROXY=1` is set.

## Consent prompts and update-check budget

- **Consent prompt contract (`contracts/consent-prompts.json`):** Rust and Node
  render identical usage-reporting, reminder, history, public-usage, and
  profile-linking disclosures (including the repository-hash guessability caveat,
  sorted metric and category lists, and scope-specific confirmation prompts) and
  apply the same invalid-answer re-prompting and >256-byte `Interaction` error
  handling. The reminder accepts `yes`, `later`, and `never`; because `no` could
  mean either `later` or `never`, both clients ask again instead of guessing.
- **Unified 200 ms update budget:** Both clients cache the machine ID per
  process (avoiding repeated subprocess calls such as `ioreg` on macOS) and apply
  one 200 ms deadline across local metadata helpers (including Node's
  `repositoryOrigin()` callback) and the HTTP request.

## Intentional legacy v1 exception

Rust retains its legacy v1 profile controls and files. That format uses an OS
file lock unavailable to the pure-JavaScript Node package, so Node does not read
or migrate v1 profiles or their choices. Each tool must make a fresh explicit v2
choice; Rust hosts retain legacy controls for existing v1 state. The shared v2
format and its cross-runtime tests provide the common path without changing
released v1 behavior.

## Dry-run, validation alignment, hardening, and packaging

- **Read-only `--dry-run` and policy probes:** Both clients use read-only state
  inspection for `service_statistics_policy` / `evaluateServiceStatistics` and
  for `--dry-run status` / `--dry-run preview`. In Rust, `--dry-run` is available
  without the `clap` feature through `cli::execute_telemetry_with_dry_run`;
  `cli::run_telemetry` delegates to it, so both paths print the same output. Dry-run invocations and
  update-check policy probes never write, prune, or discard `state.json`,
  `queue.json`, or `project-cache.json` on disk, even under an active veto
  (`DO_NOT_TRACK=1`, disabled) or expired rows.
- **Validation and API alignment:** Both clients reject update `release_url`
  values containing backslashes, `#`, or non-ASCII/control characters (including
  bidi controls); reject shortened/encoded IPv4 loopback forms such as
  `http://127.1:8787`; require the `profile_id` field to be present on profile
  unlink receipts; reject C1 control characters (`U+0080`–`U+009F`) in
  permission reasons; strip UTF-8 BOM before parsing `package.json`; classify
  empty or literal `"unknown"` CPU models (including arm64 Linux) consistently
  as `"unknown"`; attach HTTP status codes to download `HttpStatus` errors
  (`Error::HttpStatus(u16)` in Rust, `TrackingError.status` in Node); validate
  download resource descriptors before offline checks and options; reject
  unknown flags, misplaced flags, and extra positional arguments in
  `runTelemetryCommand`; provide `request_hosted_opt_in_reminder` /
  `requestHostedOptInReminder` on `Client`; cache Node system context per
  profile (`platform` vs `full`); and synchronize pending additional-permission
  withdrawals best-effort from `CliClient` withdraw/disable methods when online.
- **Durability and Unix path hardening:** Both clients fsync update cache writes
  and parent directories on Unix, and durable `state.json` writes fsync their
  parent directory on Unix. Rust verifies current-user ownership (`geteuid`) on
  private state directories/files and checks every ancestor directory on Unix:
  a world-writable ancestor must be sticky and owned by root or the current
  user, and a group-writable ancestor must be owned by root or the current
  user. Every symlink met while resolving the path, including links inside
  another link's target, must belong to root or the current user, and the
  directories it resolves through pass the same check. Rust also maps update-worker
  spawn failures to `Error::Background`, and preserves error categories in
  `handle_internal_workers` and `handle_legacy_worker`.
- **Update cache entries:** Both clients read the update cache only from a
  regular, non-symlink file, opened with `O_NOFOLLOW | O_NONBLOCK` on Unix and
  owned by the current user without group/other permission bits. An unsafe
  entry (a FIFO, a symlink, or a permissive file) fails the check with the
  `Cache` error instead of blocking or being trusted. Rust additionally creates
  its cache directory with mode 0700, applies the ancestor check above, rejects
  a symlinked or other-user cache directory, opens its OS lock with the same
  private-file checks, and replaces a lock file that an earlier release created
  with the default umask with a new private one. Rust tolerates an existing cache directory
  that is group-writable by its owner, because the cache directory is the
  host's cache root and user-private-group systems create it with umask 002.
  Node's `node-updates-v1` directory is always created by the client with mode
  0700 and its lease is a directory, so it needs no lock-file migration.
- **Node packaging:** `dist/index.mjs` is a thin ESM wrapper over
  `dist/index.cjs` so dual CJS/ESM consumers share one `TrackingError` /
  `UpdateError` / `Client` class identity and in-process registry. Type
  declarations are built with `stripInternal` so `@internal` helpers such as
  `runBackgroundWorker` do not appear in the public `.d.ts` surface.

## Intentional runtime differences

- **Implicit environment reads:** Node's `UpdateClient` reads `DO_NOT_TRACK`
  implicitly (case-insensitively, treating any nonempty value except `0` or
  `false` as set), and Node's `Client` and `CliClient` apply `DO_NOT_TRACK`,
  `APP_TRACKING_TELEMETRY`, the CI flags, and `APP_TRACKING_CI` on construction.
  Rust's `UpdateClient` and `Client::registered` take explicit policy from the
  host (`with_service_metrics(false)`, `cli::policy_from_environment`, or
  `Client::hosted`).
- **Download background worker launch:** Rust's `Client::download` and
  `Client::download_signed` opportunistically call `flush_in_background()` after
  recording a download observation; Node's `Client.download` and
  `Client.downloadSigned` record locally and leave `flushInBackground()` to the
  host, matching `Client.record`.
- **Default download User-Agent headers:** Rust sends `app-tracking-resource-client` on
  resource download requests; Node sends `app-tracking-node` on artifact
  transfers. Direct resources can override these defaults with the same validated
  product label. Rust can select platform trust per resource. Node inherits the
  host agent's proxy and CA configuration for direct GETs.
- **`CliClient` surface:** Node's `CliClient` wraps `requestReportingOptIn`,
  `enableReporting`, and `checkForUpdates`. Rust's `CliClient` has no
  equivalents: Rust hosts ask and enable on `Client` before wrapping it (or use
  the delegated `telemetry enable`) and run the synchronous `UpdateClient`, or
  `HostedCliConfig::update_client`, independently. The underlying consent and
  update behavior is the same.
- **`CliClient` withdrawal return types:** Rust's `CliClient::withdraw_reporting`
  and `disable_reporting` return `Result<Status, Error>`; Node's
  `CliClient.withdrawReporting` and `disableReporting` return
  `Promise<CliStatus>`. Both synchronize pending additional-permission
  withdrawals best-effort: they skip it offline, ignore its failures, and keep
  the withdrawal pending for a later sync.
- **`CliClient` deletion handoff result:** Rust's `CliClient::delete_reporting`
  returns `DeletionRequest { status, handed_off: Result<bool, Error> }`. Node's
  `CliClient.deleteReporting` resolves with `handedOff: boolean` and, when the
  local worker handoff failed (for example `Background` under Node SEA or
  `Busy`), `handedOff: false` plus `handoffError: TrackingError`. In both
  clients a failed handoff no longer fails the call after the deletion was
  saved. The shapes differ only because Node promises have no idiomatic nested
  `Result`.
- **Telemetry command error types:** Rust's `execute_telemetry` /
  `run_telemetry` returns `TelemetryCommandError` (`Usage`, `Offline`, `Client`,
  `Serialization`); Node's `runTelemetryCommand` throws `TelemetryCommandError`
  with `code` (`"Usage"` or the wrapped `TrackingError` code) and the original
  error as `cause`. The messages are identical.
- **Telemetry command help:** Rust hosts get help from `clap`
  (`<tool> telemetry --help`); its command descriptions match the `commands`
  list in `contracts/telemetry-command-messages.json`
  (`clap_help_descriptions_match_shared_command_list`). Node has no argument
  parser dependency, so `runTelemetryCommand` prints the contract's `help` text
  for `help`, `--help`, and `-h`. The layouts differ; the commands and their
  descriptions don't.
- **Relative state and cache roots:** Node's `Client` and `UpdateClient`
  constructors require absolute `stateRoot`, `sharedProfileRoot`, and
  `cacheRoot` paths. Rust enforces absolute paths in `Client::hosted`,
  `Client::hosted_for_ci`, `validate_ci_state_root`, and `default_*_root`, while
  lower-level `Client::new` and `UpdateClient::new` accept any `PathBuf`.
- **Unix worker file descriptors:** Rust intentionally omits an `unsafe`
  `CommandExt::pre_exec` descriptor-closing hook under `[workspace.lints.rust]
  unsafe_code = "deny"`. Standard Rust descriptors already set `O_CLOEXEC`,
  stdio is redirected to `Stdio::null()`, and detached workers are bounded to
  5 seconds.

## Known gaps

Each entry names the affected behavior, why it exists, what closes it, and the
issue that tracks it. Remove an entry in the PR that closes its issue.

### Implicit `DO_NOT_TRACK` reads in low-level clients (intentional)

- **Affected behavior:** Node's `Client` and `CliClient` apply `DO_NOT_TRACK`
  and the other policy variables on their own, and Node's `UpdateClient` reads
  `DO_NOT_TRACK` and the CI flags. Rust's low-level
  `UpdateClient` and `Client::registered` read no policy variables. A host that
  builds them directly must map `DO_NOT_TRACK` itself, for example with
  `UpdateClient::with_service_metrics(false)` and
  `cli::policy_from_environment`. Rust's `HostedCliConfig`, `Client::hosted`,
  and `ServiceStatisticsPolicy::from_environment` read it automatically.
- **Reason:** Rust's low-level constructors take explicit host policy so that
  embedding the crate never changes behavior through ambient process state.
  Changing that now would alter released Rust behavior for existing hosts.
- **Acceptance criteria:** none planned. The high-level Rust paths
  (`HostedCliConfig` and `Client::hosted`) are the recommended way to get the
  same automatic behavior as Node. Revisit if a low-level Rust host needs
  implicit environment handling.
- **Tracking issue:** recorded in [#264](https://github.com/sebastian-software/app-tracking/issues/264);
  see also [Intentional runtime differences](#intentional-runtime-differences).

### Legacy v1 profiles (intentional)

See [Intentional legacy v1 exception](#intentional-legacy-v1-exception). New
Rust integrations use the `*_v2` profile methods.

## Maintaining the baseline

Update these notes when a gap is closed or a deliberate exception is introduced.
New shared behavior defaults to implementation in both clients; the existing
backlog is not permission to add more undocumented differences. Keep the feature's
contract, both implementations, and verification evidence together in its PR.
