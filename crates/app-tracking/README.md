# app-tracking

Shared advisory update checks and explicit opt-in usage reporting for Rust CLI
tools. Nothing runs on import or construction. Update checks remain independent
of telemetry and never read project metadata or create reporting state. The
library prints only when explicitly asked to show its permission dialog and
never installs or executes an update.

For the same tasks in both languages, start with the
[Rust/Node.js comparison](https://github.com/sebastian-software/app-tracking/blob/main/docs/client-comparison.md).

## Install

```sh
cargo add app-tracking --features clap
cargo add clap --features derive
```

The optional `clap` feature adds `cli::TelemetryCommand`, a ready-made
`telemetry` subcommand tree for hosts that parse arguments with `clap` 4, and
`cli::run_telemetry` to execute it. Without the feature, the crate adds no
argument parser; call `cli::execute_telemetry` or
`cli::execute_telemetry_with_dry_run` with a `cli::TelemetryAction` that your
own parser produces. Both paths print the same output.

## Quick start for a new CLI

A new tool must be registered with the service first. Otherwise reporting
clients reject its ID with a configuration error, and update checks get
`404 unknown_tool` from the service. See
[add a new tool](https://github.com/sebastian-software/app-tracking/blob/main/docs/add-a-tool.md).
Then `cli::HostedCliConfig` wires a CLI to the hosted service:

```rust,no_run
use app_tracking::Mode;
use app_tracking::cli::{
    CliClient, HostedCliConfig, TelemetryCommand, is_ci_environment, run_telemetry,
};
use clap::{Parser, Subcommand};

#[derive(Parser)]
struct Cli {
    /// Print machine-readable output.
    #[arg(long, global = true)]
    json: bool,
    /// Make no network requests.
    #[arg(long, global = true)]
    offline: bool,
    /// The host's own analytics switch.
    #[arg(long, global = true)]
    no_analytics: bool,
    #[command(subcommand)]
    command: Command,
}

#[derive(Subcommand)]
enum Command {
    /// Build the project.
    Build,
    /// Inspect and change usage reporting.
    Telemetry {
        #[command(flatten)]
        telemetry: TelemetryCommand,
        /// Describe a change without making it.
        #[arg(long, global = true)]
        dry_run: bool,
    },
}

fn main() -> Result<(), Box<dyn std::error::Error>> {
    let config = HostedCliConfig::new(
        "example-tool",
        env!("CARGO_PKG_VERSION"),
        "example-tool telemetry",
        "Help prioritize Example Tool commands and platform support.",
    );
    // 1. Before parsing flags: run the SDK's internal workers and exit.
    if config.handle_internal_workers(std::env::args_os().skip(1)) {
        return Ok(());
    }
    // 2. Map the host's own flags onto the shared configuration.
    let cli = Cli::parse();
    let config = config
        .with_offline(cli.offline)
        .with_host_telemetry_disabled(cli.no_analytics)
        .with_interactive(!cli.json);
    match cli.command {
        // 3. Delegate the whole `telemetry` subcommand to the SDK.
        Command::Telemetry { telemetry, dry_run } => {
            println!("{}", run_telemetry(&config, &telemetry, cli.json, dry_run)?);
        }
        Command::Build => {
            // Reporting and update checks are advisory: an error never stops the command.
            // 4. Count one invocation; this never prompts or waits for the network.
            let mut reporting = config.reporting_client().ok().map(CliClient::new);
            if let Some(reporting) = reporting.as_mut() {
                let _ = reporting.record_invocation(
                    "cli.invocation",
                    [("command".into(), "build".into())].into(),
                );
            }
            // ... run the actual command here ...
            // 5. Check for updates where a notice fits the command's output.
            //    Update clients don't read `with_offline`; pass the mode.
            let mode = if cli.offline { Mode::Offline } else { Mode::Enabled };
            if is_ci_environment() {
                if cli.no_analytics {
                    // The detached worker starts before flag parsing and can't
                    // see this flag, so check in the foreground instead.
                    if let Ok(updates) = config.ci_update_client() {
                        let _ = updates.check(mode);
                    }
                } else {
                    let _ = config.spawn_ci_update_check(mode);
                }
            } else if !cli.json
                && let Ok(updates) = config.update_client()
                && let Ok(Some(update)) = updates.check(mode)
            {
                eprintln!("Update {} available: {}", update.latest_version, update.release_url);
            }
            // 6. Hand off due delivery to a short-lived worker; never waits for it.
            if let Some(mut reporting) = reporting {
                let _ = reporting.complete();
            }
        }
    }
    Ok(())
}
```

- **Workers.** `handle_internal_workers` runs the reporting worker and the
  silent CI update worker when the process was started as one, and returns
  `true` so the host exits. Call it before any argument parsing.
- **Telemetry command.** `run_telemetry` implements `status`, `preview`,
  `enable`, `enable-ci`, `disable`, `delete`, `sync`, and the `history`,
  `publication`, and `profile` actions, with `--json`, `--dry-run`, `--accept`,
  and `--all-tools`. See the
  [command reference](https://github.com/sebastian-software/app-tracking/blob/main/docs/client-comparison.md#delegated-telemetry-command-reference).
- **Asking for permission.** Nothing above asks. At a suitable interactive
  point, call `cli::offer_hosted_opt_in_reminder(&config)` or let users run
  `example-tool telemetry enable`.
- **Updates.** `update_client()` applies the saved personal `disabled` choice,
  `DO_NOT_TRACK`, and the service-statistics opt-outs before a request.
  `spawn_ci_update_check` runs a silent check in a detached worker on CI.
- **Host flags and workers.** Internal workers start before flag parsing, so
  they see only environment variables and saved state, not command-line flags.
  The example therefore checks in the foreground when `--no-analytics` is set.
  Settings backed by an environment variable
  (`with_telemetry_env_var`, `with_service_metrics_env_var`) also reach the
  workers.
- **CI reporting.** `reporting_client()` uses the isolated CI state from
  `APP_TRACKING_CI_STATE_DIR` once an operator has run `telemetry enable-ci`;
  otherwise CI runs count nothing.

Without the `clap` feature, map your parser's result to a
`cli::TelemetryAction` and call the zero-dependency function:

```rust,no_run
use app_tracking::cli::{
    HostedCliConfig, OutputMode, TelemetryAction, execute_telemetry_with_dry_run,
};

# fn main() -> Result<(), Box<dyn std::error::Error>> {
let config = HostedCliConfig::new(
    "example-tool",
    "1.0.0",
    "example-tool telemetry",
    "Help prioritize Example Tool commands and platform support.",
);
let output = execute_telemetry_with_dry_run(
    &config,
    TelemetryAction::Disable,
    OutputMode::Json,
    true, // `--dry-run`: describe the change without making it.
)?;
println!("{output}");
# Ok(())
# }
```

### Map host settings onto `HostedCliConfig`

| Host setting                                 | Builder method                                                                                                                                                               |
| -------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `--offline` or an offline config value       | `with_offline(true)`: no reporting network I/O, and `spawn_ci_update_check` does nothing; still pass `Mode::Offline` to checks on `update_client()` and `ci_update_client()` |
| An analytics opt-out flag or config value    | `with_host_telemetry_disabled(true)`: vetoes usage reporting and service statistics                                                                                          |
| A separate service-statistics opt-out        | `with_host_service_metrics_disabled(true)`: generic update requests only                                                                                                     |
| A host environment variable for either       | `with_telemetry_env_var("EXAMPLE_TOOL_TELEMETRY")`, `with_service_metrics_env_var(...)`                                                                                      |
| JSON, editor, or agent output                | `with_interactive(false)`: no terminal dialogs                                                                                                                               |
| An existing state directory to keep          | `with_state_root(path)`: keeps saved choices and credentials                                                                                                                 |
| A custom update cache or shared profile root | `with_cache_root(path)`, `with_shared_profile_root(path)`                                                                                                                    |
| A host-named CI state directory variable     | `with_ci_state_dir_env_var("EXAMPLE_TOOL_CI_STATE_DIR")`                                                                                                                     |
| How the tool was installed                   | `with_distribution("github")` (default; see the version API)                                                                                                                 |
| A test or staging service                    | `with_origin("https://...")`                                                                                                                                                 |

Unset roots use `cli::default_state_root`, `cli::default_shared_profile_root`,
and `cli::default_cache_root`. `reporting_client()` returns the isolated CI
client when CI reporting is configured and the personal client otherwise.
`service_statistics_policy()` exposes the same eligibility that
`update_client()` uses. The
[environment variable reference](https://github.com/sebastian-software/app-tracking/blob/main/docs/environment-variables.md)
lists every variable these helpers read.

The sections below describe the lower-level clients that `HostedCliConfig`
builds on.

## Unified counters and resource downloads

`app_tracking::client::Client` provides `record`, `download`, and a saved
`request_opt_in(message)` dialog. The SDK owns the explanation, yes/no prompt,
and private saved decision, and automatically applies
each metric's registered collection route and system context. `set_disabled`
stops both routes; `set_opt_in(bool)` changes the saved decision explicitly;
`delete` requests authenticated deletion. The legacy
invocation and update APIs remain compatible.

```rust,no_run
use app_tracking::client::Client;
use std::collections::BTreeMap;
# fn main() -> Result<(), Box<dyn std::error::Error>> {
let client = Client::registered("https://tracking.example.com", "/private/profile", "palamedes", "2.0.0")?;
// At a suitable interactive point; deferred choices repeat after 1, 3, 7, 14, 30, and 90 days:
let permission = client.request_opt_in_reminder("Help prioritize Palamedes commands and platform support.")?;
let _ = client.record("cli.invocation", || BTreeMap::from([
    ("command".into(), "extract".into()),
]));
let _ = client.flush_in_background();
# Ok(())
# }
```

No dialog opens in CI or without terminal stdin/stderr. Use
`with_interaction(Interaction::Never)` for JSON/agent modes. `record` and
`download` never open dialogs. EOF leaves the choice undecided.

`request_opt_in_reminder(message)` adds a friendly "Is the tool working well for
you?" introduction and offers allow, ask again later, or never. Later is the
default and follows delays of 1, 3, 7, 14, 30, and 90 days before repeating. An existing grant or explicit refusal is
reused permanently; settings disable, withdrawal, and deletion suppress these
reminders. A due reminder appears only on a later eligible host call, never
through a timer or a background worker. The helper persists minimal local
prompt timing before display, even on EOF, without a reporting identity or
usage observation. `request_opt_in(message)` retains its one-time yes/no flow.

Handle `client::BACKGROUND_WORKER_ARGUMENT` before normal argument parsing and
call `run_background_worker` with its nonce. Reporting network I/O runs there;
ordinary calls still perform local persistence and worker launch. Downloads
synchronously return a temporary `VerifiedDownload` only after size/SHA-256
checks. Cache placement belongs to the host. Declined/failed reporting does
not prevent a verified download; cache reads are separate observations.

For a direct mirror, build a `Resource` with `.with_user_agent("ferriki/1.2.3")?`,
`.with_platform_trust()` and `.with_retries()` as needed. The last option allows
up to three attempts under one deadline and honors bounded `Retry-After` delays.
Use [`app_tracking::client::download`](https://github.com/sebastian-software/app-tracking/blob/main/docs/client-comparison.md#download-from-a-mirror-without-reporting-state)
without a reporting client. The host checks offline policy before calling it.

`SignedResource` and `download_signed` add a trusted issuer in front of the
verified download. Pass the exact CDN origin, path and pinned SHA-256. The
bearer token goes only to the issuer, both requests share one deadline,
and optional reporting still requires its own permission. See the
[paired Rust and Node example](https://github.com/sebastian-software/app-tracking/blob/main/docs/client-comparison.md#download-a-pinned-resource-through-a-signed-link).

The service must have the matching event contract, migration, and runtime
grants before adopting this API. See the repository's
[`docs/unified-client.md`](https://github.com/sebastian-software/app-tracking/blob/main/docs/unified-client.md)
for settings, process policy, limits, cancellation, and rollout details.

For the hosted service, start with `Client::hosted` and `HostedOptions`.
It applies the SDK's shared origin, state defaults, and environment policy.
Use `record_once` for observations counted once per client instance and
`record` for repeated observations. The
[paired integration guide](https://github.com/sebastian-software/app-tracking/blob/main/docs/client-comparison.md#use-hosted-reporting-from-a-library)
covers explicit settings actions and CI.

## Optional monthly history

Ordinary usage grants do not include longer retention. The separate
`request_history_opt_in(reason)` dialog explains screened monthly summaries
retained for 24 months. `set_history_opt_in(bool)` saves a local choice,
`history_status()` exposes pending acknowledgement, and
`sync_history_permission()` sends it only when explicitly called from settings
(with a five-second total network budget). Register ordinary reporting first;
server eligibility starts on the UTC date after acknowledgement. Declining
ordinary reporting also queues a history withdrawal. Synchronize that change
from settings or complete authenticated deletion; offline changes stay pending.

The server persistence and publication gates are disabled by default and were
enabled in production on October 28, 2026 (coverage starting November 1, 2026;
see the
[current activation state](https://github.com/sebastian-software/app-tracking/blob/main/docs/evidence/2026-10-28-additional-permissions.md)).
See [the history contract](https://github.com/sebastian-software/app-tracking/blob/main/docs/monthly-history.md)
for consent, deletion, downgrade behavior, and the unchanged 90-day detail limit.

Public monthly totals require a third independent choice, after ordinary and
monthly-history permission. Show `PUBLIC_USAGE_NOTICE`, then use
`set_public_usage_opt_in`, `public_usage_status`, and
`sync_public_usage_permission` only from explicit settings. The terminal helper
`request_public_usage_opt_in` uses the same disclosure. History withdrawal also
queues publication withdrawal; synchronize both. See the
[publication contract](https://github.com/sebastian-software/app-tracking/blob/main/docs/public-usage-consent.md).

## Optional cross-tool profiles

Use the v2 profile methods. They share their format with the Node.js client,
so Rust and Node tools on one machine can link to the same profile.

```rust,no_run
use app_tracking::client::Client;
# fn main() -> Result<(), Box<dyn std::error::Error>> {
let client = Client::registered("https://tracking.example.com", "/private/profile", "palamedes", "2.0.0")?
    .with_shared_profile_v2("/private/shared-profile");
// From an explicit settings action, after ordinary reporting is enabled:
let linking = client.request_profile_linking_v2("Help understand which tools are used together.")?;
let linked = client.sync_profile_linking_v2()?;
let status = client.profile_status_v2()?;
// In a separate explicit reset action:
client.request_profile_reset_v2()?;
let reset_confirmed = client.sync_profile_reset_v2()?;
# Ok(())
# }
```

`with_shared_profile_v2(private_user_root)` selects a shared location without
I/O. `request_profile_linking_v2(reason)` asks separately;
`set_profile_linking_v2(bool)` saves an explicit choice; `profile_status_v2()`
and `profile_reset_pending_v2()` expose pending state. Synchronize with
`sync_profile_linking_v2()` only from settings, after ordinary registration.
CI is excluded, and existing usage grants never imply linking. Each tool keeps
its own reporting credential. `HostedCliConfig` and the delegated
`telemetry profile` actions use v2.

`request_profile_reset_v2()` and `sync_profile_reset_v2()` revoke all profile
links before rotating the random local ID. They do not delete independent tool
reports. Unlinking one tool or completing its normal deletion leaves other tools
intact. The server gate is disabled by default and was enabled in production on
October 28, 2026 (see the
[current activation state](https://github.com/sebastian-software/app-tracking/blob/main/docs/evidence/2026-10-28-additional-permissions.md)).
See [the profile contract](https://github.com/sebastian-software/app-tracking/blob/main/docs/profile-linking.md)
for state permissions, copied/missing files, reset, and the 90-day lifecycle.

**Legacy v1.** The unsuffixed methods (`with_shared_profile`,
`request_profile_linking`, `set_profile_linking`, `profile_status`,
`sync_profile_linking`, `profile_reset_pending`, `request_profile_reset`, and
`sync_profile_reset`) operate on the older Rust-only v1 format. Node.js tools
can't read it, and v2 doesn't migrate it. Don't use them in new integrations;
keep them only to withdraw, synchronize, or reset choices that already exist in
v1 state.

## Aggregate service statistics

The version service counts existing functional requests by reviewed route and
response category. These route counts need no extra device access. Service
statistics are on by default and independent of detailed usage consent. With
them allowed, a check from a stable release of a catalog tool (`ardo`, `dalo`,
`ferrolex`, `palamedes`, and future catalog tools) also reads the OS version and sends the
running version, OS and OS version, a CI flag, and, when an npm launcher
supplies it, the Node.js major in the User-Agent. When the host passes a Git origin to
`check_with_repository_origin`, the check also sends a tool-scoped SHA-256
hash derived from the OS machine ID and that origin. Supply the callback only with explicit permission
(`ServiceStatisticsPolicy::repository_device_statistics_allowed`).
Plain `check` never sends the hash.

For **Enable all**, **Stay offline** and **Customize**, use
`HostedCliConfig::with_online_services()` and `offer_hosted_opt_in_reminder`.
Use the same config for `telemetry services`, `update_client()` and
`reporting_client()`. Managed checks and downloads start off. The two
[client examples](https://github.com/sebastian-software/app-tracking/blob/main/docs/client-comparison.md#choose-online-services-per-tool)
show how to wire them together.

Call `UpdateClient::with_service_metrics(false)` to send `DNT: 1` and the
generic User-Agent while preserving updates. Map the host's analytics opt-out
and `DO_NOT_TRACK` to this setting; `ServiceStatisticsPolicy` combines them
with `APP_TRACKING_SERVICE_STATISTICS` and saved reporting state.
See the [service-statistics contract](https://github.com/sebastian-software/app-tracking/blob/main/docs/service-statistics.md)
for fields, origin-only coverage, retention, and deployment controls.

## Update checks

The synchronous update client uses a public version API with a separate cache.
It creates no installation identity, reporting project hash, usage counter, or
telemetry request; the optional repository–device statistic is described above. The update API from 0.1 remains compatible.

```rust,no_run
use app_tracking::{Mode, Tool, UpdateClient};

# fn main() -> Result<(), Box<dyn std::error::Error>> {
let tool = Tool::new("dalo", "1.0.0", "github", "stable")?;
let client = UpdateClient::new(
    "https://updates.example.com",
    "/path/to/host/cache/updates",
    tool,
)?;
if let Ok(Some(update)) = client.check(Mode::Enabled) {
    eprintln!("Update available: {}. See {}", update.latest_version, update.release_url);
}
# Ok(())
# }
```

The example origin is a placeholder. The host selects its service endpoint,
cache directory, eligibility, and installation-specific instructions. Only tool,
distribution, and channel are sent in the GET path, with an optional opaque
ETag. When service statistics are allowed, every catalog tool sends its stable
version and bounded OS, CI, and npm launcher Node.js major values in the
User-Agent. Prereleases and requests with service statistics turned off use
the generic client User-Agent.
Version comparison runs locally using SemVer precedence. Build metadata
cannot trigger an update.

A due call has one request with a 200 ms total network deadline, including DNS,
connection, TLS, headers, and body. It completes before returning. There is no
update worker that must survive process exit. Filesystem and scheduler overhead
are additional, so this is not an absolute wall-clock guarantee. The transport
may use a DNS worker internally; no update result depends on that worker after
the deadline.

Fresh successes suppress requests for at least one hour. Failures and stale
responses use 5, 10, 20, 40, then 60 minutes of backoff. Notices are offered at
most once per release per 24 hours, with an immediate opportunity for a newly
observed release. Retained metadata expires after 24 hours from source
validation. A stale result does not reset successful freshness.

`Mode::Disabled` and `Mode::Offline` perform no network or filesystem access and
offer no notice. Map the host's environment/configuration, CI, JSON, and terminal
policies to these modes. `UpdateClient` reads only the CI flags and
`APP_TRACKING_NPM_NODE_MAJOR` (plus `PALAMEDES_NPM_NODE_MAJOR` for Palamedes)
for its User-Agent; the opt-in helpers in `client` read the shared policy
variables. See the
[environment variable reference](https://github.com/sebastian-software/app-tracking/blob/main/docs/environment-variables.md).
Treat errors as advisory and preserve the command's stdout and exit status.

An OS file lock prevents concurrent checks and duplicate notices without
waiting for a busy holder. Cache writes use temporary files and atomic
replacement. A pre-request retry claim survives abrupt process exit. Use a
local filesystem with working file locks; scope the cache directory to one
service endpoint. Different tools/distributions/channels use separate files.
Wrappers and native entry points must share the cache and designate one check
owner. Usually the native CLI owns the check and wrappers do not call it.
Library embedding does not automatically check anything.

## Opt-in telemetry

`app_tracking::telemetry::Client` supplies explicit consent controls, local
inspection/redacted preview, local counters and durable immutable batches, bounded
registration/upload retries, withdrawal, and pending deletion. The host presents
the disclosure, resolves policy, and designates one native invocation owner.
There is no implicit reporting or consent from an update check. CI requires a
separate explicit isolated scope; offline can count locally after consent.

Use the [telemetry integration guide](https://github.com/sebastian-software/app-tracking/blob/main/docs/rust-telemetry-client.md)
for the API, state ownership, privacy boundaries, and known delivery losses.
`app_tracking::project` normalizes repository context lazily after consent; see
[normalization v1](https://github.com/sebastian-software/app-tracking/blob/main/docs/project-identity.md)
and the packaged golden fixtures. `run_in_background` records counts locally
and launches at most one due request in a short-lived copy of the same binary.
The host must handle `BACKGROUND_WORKER_ARGUMENT` before normal command parsing
and call `run_background_worker`. The calling process never waits for telemetry
networking; the worker has a five-second request deadline, private state, and
no inherited stdin/stdout/stderr. There is no permanent daemon. The explicit
legacy `run` API remains synchronous with its original 200 ms deadline.
Production telemetry enablement and consumer adoption are separate steps.

The update integration guide and release procedure live in the
[repository documentation](https://github.com/sebastian-software/app-tracking/blob/main/docs/rust-client.md).
Licensed under MIT OR Apache-2.0.
