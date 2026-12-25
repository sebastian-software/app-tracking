# The same task in Rust and Node.js

Use this guide to integrate either client and to review feature parity. Every
task has a Rust example followed by its Node.js equivalent. Start with the
[README capability table](../README.md#rust-and-nodejs-side-by-side); keep both
halves current when extending a client. API and runtime differences are listed
below; the [parity notes](client-parity.md) record the common baseline and
exceptions to shared contracts.

These examples describe the current repository APIs. Select matching Rust/npm
product releases that contain them; a main-branch example does not establish
that a release has been published. See [releasing](releasing.md).

Rust snippets run inside a host function returning
`Result<(), Box<dyn std::error::Error>>`; Node snippets use TypeScript in an async
function or ESM module. Except for the independent update example, later snippets
reuse the reporting `client` below. They are separate host-controlled actions,
not a startup script to execute in sequence. All origins and paths are synthetic;
the host supplies its endpoint and private absolute paths for the current OS.

## Quick start for a new CLI

These two programs are complete, unlike the snippets in later sections. They
show the recommended high-level path for a new command-line tool: install the
SDK, delegate the `telemetry` subcommand, dispatch internal workers, count one
invocation, and check for updates. First register the tool with the service, as
described in [add a new tool](add-a-tool.md); otherwise both clients reject its
ID. Neither program asks for permission. Offer the hosted reminder
(`cli::offer_hosted_opt_in_reminder` / `offerHostedOptInReminder`) at a suitable
interactive point, or let users run `<tool> telemetry enable`. For the three-way
[online services dialog](#choose-online-services-per-tool), enable managed
choices on the command and request clients before starting either one.

**Rust** (`cargo add app-tracking --features clap` and `cargo add clap --features derive`)

```rust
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
            //    Pass the host's network mode to each check.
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

**Node.js** (`npm install @sebastian-software/app-tracking`)

```ts
import {
  CliClient,
  HOSTED_REPORTING_ORIGIN,
  defaultCacheRoot,
  defaultReportingStateRoot,
  defaultSharedProfileRoot,
  isCiEnvironment,
  runTelemetryCommand,
  validateCiStateRoot,
  type HostedCliConfig,
} from "@sebastian-software/app-tracking";

const args = process.argv.slice(2);
const json = args.includes("--json");
const offline = args.includes("--offline");
const noAnalytics = args.includes("--no-analytics");
const [command, ...rest] = args.filter(
  (arg) => !["--json", "--offline", "--no-analytics"].includes(arg),
);

// 1. Map the host's own flags onto the shared configuration.
const config: HostedCliConfig = {
  tool: "example-tool",
  version: "1.0.0",
  commandName: "example-tool telemetry",
  purpose: "Help prioritize Example Tool commands and platform support.",
  offline,
  hostTelemetryDisabled: noAnalytics,
  interactive: !json,
};

if (command === "telemetry") {
  // 2. Delegate the whole `telemetry` subcommand to the SDK.
  const result = await runTelemetryCommand(config, rest, { json });
  console.log(result.output);
} else if (command === "build") {
  // Reporting and update checks are advisory: an error never stops the command.
  const services = await commandServices();
  try {
    // 3. One command, one observation; the package owns its background worker.
    await services?.recordInvocation("build");
    // ... run the actual command here ...
    // 4. Check for updates where a notice fits the command's output.
    const update = await services?.checkForUpdates();
    if (update?.ok && update.value) {
      console.error(`Update ${update.value.latestVersion} available: ${update.value.releaseUrl}`);
    }
  } finally {
    // 5. Join local work and hand off due delivery; never waits for it.
    await services?.complete();
  }
}

async function commandServices(): Promise<CliClient | undefined> {
  const stateRoot = defaultReportingStateRoot(config.tool);
  const cacheRoot = defaultCacheRoot(config.tool);
  if (!stateRoot || !cacheRoot) return undefined;
  // On CI, count only in a validated per-job directory (see `telemetry enable-ci`).
  const ciRoot = process.env.APP_TRACKING_CI_STATE_DIR;
  const ciStateRoot =
    isCiEnvironment() && ciRoot
      ? await validateCiStateRoot(ciRoot, stateRoot).catch(() => undefined)
      : undefined;
  try {
    return new CliClient({
      origin: HOSTED_REPORTING_ORIGIN,
      tool: config.tool,
      version: config.version,
      stateRoot: ciStateRoot ?? stateRoot,
      sharedProfileRoot: defaultSharedProfileRoot(),
      interaction: json ? "never" : "terminal",
      policy: { offline, hostDisabled: noAnalytics, isolatedCiState: ciStateRoot !== undefined },
      invocation: { metric: "cli.invocation", categories: { build: { command: "build" } } },
      updates: {
        cacheRoot,
        distribution: "github",
        mode: json || isCiEnvironment() ? "disabled" : "enabled",
      },
    });
  } catch {
    return undefined;
  }
}
```

Rust's `HostedCliConfig` builds the reporting and update clients itself. Node's
`HostedCliConfig` configures only `runTelemetryCommand` and
`offerHostedOptInReminder`, so the host passes the same settings to `CliClient`.
Rust dispatches a reserved worker argument and runs CI update checks in a
detached worker; Node's package owns its worker and awaits its update check.
Rust's workers start before flag parsing and can't see host flags, so the Rust
example checks in the foreground when `--no-analytics` is set. Rust's
`reporting_client()` picks the isolated CI state on its own; the Node example
validates `APP_TRACKING_CI_STATE_DIR` and passes it to `CliClient`. Both count
on CI only after an operator has run `telemetry enable-ci`.
Without the `clap` feature, Rust hosts map their parser's result to a
`cli::TelemetryAction` and call `cli::execute_telemetry_with_dry_run`.

| Host setting                              | Rust `HostedCliConfig`                                                     | Node `HostedCliConfig`                    | Node `CliClient` options                                                                                      |
| ----------------------------------------- | -------------------------------------------------------------------------- | ----------------------------------------- | ------------------------------------------------------------------------------------------------------------- |
| `--offline` or an offline config value    | `with_offline(true)`, plus `Mode::Offline` for checks on `update_client()` | `offline: true`                           | `policy: { offline: true }`                                                                                   |
| An analytics opt-out flag or config value | `with_host_telemetry_disabled(true)`                                       | `hostTelemetryDisabled: true`             | `policy: { hostDisabled: true }`                                                                              |
| A separate service-statistics opt-out     | `with_host_service_metrics_disabled(true)`                                 | `hostServiceMetricsDisabled: true`        | `updates: { serviceMetrics: false, ... }`                                                                     |
| A host environment variable for either    | `with_telemetry_env_var`, `with_service_metrics_env_var`                   | `telemetryEnvVar`, `serviceMetricsEnvVar` | Read it and set the options above                                                                             |
| JSON, editor, or agent output             | `with_interactive(false)`                                                  | `interactive: false`                      | `interaction: "never"`                                                                                        |
| An existing state directory to keep       | `with_state_root(path)`                                                    | `stateRoot`                               | `stateRoot`                                                                                                   |
| A custom shared profile root              | `with_shared_profile_root(path)`                                           | `sharedProfileRoot`                       | `sharedProfileRoot`                                                                                           |
| A custom update cache root                | `with_cache_root(path)`                                                    | Not used                                  | `updates: { cacheRoot, ... }`                                                                                 |
| A host-named CI state directory variable  | `with_ci_state_dir_env_var(name)`                                          | `ciStateDirEnvVar`                        | Read it, check it with `validateCiStateRoot`, pass it as `stateRoot` with `policy: { isolatedCiState: true }` |
| How the tool was installed                | `with_distribution("github")` (default)                                    | Not used                                  | `updates: { distribution: "github", ... }`                                                                    |
| A test or staging service                 | `with_origin(origin)`                                                      | `origin`                                  | `origin`                                                                                                      |
| Reporting client for one command          | `reporting_client()`, wrapped in `cli::CliClient`                          | Not used                                  | `new CliClient(options)`                                                                                      |
| Update check                              | `update_client()`, `spawn_ci_update_check(mode)` on CI                     | Not used                                  | `checkForUpdates()`                                                                                           |
| Internal workers                          | `handle_internal_workers(args)` before parsing                             | Not needed                                | Not needed                                                                                                    |

Both `HostedCliConfig` types fall back to the SDK defaults for unset roots
(`cli::default_state_root` / `defaultReportingStateRoot`,
`cli::default_shared_profile_root` / `defaultSharedProfileRoot`, and in Rust
`cli::default_cache_root`). Node's `CliClient` has no such defaults: it requires
`stateRoot` and, with updates, `updates.cacheRoot`, and links no shared profile
without `sharedProfileRoot`. Resolve them with the default-root helpers and pass
them in, as the quick start does. The
[environment variable reference](environment-variables.md) lists every variable
these helpers read.

## Choose online services per tool

Enable the managed flow on the command handler and the clients that make
requests. Offer the dialog at a foreground interactive boundary before the
first lookup. Delegate `telemetry services` through the usual command handler
to reopen it. The result of the reminder describes usage reporting only.
Let the configured clients enforce the other choices.

- **Y** enables update notifications, managed downloads, update statistics,
  the repository–device hash and usage reports for this tool.
- **N** or Enter turns these off and discards queued usage. A separate deletion
  request removes retained reports. Privacy operations such as deletion and
  withdrawals can still sync. Use the host's offline flag to block all traffic.
- **C** asks about each feature. Statistics require update checks, and the pair
  requires statistics. Both functional services work without analytics.
  EOF abandons the whole edit. CI, monthly history, profile linking and public
  totals keep their separate authorization.

**Rust**

```rust
use app_tracking::{Mode, cli::{HostedCliConfig, offer_hosted_opt_in_reminder}, project::git_origin_from_dir};
use std::path::Path;

let config = HostedCliConfig::new("ardo", "1.0.0", "ardo telemetry", "Help prioritize Ardo commands.")
    .with_distribution("github")
    .with_online_services();
let _ = offer_hosted_opt_in_reminder(&config);
if let Ok(updates) = config.update_client() {
    let _ = updates.check_with_repository_origin(Mode::Enabled, || git_origin_from_dir(Path::new(".")));
}
let reporting = config.reporting_client()?; // Use for download and download_signed.
```

**Node.js**

```ts
import {
  CliClient,
  HOSTED_REPORTING_ORIGIN,
  defaultCacheRoot,
  defaultReportingStateRoot,
  discoverGitOrigin,
  offerHostedOptInReminder,
} from "@sebastian-software/app-tracking";

const config = {
  tool: "ardo",
  version: "1.0.0",
  commandName: "ardo telemetry",
  purpose: "Help prioritize Ardo commands.",
  onlineServices: true,
};
const stateRoot = defaultReportingStateRoot(config.tool);
const cacheRoot = defaultCacheRoot(config.tool);
if (stateRoot && cacheRoot) {
  await offerHostedOptInReminder(config).catch(() => undefined);
  const cli = new CliClient({
    ...config,
    origin: HOSTED_REPORTING_ORIGIN,
    stateRoot,
    invocation: { metric: "cli.invocation", categories: { build: { command: "build" } } },
    updates: { mode: "enabled", distribution: "github", cacheRoot },
  });
  await cli.checkForUpdates({ repositoryOrigin: () => discoverGitOrigin(".") });
  // Use cli.reporting for download and downloadSigned.
  await cli.complete();
}
```

Before a choice, managed updates and downloads stay off. CI never uses a
personal grant. Existing usage consent remains scoped to reporting and a
previous refusal suppresses the automatic prompt. Use `telemetry status --json`
to inspect saved `usage.online_services` and effective statistics flags.
`telemetry enable` only enables reporting. `telemetry disable` stops analytics
and leaves selected functional services available.

Each tool adopts this flow explicitly. Package managers still install updates.
The tool owns manual installation, local assets, mirrors and fallback behavior.
Standalone update clients and standalone signed-download functions have no
personal state. Keep them out of managed paths. Older Rust binaries with strict
state readers may reject a state file after a choice is saved. Upgrade binaries
sharing that state together.

## Use hosted reporting from a library

Keep one hosted client for the lifetime of a reporting session. It resolves
the existing hosted origin, default state location, and environment policy.
When migrating an existing host, pass its current state root to preserve its
saved choices. Constructing it does not ask for consent, create state, or schedule a worker.
Use explicit settings actions for the permission request, preview, withdrawal,
disabling, and deletion. The paired examples below record a successful
highlight after the host has resolved a standard language.

**Rust**

```rust
use app_tracking::client::{Client, HostedOptions, Interaction};

let mut options = HostedOptions::default();
options.interaction = Interaction::Terminal; // An explicit terminal settings action can ask.
let reporting = Client::hosted("ferriki", "1.0.0", options)?;

// Call only from the host's reporting settings.
reporting.request_hosted_opt_in_in_settings("Help prioritize Ferriki languages.")?;

// Call after successful highlighting with a resolved standard language.
if let Some(language) = reporting.category_or_other("language.use", "language", "rust") {
    let _ = reporting.record_once("language.use", [
        ("language".into(), language.into()),
        ("source".into(), "explicit".into()),
    ].into());
}
```

**Node.js**

```ts
import { hostedReportingClient } from "@sebastian-software/app-tracking";

const reporting = hostedReportingClient({
  tool: "ferriki",
  version: "1.0.0",
  interaction: "terminal", // An explicit terminal settings action can ask.
});

// Call only from the host's reporting settings.
await reporting.requestHostedOptInInSettings("Help prioritize Ferriki languages.");

// Call after successful highlighting with a resolved standard language.
const language = reporting.categoryOrOther("language.use", "language", "rust");
if (language) {
  void reporting.recordOnce("language.use", { language, source: "explicit" }).catch(() => {});
}
```

The observation key is the metric and its complete dimension set. Successful
persistence consumes that key until the host creates a new client. Reading
or reaffirming consent leaves this count intact. Suppression and failed
persistence leave the key eligible for a later observation, including after
consent is granted by a separate settings process. The in-memory key set
holds up to 4,096 observations per client. In Rust, a concurrent call may
return `Error::Busy`. Node coalesces pending calls for the same key.
Use ordinary `record` for repeated observations such as completed transfers.

A hosted CI client uses `Client::hosted_for_ci` or
`hostedCiReportingClient` with an existing absolute, private per-job state
root. Supply the actual personal root when migrating a host with a custom
location. The SDK checks it and the SDK default for overlap. The job still
needs the current `APP_TRACKING_CI` revision and explicit operator approval
via `enable_ci_reporting(CiConsent::Informed)` or
`enableCiReporting({ consent: "informed" })`. Call
`flush_in_background` or `flushInBackground` at a host lifecycle boundary.
Rust uses the same [early worker dispatch](#configure-a-passive-reporting-client)
as a manually configured client. Node uses the SDK's worker entry point.

## Configure a passive reporting client

Both examples select the same registered tool/version and ordinary reporting
contract. They start offline and prohibit dialogs. A real host resolves its
offline, DNT, analytics-disable, CI/isolation, and output policy before use.
Neither construction grants consent or creates state, identities, or observations.

**Rust**

```rust
use app_tracking::client::{Client, Interaction, BACKGROUND_WORKER_ARGUMENT};
use app_tracking::telemetry::Policy;

let client = Client::registered(
    "https://tracking.example.com", "/private/example-tool/reporting", "ardo", "1.0.0",
)?
.with_policy(Policy { offline: true, ..Policy::default() })
.with_interaction(Interaction::Never);

// Before normal argument parsing; a reporting worker is not a user invocation.
let args: Vec<_> = std::env::args().collect();
if args.get(1).map(String::as_str) == Some(BACKGROUND_WORKER_ARGUMENT) {
    client.run_background_worker(args.get(2).ok_or("missing worker nonce")?)?;
    return Ok(());
}
```

**Node.js**

```ts
import { Client, type ClientOptions } from "@sebastian-software/app-tracking";

const clientOptions: ClientOptions = {
  origin: "https://tracking.example.com",
  stateRoot: "/private/example-tool/reporting",
  tool: "ardo",
  version: "1.0.0",
  policy: { offline: true },
  interaction: "never",
};
let client = new Client(clientOptions);
// The package supplies its worker; no reserved CLI argument is needed.
```

Rust `Client::registered` receives a host-resolved `Policy`; it reads policy
environment variables only through `cli::policy_from_environment` or
`Client::hosted`. Node also combines host options with its documented
`DO_NOT_TRACK`, `APP_TRACKING_TELEMETRY`, and CI environment vetoes. The
[environment variable reference](environment-variables.md) lists every variable
each client reads. Neither
runtime treats configuration or CI detection as ordinary reporting consent.
CI has separate state and needs an explicit grant, the current revision, and an
isolated CI root. See [Rust policy](unified-client.md#explicit-ci-authorization)
and [Node policy](../packages/node-client/README.md#integrate-a-tool).

## Check for updates

A basic check needs only the update client.
Both examples opt out of service statistics while keeping functional checks.
For every catalog tool (`ardo`, `dalo`, `ferrolex`, `palamedes`, and future catalog tools),
service statistics are on by default and let both clients include the running
stable version, OS and OS version, CI flag, and Node.js major when available in
the User-Agent. Both examples turn them off and use the generic User-Agent. The host decides whether a check
and a notice fit the current command/output.

**Rust**

```rust
use app_tracking::{Mode, Tool, UpdateClient};

let updates = UpdateClient::new(
    "https://updates.example.com", "/private/example-tool/updates",
    Tool::new("palamedes", "1.0.0", "github", "stable")?,
)?.with_service_metrics(false);
if let Ok(Some(update)) = updates.check(Mode::Enabled) {
    eprintln!("Update {}; see {}", update.latest_version, update.release_url);
}
```

**Node.js**

```ts
import { UpdateClient } from "@sebastian-software/app-tracking";

const updates = new UpdateClient({
  origin: "https://updates.example.com",
  cacheRoot: "/private/example-tool/updates",
  tool: "palamedes",
  version: "1.0.0",
  distribution: "github",
  serviceMetrics: false,
});
const cancellation = new AbortController();
try {
  const update = await updates.check("enabled", { signal: cancellation.signal });
  if (update) console.error(`Update ${update.latestVersion}; see ${update.releaseUrl}`);
} catch {
  // An advisory failure must preserve the command's stdout and exit status.
}
```

Use `Mode::Disabled`/`Mode::Offline` or `"disabled"`/`"offline"` for no network
or filesystem access. Both clients keep a 200 ms total network budget, compare
SemVer locally, back off after failure/stale results, and throttle notices.
Rust completes synchronously. Node must be awaited, or cancelled and then
awaited before exit. Do not install or execute anything from update metadata;
installation-specific guidance belongs to the host.

### Include a tool-scoped repository–device statistic

Use an update client with service statistics enabled. Only supply an origin
callback after the host has confirmed a saved repository–device grant
(via `ServiceStatisticsPolicy` in Rust or `serviceStatisticsPolicy` in Node).
Both SDKs read the Git origin and machine ID only when an eligible request is
due. The request supplies a combined pseudonymous hash scoped per tool (`<tool>-repository-device-v1\0`) so hashes stay unlinkable across tools. See the
[service statistics contract](service-statistics.md#repositorydevice-pairs)
for normalization, retention, and supported systems.

**Rust**

```rust
use app_tracking::{Mode, project::git_origin_from_dir};

let update = updates.check_with_repository_origin(Mode::Enabled, || git_origin_from_dir(checkout))?;
```

**Node.js**

```ts
import { discoverGitOrigin } from "@sebastian-software/app-tracking";

const update = await updates.check("enabled", {
  repositoryOrigin: () => discoverGitOrigin(checkout),
});
```

When the host declines to send the pair, use the basic check without the callback.

## Supply optional repository context lazily

Only supply this if it is part of the tool's disclosure. Keep actual metadata
discovery inside the callback. The SDK calls it after effective collection
permission and applies the shared normalization/hash contract. Construction
alone does not execute either callback.

**Rust**

```rust
use app_tracking::project::{Origin, RepositoryContext};

// Supply explicit context lazily, or let the SDK cache normalized hashes by directory:
let client = client.with_project_context(|| RepositoryContext {
    origin: Origin::Present("https://github.com/example-org/example-project".into()),
    package_json: None,
});
let client = client.with_project_directory("/path/to/checkout");
```

**Node.js**

```ts
// Supply explicit context lazily, or let the SDK cache normalized hashes by directory:
clientOptions.projectContext = () => ({ origin: "https://github.com/example-org/example-project" });
clientOptions.projectDirectory = "/path/to/checkout";
client = new Client(clientOptions);
```

An unavailable origin is Rust `Origin::Unavailable` or an omitted Node `origin`;
a confirmed absence is `Origin::Absent` or `origin: null`. Only confirmed absence
permits a package.json fallback. `with_project_directory` / `projectDirectory`
stores only salted path hashes and normalized `project_id` hashes in a private
`stat`-validated `project-cache.json` (never raw URLs or local paths). See
[project identity](project-identity.md) and [client parity](client-parity.md#cached-project-identity-and-single-spawn-git-lookup).

## Ask for reporting permission

Call only at a host-selected consent point. For a human terminal dialog, change
the configured interaction to `Interaction::Terminal` or `"terminal"` only when
the host permits it. The noninteractive setup above reuses saved choices and
otherwise returns unavailable. JSON, editor, agent, and CI modes must not prompt.

**Rust**

```rust
let permission = client.request_opt_in_reminder(
    "Help prioritize tool maintenance. Privacy and settings: https://example.com/privacy",
)?;
```

**Node.js**

```ts
const permission = await client.requestOptInReminder(
  "Help prioritize tool maintenance. Privacy and settings: https://example.com/privacy",
);
```

Both offer allow, later (the default), or never. Later defers the question by
1, 3, 7, 14, 30, and then 90 elapsed days before the sequence repeats. Each
delay starts at the last prompt. Never and withdrawal suppress future reminders.
The one-time yes/no alternatives are `request_opt_in` and `requestOptIn`.
Neither ordinary recording nor downloading opens a dialog automatically.

## Record an actual invocation

Place this once where real work starts. Do not count help, version, settings,
wrapper dispatch, and each watch iteration as additional command invocations.
The SDK applies saved consent and current vetoes before collecting context.

**Rust**

```rust
let _ = client.record("cli.invocation", || {
    [("command".into(), "build".into())].into()
});
let _ = client.flush_in_background();
```

**Node.js**

```ts
await client.record("cli.invocation", { command: "build" }).catch(() => {});
await client.flushInBackground().catch(() => {});
```

Both record locally and hand off at most one due operation without waiting for
reporting delivery. Optional reporting failures must preserve normal command
output and exit status. Rust needs the worker entry shown in setup; Node owns
its executable worker. Offline mode can count locally after consent but cannot
send. These are the low-level calls; the Node convenience layer below also
deduplicates its host-owned invocation boundary.

## Inspect and change settings

Settings failures stay observable. Unlike optional normal-command work, do not
silently catch an explicit failed control action or claim success on `Busy`.

**Rust**

```rust
let status = client.status()?;
let preview = client.preview()?;
// In the corresponding explicit settings actions, not during startup:
client.set_opt_in(false)?; // Withdraw and discard unsent usage.
client.set_disabled(true)?; // Stop collection and discard unsent usage.
client.delete()?;
let handed_off = client.flush_in_background()?;
```

**Node.js**

```ts
const status = await client.status();
const preview = await client.preview();
// In the corresponding explicit settings actions, not during startup:
await client.setOptIn(false); // Withdraw and discard unsent usage.
await client.setDisabled(true); // Stop collection and discard unsent usage.
await client.delete();
const handedOff = await client.flushInBackground();
```

Both previews omit reporting credentials. Rust returns JSON text; Node returns
an object. An explicit informed enable action uses `set_opt_in(true)`/
`setOptIn(true)` and, if needed, removes a saved disable with `set_disabled(false)`/
`setDisabled(false)`. Never derive this choice from repository config or CI flags.

`handed_off`/`handedOff` means local scheduling only. Inspect
`status.deletion_pending`/`status.deletionPending` on later settings calls:
pending becomes false after authenticated acknowledgement. Offline deletion
stays pending. Withdrawal is not deletion; history/publication/profile withdrawals
need their explicit synchronization or completed authenticated deletion.

## Download and dispose of a verified resource

Both clients verify exact byte length and SHA-256 before returning a temporary
artifact. Supply real descriptor values from a trusted manifest. This example
uses a zero-byte synthetic resource and its actual digest; the URL is a placeholder.
Both clients accept IDs of 1–128 ASCII characters, starting with a lowercase
letter or digit and continuing with lowercase letters, digits, `.`, `_`, or `-`.

**Rust**

```rust
use app_tracking::client::{DownloadOptions, Resource};

let resource = Resource::new(
    "2d-grammar", "https://cdn.example.com/example-data.bin", 0,
    "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855",
)?;
let artifact = client.download(&resource, &DownloadOptions::default())?;
// Copy artifact.path() into the host-owned cache before disposal.
drop(artifact);
```

**Node.js**

```ts
const artifact = await client.download({
  id: "2d-grammar",
  url: "https://cdn.example.com/example-data.bin",
  bytes: 0,
  sha256: "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855",
});
try {
  // Copy artifact.path into the host-owned cache before disposal.
} finally {
  await artifact.close();
}
```

With the offline setup these calls return `Offline`; the host uses its existing
cache instead. Downloads remain independent of reporting consent. Rust uses a
cooperative `Cancellation` token and bounded reads; Node accepts an `AbortSignal`
in download options. Node also supports async disposal. See the language guides
for deadlines and optional registered resource-download observations.

## Download from a mirror without reporting state

These APIs are new after 0.13.1. The first release is expected to be 0.14.0
under the [shared release policy](releasing.md). Confirm the published tag in
the [changelog](../CHANGELOG.md) before upgrading either package.

The standalone functions use no reporting state and ignore the optional
observation. Check the host's cache and offline policy first. Both examples
pin the same empty file. Substitute a trusted manifest and a public product
version for a real transfer.

**Rust**

```rust
use app_tracking::client::{download, DownloadOptions, Resource};

let asset = Resource::new(
    "grammar-rust", "https://mirror.example.com/grammar.bin", 0,
    "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855",
)?
.with_user_agent("ferriki/1.2.3")?
.with_platform_trust()
.with_retries();
let file = download(&asset, &DownloadOptions::default())?;
// Copy file.path() to the cache before dropping the handle.
drop(file);
```

**Node.js**

```ts
import { download } from "@sebastian-software/app-tracking";

const file = await download({
  id: "grammar-rust",
  url: "https://mirror.example.com/grammar.bin",
  bytes: 0,
  sha256: "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855",
  userAgent: "ferriki/1.2.3 (node)",
  retry: true,
});
try {
  // Copy file.path to the cache before disposal.
} finally {
  await file.close();
}
```

The same descriptor works with the client methods above. Only those methods
can record a registered observation, once after verification and subject to
the saved choice. These controls apply only to direct asset GETs. Signed
downloads, updates, and reporting keep their own transport settings.

- **Retries** are off by default. Enabling them permits three attempts in all,
  within one deadline (60 seconds by default). HTTP 408, 429, 5xx, transient
  connection failures, and interrupted streams can retry from byte zero.
  Delays start at 250 ms and 500 ms. A longer `Retry-After` in seconds or
  HTTP-date form takes precedence. A delay over five seconds or reaching
  the remaining budget ends the operation with the last failure. Malformed
  or repeated delay headers also stop retries. Cancellation interrupts backoff.
- **Verification** rejects redirects, wrong sizes and digest mismatches.
  These failures, certificate errors and local storage failures never retry.
  The SDK keeps the existing public error categories, including the final HTTP
  status. Let the SDK handle the budget instead of adding another retry loop.
- **User-Agent** accepts up to 96 ASCII characters. Use a public product name
  (1–32 letters, digits or hyphens starting with a letter), a slash and a
  semantic version (up to six digits per core component, no build metadata).
  The optional suffix is exactly ` (node)`. Never put credentials, project
  names or reporting identifiers in the label.
- **Trust** defaults to WebPKI roots in Rust. Select the platform verifier
  for a corporate CA. Node uses the host's HTTP(S) global agent, including
  configured proxy routing and trusted CAs. Configure that agent before
  downloading. Neither example disables certificate verification.

## Download a pinned resource through a signed link

On a cache miss, pass the issuer URL, exact CDN origin, asset path and checksum
from trusted configuration. Pass the build token from the build's secret
store. The SDK sends the token only to the issuer, validates the returned
Bunny query and exact asset path, and verifies the CDN response within the
same total deadline. The build token grants download access. Reporting uses
the client's existing permission and only happens after verification. Cached
and offline builds are handled by the host.

**Rust**

```rust
use app_tracking::client::{DownloadOptions, SignedResource};

let theme = SignedResource::new(
    "theme.nord",
    "https://downloads.ferriki.dev/v1/downloads",
    "https://protected-assets.ferriki.dev",
    "/themes/nord/DVzhgQds",
    Some(26_684),
    "e68ff2dae71a50102ba8c9d37f1938c88a877b71b42e7aefd20b3f2cf801d784",
)?;
let artifact = client.download_signed(&theme, &build_token, &DownloadOptions::default())?;
// Copy artifact.path() into the host-owned cache before disposal.
```

**Node.js**

```ts
await using artifact = await client.downloadSigned(
  {
    id: "theme.nord",
    issuerUrl: "https://downloads.ferriki.dev/v1/downloads",
    cdnOrigin: "https://protected-assets.ferriki.dev",
    path: "/themes/nord/DVzhgQds",
    bytes: 26_684,
    sha256: "e68ff2dae71a50102ba8c9d37f1938c88a877b71b42e7aefd20b3f2cf801d784",
  },
  buildToken,
);
// Copy artifact.path into the host-owned cache before disposal.
```

For a manifest pinned by its checksum alone, omit the expected size in Node or
pass `None` in Rust. The issuer's size must then fit the configured byte limit
and match the actual download. The response cannot change the pinned digest.

For a download-only integration, call the exported `app_tracking::client::download_signed`
or `downloadSigned` function with the same inputs. The standalone function needs no
reporting client, does not report events, and leaves the offline decision to the host.

## Request separate history and publication permissions

Ordinary reporting consent grants neither permission. Each dialog is an explicit
host action; history requires ordinary reporting and publication additionally
requires history. The requests below are separate interactive settings choices.

**Rust**

```rust
let history = client.request_history_opt_in("Help understand long-term usage trends.")?;
let history_synced = client.sync_history_permission()?;
let publication = client.request_public_usage_opt_in("Help publish screened adoption totals.")?;
let publication_synced = client.sync_public_usage_permission()?;
let history_status = client.history_status()?;
let publication_status = client.public_usage_status()?;
```

**Node.js**

```ts
const history = await client.requestHistoryOptIn("Help understand long-term usage trends.");
const historySynced = await client.syncHistoryPermission();
const publication = await client.requestPublicUsageOptIn("Help publish screened adoption totals.");
const publicationSynced = await client.syncPublicUsagePermission();
const historyStatus = await client.historyStatus();
const publicationStatus = await client.publicUsageStatus();
```

The plain requests reuse a saved refusal without asking again. From an explicit
settings command, `request_history_opt_in_in_settings` /
`requestHistoryOptInInSettings` and `request_public_usage_opt_in_in_settings` /
`requestPublicUsageOptInInSettings` ask again after a refusal or withdrawal.
Both retain pending changes offline or without an exact acknowledgement.
Acknowledgement starts eligibility on the following UTC date; it does not mean
a monthly summary or public export exists. For notice-only host settings, use
each runtime's exported disclosure and the corresponding explicit setter. See
[history](monthly-history.md) and [publication](public-usage-consent.md).

## Link and reset a shared v2 profile

Configure the same private shared root in participating Rust and Node hosts.
Configuration is passive; linking requires its own explicit choice after
ordinary reporting. CI cannot link. Reset and ordinary report deletion are
different operations and should be separate settings commands.

**Rust**

```rust
let client = client.with_shared_profile_v2("/private/example-tool/shared");
let linking = client.request_profile_linking_v2("Help understand which tools are used together.")?;
let linked = client.sync_profile_linking_v2()?;
let profile = client.profile_status_v2()?;
// In a separate explicit reset action:
client.request_profile_reset_v2()?;
let reset_confirmed = client.sync_profile_reset_v2()?;
```

**Node.js**

```ts
client = new Client({ ...clientOptions, sharedProfileRoot: "/private/example-tool/shared" });
const linking = await client.requestProfileLinking(
  "Help understand which tools are used together.",
);
const linked = await client.syncProfileLinking();
const profile = await client.profileStatus();
// In a separate explicit reset action:
await client.requestProfileReset();
const resetConfirmed = await client.syncProfileReset();
```

As with history, `request_profile_linking_v2_in_settings` /
`requestProfileLinkingInSettings` asks again after this tool was unlinked or
declined; the plain request reuses that refusal. A pending shared reset blocks
both until it is acknowledged.

Only the shared v2 profile format interoperates. Ordinary reporting decisions,
credentials, queues, and update caches remain separate between runtimes. Rust
also retains legacy v1 profile methods; Node does not read or migrate that state.
Both require an exact reset acknowledgement before rotating the v2 profile ID;
offline and missing-profile responses remain pending. See [profiles](profile-linking.md).

## Compose the command lifecycle

The same host responsibilities apply in either language: choose an actual
observation boundary, preserve command output/result, avoid implicit consent,
and clean up optional work when the command finishes or is interrupted.

**Rust**

Use `cli::CliClient` for one command. Dispatch the reserved worker before
parsing host flags with `cli::handle_worker` and a factory for the same
configured reporting client. The synchronous `UpdateClient` still checks
independently.

```rust
use app_tracking::cli::CliClient;

let mut services = CliClient::new(reporting);
// Hosts still honoring legacy `telemetry-v1` grants can attach `.with_legacy_stream(legacy)`
// and dispatch the legacy worker with `cli::handle_legacy_worker`.
let _ = services.record_invocation(
    "cli.invocation",
    [("command".into(), "build".into())].into(),
);
// Reuse the observed policy for update checks without reopening state files:
let stats_policy = services.service_statistics_policy(false, false);
let _ = stats_policy.service_statistics_allowed();
// Run the host command here and check for updates when its output policy allows.
let _ = services.complete();
```

The complete [Rust example](../crates/app-tracking/examples/cli-integration.rs)
includes settings and preserves a deliberately nonzero command exit code.

**Node.js**

The optional `CliClient` packages promise ownership, one-command deduplication,
settings sequencing, and cancellation. It wraps the same low-level clients:

```ts
import { CliClient } from "@sebastian-software/app-tracking";

const services = new CliClient({
  ...clientOptions,
  invocation: { metric: "cli.invocation", categories: { build: { command: "build" } } },
  updates: { cacheRoot: "/private/example-tool/updates", distribution: "github", mode: "enabled" },
});
try {
  await services.recordInvocation("build");
  // Run the host command here; only render updates if its output policy allows.
  const result = await services.checkForUpdates();
  if (result.ok && result.value) console.error(`Update ${result.value.latestVersion}`);
} finally {
  await services.complete();
}
```

The offline host policy still vetoes checks. No check or observation runs on
construction. Completion joins local work and cancels any unfinished update;
it does not wait for report delivery. If an update should finish, await it before
completion. The JavaScript worker is package-owned, so the host has no worker
arguments to handle.
The [Node guide](../packages/node-client/README.md#optional-cli-composition) and
[packed example](../packages/node-client/examples/cli.mjs) show the full surface.

### Delegate the `telemetry` subcommand

Instead of reimplementing disclosure text, interactive confirmation, `--accept`,
JSON/human status snapshots, additional permissions, and service-statistics
policy checks, CLIs can delegate the entire `telemetry` subcommand directly to
the SDK.

**Rust** (with optional Cargo feature `clap`, or zero-dependency `execute_telemetry` / `execute_telemetry_with_dry_run`)

```rust
use app_tracking::cli::{HostedCliConfig, TelemetryCommand, run_telemetry};

let config = HostedCliConfig::new(
    "dalo",
    "1.4.2",
    "dalo telemetry",
    "Help prioritize Dalo commands and platform support.",
);
// At the top of main(), handle both reporting and silent CI update workers:
if config.handle_internal_workers(std::env::args_os().skip(1)) {
    return Ok(());
}
// Inside the host's `telemetry` subcommand handler:
let output = run_telemetry(&config, &telemetry_cmd, json, dry_run)?;
println!("{output}");
```

**Node.js**

```ts
import { runTelemetryCommand, type HostedCliConfig } from "@sebastian-software/app-tracking";

const config: HostedCliConfig = {
  tool: "dalo",
  version: "1.4.2",
  commandName: "dalo telemetry",
  purpose: "Help prioritize Dalo commands and platform support.",
};
const result = await runTelemetryCommand(config, process.argv.slice(3), { json, dryRun });
console.log(result.output);
```

With `--json`, both SDKs print identical snake_case keys (for example
`profile_reset_pending`, `service_statistics_allowed`, and `dry_run`). The
shared [`telemetry-command.json` contract](../contracts/telemetry-command.json)
lists the exact keys for each action, so scripts can parse the output the same
way whichever SDK a tool uses. In Node, `result.json` keeps the camelCase
TypeScript field names for programmatic use; parse `result.output` when you
need the CLI contract.

`blocked_by` (`UsageBlock` in both SDKs) is `null` while usage reporting
collects. Otherwise it names the first reason it doesn't, for example
`do_not_track`, `disabled`, or `expired`, so a saved `granted` decision
overridden by an environment veto or a later `disable` is visible. Human output
and error messages come from the shared
[`telemetry-command-messages.json`](../contracts/telemetry-command-messages.json)
templates in both SDKs, so wording changes land in one place. Rust help comes
from `clap`; Node prints the same commands and descriptions for `help`,
`--help`, or `-h`.

#### Delegated `telemetry` command reference

Both SDKs share the same action tree and shared flags:

- `--json`: prints pretty-printed snake_case JSON matching
  [`contracts/telemetry-command.json`](../contracts/telemetry-command.json)
  (passed as `OutputMode::Json` / `json = true` in Rust, or via `--json` in
  `argv` / `{ json: true }` in Node).
- `--dry-run`: read-only commands (`status`, `preview`, and the `status` sub-actions)
  run normally; mutating commands make no local state changes and perform no
  network I/O, printing the planned action (in `--json` mode:
  `{ "dry_run": true, "tool": "<tool>", "action": "<action>" }`). In Rust, pass
  `dry_run` to `run_telemetry` (with `clap`) or to
  `execute_telemetry_with_dry_run` (without it); in Node, pass `--dry-run` in
  `argv` or `{ dryRun: true }`.
- `--accept`: confirms informed consent non-interactively on `enable`,
  `history enable`, `publication enable`, and `profile enable` after the caller
  has reviewed the disclosure, and echoes that disclosure once. Without
  `--accept`, the command opens a terminal dialog, which also reconsiders an
  earlier refusal. When no terminal is available, it fails with the disclosure
  and suggests `--accept`. Blocks that agreeing can't lift fail with a specific
  message instead, with or without `--accept`: a pending deletion,
  `DO_NOT_TRACK`, `APP_TRACKING_TELEMETRY` values other than `on`, a host
  setting, an expired grant, a pending shared profile reset, or a missing
  prerequisite scope.
- `--all-tools`: required on `profile reset` to confirm that resetting the
  shared local v2 profile affects every linked tool on the machine.

| Command                                   | Effect                                                                                                                                      | Local and network behavior                                                                                                                                      | `--json` shape                                                                |
| ----------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------- |
| `telemetry` / `telemetry status`          | Inspect effective usage reporting and its `blocked_by` reason, local queue, history, publication, profile, and update-check statistics.     | Local only; no network I/O. Uses isolated CI state when configured, otherwise personal state.                                                                   | `status`                                                                      |
| `telemetry preview`                       | Render locally queued unsent rows and closed batches (credentials omitted).                                                                 | Local only; no network I/O.                                                                                                                                     | Wire preview (`open`, `batches`)                                              |
| `telemetry enable [--accept]`             | Show the hosted disclosure and enable personal usage reporting (clears a saved disable when `--accept` is used). Rejected in CI.            | Local only; writes personal consent state. No network I/O (registration runs later via `sync` or background flush).                                             | `status`                                                                      |
| `telemetry enable-ci`                     | Enable CI usage reporting in an existing isolated per-job CI directory (requires CI env, `APP_TRACKING_CI=telemetry-v1`, and private root). | Local only; writes isolated CI consent state. No network I/O.                                                                                                   | `status`                                                                      |
| `telemetry disable`                       | Disable usage reporting, optional scopes, and service statistics; discard unsent local usage and withdraw active additional permissions.    | Writes local state (CI state if configured, otherwise personal state even if a CI flag is set); if online, best-effort synchronous sync of pending withdrawals. | `status`                                                                      |
| `telemetry delete`                        | Stop collection, discard unsent local usage, and queue authenticated deletion of retained server data.                                      | Writes local pending deletion (CI state if configured, otherwise personal); if online, hands off one background worker (offline stays pending locally).         | `delete` (`deletion_pending`, `handed_off`, `status`)                         |
| `telemetry sync`                          | Synchronize pending history, publication, and (outside CI) profile linking/reset changes, then hand off due background reporting work.      | Network required (fails offline). Synchronously syncs pending permissions, then hands off at most one background worker job.                                    | `sync`                                                                        |
| `telemetry history [status]`              | Show 24-month monthly history decision and pending sync state (default sub-action).                                                         | Local only; no network I/O.                                                                                                                                     | `scope` (`decision`, `pending`)                                               |
| `telemetry history enable [--accept]`     | Show `HISTORY_NOTICE` and enable 24-month monthly history (requires active ordinary reporting).                                             | Writes local choice; if online and granted, best-effort synchronous sync (remains pending if offline or unacknowledged).                                        | `scope`                                                                       |
| `telemetry history disable`               | Withdraw monthly history permission (also withdraws publication if active).                                                                 | Writes local withdrawal; if online, best-effort synchronous sync of pending withdrawals.                                                                        | `scope`                                                                       |
| `telemetry history sync`                  | Synchronize a pending monthly history choice with the service.                                                                              | Network required (fails offline); synchronous request.                                                                                                          | `history_sync` (`synced`, `history`)                                          |
| `telemetry publication [status]`          | Show public monthly usage totals decision and pending sync state (default sub-action).                                                      | Local only; no network I/O.                                                                                                                                     | `scope`                                                                       |
| `telemetry publication enable [--accept]` | Show `PUBLIC_USAGE_NOTICE` and enable public monthly totals (requires active ordinary reporting and monthly history).                       | Writes local choice; if online and granted, best-effort synchronous sync (remains pending if offline or unacknowledged).                                        | `scope`                                                                       |
| `telemetry publication disable`           | Withdraw public monthly totals permission (leaves ordinary reporting and private history active).                                           | Writes local withdrawal; if online, best-effort synchronous sync.                                                                                               | `scope`                                                                       |
| `telemetry publication sync`              | Synchronize a pending public-usage choice with the service.                                                                                 | Network required (fails offline); synchronous request.                                                                                                          | `publication_sync` (`synced`, `publication`)                                  |
| `telemetry profile [status]`              | Show shared local v2 profile linking and reset-pending state (default sub-action). Local-use only; rejected in CI.                          | Local only; no network I/O.                                                                                                                                     | `profile_status` (`profile`, `profile_reset_pending`)                         |
| `telemetry profile enable [--accept]`     | Show `PROFILE_NOTICE` and enable local v2 profile linking for this tool (requires active ordinary reporting; rejected in CI).               | Writes local choice; if online and granted, best-effort synchronous sync.                                                                                       | `profile` (`decision`, `pending`, `reset_pending`)                            |
| `telemetry profile disable`               | Unlink this tool from the shared local v2 profile without affecting other tools or ordinary reports (rejected in CI).                       | Writes local unlink choice; if online, best-effort synchronous sync.                                                                                            | `profile`                                                                     |
| `telemetry profile sync`                  | Synchronize pending profile linking and any pending shared profile reset with the service (rejected in CI).                                 | Network required (fails offline); synchronous requests.                                                                                                         | `profile_sync` (`synced`, `reset_synced`, `profile`, `profile_reset_pending`) |
| `telemetry profile reset --all-tools`     | Revoke shared v2 profile links across all linked tools and rotate the local shared profile ID; keeps ordinary reports (rejected in CI).     | Marks local reset pending; if online, best-effort synchronous reset sync (stays pending until acknowledged).                                                    | `profile_reset` (`reset_synced`, `profile_reset_pending`)                     |

### Reporting settings and project context

| Task                                                        | Rust                                                                                                             | Node.js                                                                     |
| ----------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------- |
| Inspect state and redacted data                             | `status`, `preview`                                                                                              | `status`, `preview`                                                         |
| Reconsider a saved refusal from explicit settings           | `request_reporting_opt_in_in_settings(reason)`                                                                   | `requestReportingOptInInSettings(reason)`                                   |
| Apply an informed operator choice on CI                     | `enable_ci_reporting()`                                                                                          | `enableCiReporting({ consent: "informed" })`                                |
| Withdraw, disable, or request deletion                      | `withdraw_reporting`, `disable_reporting`, `delete_reporting`                                                    | `withdrawReporting`, `disableReporting`, `deleteReporting`                  |
| Delegate the full `telemetry` subcommand tree               | `cli::execute_telemetry`, `cli::execute_telemetry_with_dry_run`, optional `clap` feature `cli::TelemetryCommand` | `runTelemetryCommand(config, argv, options)`                                |
| Resolve OS-idiomatic state, shared profile, and cache roots | `cli::default_state_root`, `default_shared_profile_root`, `default_cache_root`                                   | `defaultReportingStateRoot`, `defaultSharedProfileRoot`, `defaultCacheRoot` |
| Unified CI environment detection                            | `cli::is_ci_environment()`                                                                                       | `isCiEnvironment(env)`                                                      |
| Service-statistics & repository–device eligibility          | `cli::ServiceStatisticsPolicy`                                                                                   | `serviceStatisticsPolicy(options)`                                          |
| Check an isolated job directory                             | `cli::validate_ci_state_root(root, personal)`                                                                    | `validateCiStateRoot(root, personal)`                                       |
| Apply environment vetoes                                    | `cli::policy_from_environment(policy)`                                                                           | `policyFromEnvironment(policy)` (automatic in the Node client)              |
| Worktree-safe Git origin & bounded `package.json` fallback  | `project::git_origin_from_dir`, `project::discover_repository_context`                                           | `discoverGitOrigin`, `discoverRepositoryContext`                            |
| Format hosted disclosure & reminder message                 | `cli::hosted_reporting_notice()`, `cli::offer_hosted_opt_in_reminder()`                                          | `HOSTED_REPORTING_NOTICE`, `offerHostedOptInReminder()`                     |
| Dispatch reporting & silent CI update workers               | `cli::handle_internal_workers` / `HostedCliConfig::handle_internal_workers`                                      | Package-owned reporting worker; async `UpdateClient.check`                  |

Keep an existing reporting root to preserve decisions and credentials.
Supply the personal root to the CI validator when available and pass the
validated directory into the client before marking it isolated. On Windows,
the operator must give the job directory a private ACL. Ask for informed
authorization in a dedicated CI settings action. The consent revision
environment variable identifies the disclosure and does not express consent.

Call the Git helper within the lazy project context callback, with the directory
that the command actually operates on. Missing, ambiguous, or unsafe lookup
results produce no project identity unless the SDK can use a confirmed absence
for an independently supplied package fallback.

## Differences to keep visible

| Boundary                   | Rust                                                                                                                              | Node.js                                                                                                |
| -------------------------- | --------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------ |
| Execution and cleanup      | Synchronous `Result`; RAII disposes downloads                                                                                     | Promises and `AbortSignal`; explicitly close or async-dispose downloads                                |
| Reporting worker           | Host dispatches the reserved argument with `cli::handle_worker`                                                                   | Package-owned worker                                                                                   |
| Metric definitions         | Shipped catalog via `Client::registered`; additional low-level `Client::new`/`Metric` API                                         | Shipped catalog only; no custom-definition API                                                         |
| Policy resolution          | Host policy with optional environment veto helper                                                                                 | Host options plus documented environment vetoes                                                        |
| Reporting and update state | Rust namespaces and OS locks                                                                                                      | Separate Node namespaces and JavaScript leases                                                         |
| Shared profile             | v2 interoperates; legacy v1 remains Rust-only                                                                                     | v2 only; no legacy grant migration                                                                     |
| System context             | Native collectors; macOS product version from `kern.osproductversion`                                                             | macOS product version from `SystemVersion.plist`, with a bounded `sw_vers` fallback                    |
| Convenience layer          | Optional synchronous `cli::CliClient`; asking, enabling, and update checks stay on `Client`, `UpdateClient`, or `HostedCliConfig` | Optional `CliClient` that also wraps `requestReportingOptIn`, `enableReporting`, and `checkForUpdates` |
| `telemetry` command help   | Generated by `clap` (`--help`) from the shared command descriptions                                                               | `help`, `--help`, or `-h` prints the shared help text                                                  |

The common integration uses the centrally maintained event catalog in both
languages. Rust's additional metric-definition API does not register a tool or
metric on the server; custom definitions still need a matching receiver. The
legacy Rust invocation client is also outside these generic event examples.

New shared behavior still needs both implementations and equivalent validation.
Review this guide alongside the [parity notes](client-parity.md) and the shared
fixtures in [`contracts/`](../contracts/) before extending either client.
