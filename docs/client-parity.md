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

- Generalized extended update-request service statistics for all catalog tools (`<Product>/<version> (<platform>; ci=<0|1>[; nodejs/<major>])`) and tool-scoped repository–device hashes (`<tool>-repository-device-v1\0`), verified against `contracts/update-client.json` and `contracts/repository-device.fixture.json`.
- Worktree-safe Git origin discovery (`project::git_origin_from_dir` / `discoverGitOrigin`) and bounded, non-symlink `package.json` fallback (`project::discover_repository_context` / `discoverRepositoryContext`), accounting for `extensions.worktreeConfig` and never following includes. See [Git origin lookup](#git-origin-lookup).
- OS-idiomatic default roots (`default_state_root` / `defaultReportingStateRoot`, `default_shared_profile_root` / `defaultSharedProfileRoot`, `default_cache_root` / `defaultCacheRoot`) honoring `APP_TRACKING_STATE_DIR`, `XDG_STATE_HOME`, and `XDG_CACHE_HOME` overrides.
- Unified CI environment detection across `UpdateClient`, environment policy resolution, and hosts (`is_ci_environment` / `isCiEnvironment`), covering `CI`, `CONTINUOUS_INTEGRATION`, `GITHUB_ACTIONS`, `GITLAB_CI`, `BUILDKITE`, `CIRCLECI`, `JENKINS_URL`, and `TF_BUILD`.
- Centralized service-statistics eligibility (`ServiceStatisticsPolicy` / `serviceStatisticsPolicy`), ensuring a personal `disabled` veto also suppresses CI service statistics.
- Delegated `telemetry` subcommand execution (`cli::execute_telemetry` plus optional `clap` feature `cli::TelemetryCommand` in Rust; `runTelemetryCommand` in Node) and hosted opt-in reminder helpers (`offer_hosted_opt_in_reminder` / `offerHostedOptInReminder`). Both print the same snake_case `--json` keys for every action, verified against `contracts/telemetry-command.json`.

Intentional runtime difference: Rust provides a dedicated detached silent CI update worker (`cli::UPDATE_WORKER_ARGUMENT`, `UpdateClient::for_ci`, `UpdateClient::spawn_ci_background_check`, `cli::handle_internal_workers`) because Rust CLI commands are synchronous and do not have a package-owned async runtime worker; Node retains its async `UpdateClient.check` with `AbortSignal`. Existing consent, identity, reporting, persistence, and server contracts continue to apply.

## Git origin lookup

Outside Windows, both clients read the checkout's own configuration files
instead of starting Git. They answer what `git config --local --no-includes`
(and `--worktree` when `extensions.worktreeConfig` is on) answers: the raw
`remote.origin.url`, with no includes, URL rewrites, global or system
configuration, and no `GIT_*` environment variables. A `.git` file and
`commondir` are followed, so linked worktrees and separate Git directories
resolve to the shared `config`. Both parsers follow Git's own state machine
and execute `contracts/git-config-origin.json` (mirrored unchanged into the
packaged Rust fixtures). Each client also builds every fixture as a real
repository and checks that the installed Git gives the same answer.

The lookup is `Unavailable` / `undefined` when Git would not answer either:
several origins, an empty one, a file Git cannot parse, a repository format
version above 1, or a `.git` that is not a repository. It is deliberately
stricter than Git in these cases:

- The checkout, the Git directory, the common directory, and each file read
  must belong to the effective user (under `sudo`, to root or the calling
  user). This stands in for Git's dubious-ownership refusal. `safe.directory`
  is not consulted, so a foreign repository the user marked as safe stays
  unavailable.
- Configuration and pointer files are opened without following a symlink and
  without blocking, must be regular files, and are bounded to 1 MiB.
- `extensions.worktreeConfig` and `core.repositoryformatversion` accept Git's
  boolean words and plain decimal integers only, not octal, hexadecimal, or
  unit-suffixed ones.
- A NUL byte in the origin is unavailable. Git would cut the value there.

It is more lenient in one: unknown extensions in a version 1 repository do not
make the lookup fail. Discovery walks up to the nearest `.git` and stops
there. It does not continue past a `.git` that is not a repository, and it
ignores `GIT_CEILING_DIRECTORIES` and file-system boundaries.

Intentional runtime differences: on Windows both clients still ask the
installed Git within the 200 ms budget, because the ownership check needs
Windows security APIs that neither client uses today. Node decodes the path
in a `.git` or `commondir` file as UTF-8; Rust passes its bytes through.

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

## State writes and the count log

Both clients write the private reporting state only when an operation changed
it. Status, preview, policy probes, and a repeated veto on an already empty
queue read the files and leave them alone. Each client compares the serialized
state with what it loaded under the same lock.

A plain count appends one unsynced line to `counts.log` next to the state file
instead of rewriting it. The log's first line holds the SHA-256 of the state
file it extends. Every load applies the complete, valid lines of a matching
log, so status, preview, batch closure, and delivery see logged counts like
saved ones. Any durable save contains them and removes the log: consent and
settings changes, a closed batch, a delivery claim or acknowledgement, expiry,
and the count after the 64th logged line. A log that names another state file
is never applied, so withdrawal, disabling, and deletion void logged counts
even if removing the file is lost. A veto that empties a queue held only by
the log removes the log and syncs that removal. A log written under another
metric catalog is discarded with the other optional data.

Consent, identity, credential, and batches keep the atomic replacement and
synchronization they had. A power loss or kernel crash can lose the counts
logged since the last durable save, at most 64. Rust covers its unified and
legacy v1 stores; Node covers its unified store. The log formats differ like
the state formats do, and each runtime has its own directory. Both clients test
the same scenarios: appending and folding, readers seeing logged counts, a
surviving log after a withdrawal, a veto on a log-only queue, a torn or foreign
line, and a changed catalog.

## Intentional legacy v1 exception

Rust retains its legacy v1 profile controls and files. That format uses an OS
file lock unavailable to the pure-JavaScript Node package, so Node does not read
or migrate v1 profiles or their choices. Each tool must make a fresh explicit v2
choice; Rust hosts retain legacy controls for existing v1 state. The shared v2
format and its cross-runtime tests provide the common path without changing
released v1 behavior.

## Stream choice for legacy invocation grants

Only Rust has the legacy `telemetry-v1` invocation client, so only Rust needs
to choose between two streams. `cli::CliClient::with_legacy_stream` owns that
choice for hosts that still honor such grants. One invocation counts in the
reporting client when its grant collects or its deletion is pending, and in
the legacy client otherwise, never in both. One access to the reporting state
decides and counts. The reporting client's policy and lazy project context
apply to whichever stream runs. A saved reporting opt-out vetoes the legacy
stream and discards its queue, in the ordinary command and in the legacy
worker (`cli::handle_legacy_worker`). If the reporting state is busy or
unreadable, the opt-out cannot be checked, so the invocation is not counted
and the legacy queue is left as it is. Neither grant is ever copied to the
other stream. Node's `CliClient` is unaffected.

## Known gaps

### Implicit environment reads

The [environment variable reference](environment-variables.md) lists what each
client reads. Two differences are not yet resolved and are tracked in
[#174](https://github.com/sebastian-software/app-tracking/issues/174):

- Node's `UpdateClient` reads `DO_NOT_TRACK` itself and treats any nonempty
  value except exactly `0` or `false` as set (case-sensitive). Rust's
  `UpdateClient` doesn't read it; the host maps it to
  `with_service_metrics(false)`.
- Node's `Client` and `CliClient` apply `DO_NOT_TRACK`, `APP_TRACKING_TELEMETRY`,
  the CI flags, and `APP_TRACKING_CI` on every construction. Rust's
  `Client::registered` uses only the host's `Policy`; the host has to call
  `cli::policy_from_environment` or use `Client::hosted` to get the same vetoes.

Reason: each client grew its policy entry points separately, and both behaviors
are released. Affected behavior: the same host integration can send service
statistics or record usage from Rust where Node would apply an environment veto.
Acceptance criteria: pick one behavior for each entry point, add a shared
fixture case under `contracts/`, and implement it in both clients, or record
it here as an intentional difference.

## Maintaining the baseline

Update these notes when a gap is closed or a deliberate exception is introduced.
New shared behavior defaults to implementation in both clients; the existing
backlog is not permission to add more undocumented differences. Keep the feature's
contract, both implementations, and verification evidence together in its PR.
