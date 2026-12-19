# app-tracking for Node.js

[![Node.js 22, 24, and 26](https://img.shields.io/badge/Node.js-22%20%7C%2024%20%7C%2026-339933?logo=nodedotjs&logoColor=white)](https://github.com/sebastian-software/app-tracking/blob/main/packages/node-client/README.md#build-and-verify)

A TypeScript client for the maintained app-tracking event and download contracts.
The package contains ESM, CommonJS, TypeScript declarations, and its background
worker. It uses Node.js built-ins and bundled JavaScript; consumers need no
Rust toolchain, native addon, platform package, or installation script.

For the same tasks in both languages, start with the
[Rust/Node.js comparison](https://github.com/sebastian-software/app-tracking/blob/main/docs/client-comparison.md).

This package shares its version and release tag with the Rust client. It supports
consent reminders ([#53](https://github.com/sebastian-software/app-tracking/issues/53)),
separate history and publication permissions, and optional shared v2 profile
linking. Ferriki adoption and separately registered runtime/host version fields
still need their own delivery evidence. The package supports Node.js 22, 24,
and 26, in both ESM and CommonJS consumers.

## Install

```sh
npm install @sebastian-software/app-tracking
```

The package has no runtime dependencies and no install script.

## Quick start for a new CLI

A new tool must be registered with the service first. Otherwise reporting
clients reject its ID with a configuration error, and update checks get
`404 unknown_tool` from the service. See
[add a new tool](https://github.com/sebastian-software/app-tracking/blob/main/docs/add-a-tool.md).
Then `runTelemetryCommand` and `CliClient` wire a CLI to the hosted service:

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

- **Telemetry command.** `runTelemetryCommand` implements `status`, `preview`,
  `enable`, `enable-ci`, `disable`, `delete`, `sync`, and the `history`,
  `publication`, and `profile` actions, with `--json`, `--dry-run`, `--accept`,
  and `--all-tools` (or `{ json, dryRun }` options). See the
  [command reference](https://github.com/sebastian-software/app-tracking/blob/main/docs/client-comparison.md#delegated-telemetry-command-reference).
- **Workers.** The package owns its background worker, so the host has no
  worker arguments to handle.
- **CI reporting.** On CI, the example counts only in a validated
  `APP_TRACKING_CI_STATE_DIR` (`isolatedCiState: true`), and only after an
  operator has run `telemetry enable-ci`. Otherwise CI runs count nothing.
- **Asking for permission.** Nothing above asks. At a suitable interactive
  point, call `offerHostedOptInReminder(config)` or let users run
  `example-tool telemetry enable`.
- **Updates.** `checkForUpdates` applies the saved personal `disabled` choice,
  `DO_NOT_TRACK`, and the service-statistics opt-outs before a request.
  `complete()` cancels an unfinished check.

### Map host settings

`HostedCliConfig` configures `runTelemetryCommand` and
`offerHostedOptInReminder`. Pass the same settings to `CliClient` so both
agree:

| Host setting                              | `HostedCliConfig`                         | `CliClient` options                                                                                                                 |
| ----------------------------------------- | ----------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------- |
| `--offline` or an offline config value    | `offline: true`                           | `policy: { offline: true }`                                                                                                         |
| An analytics opt-out flag or config value | `hostTelemetryDisabled: true`             | `policy: { hostDisabled: true }`                                                                                                    |
| A separate service-statistics opt-out     | `hostServiceMetricsDisabled: true`        | `updates: { serviceMetrics: false, ... }`                                                                                           |
| A host environment variable for either    | `telemetryEnvVar`, `serviceMetricsEnvVar` | Read it yourself and set the options above                                                                                          |
| JSON, editor, or agent output             | `interactive: false`                      | `interaction: "never"`                                                                                                              |
| An existing state directory to keep       | `stateRoot`                               | `stateRoot`                                                                                                                         |
| A custom shared profile root              | `sharedProfileRoot`                       | `sharedProfileRoot`                                                                                                                 |
| A host-named CI state directory variable  | `ciStateDirEnvVar`                        | Read the variable, check it with `validateCiStateRoot`, and pass the result as `stateRoot` with `policy: { isolatedCiState: true }` |
| How the tool was installed                | Not used                                  | `updates: { distribution: "github", ... }`                                                                                          |
| A test or staging service                 | `origin`                                  | `origin`                                                                                                                            |

`runTelemetryCommand` falls back to `defaultReportingStateRoot` and
`defaultSharedProfileRoot` for unset roots. `CliClient` has no such defaults:
it requires `stateRoot`, and `updates.cacheRoot` when updates are configured,
and it links no shared profile without `sharedProfileRoot`. Resolve them with
`defaultReportingStateRoot`, `defaultSharedProfileRoot`, and `defaultCacheRoot`
and pass them in, as the quick start does. Rust's `HostedCliConfig` builds the
reporting and update clients itself.

With isolated CI state, `CliClient` looks for the saved personal `disabled`
choice under `defaultReportingStateRoot`, while `runTelemetryCommand` uses
`stateRoot`. A host with a custom personal root that enables update checks on
CI should also set `APP_TRACKING_STATE_DIR` to that root, or pass
`updates.serviceMetrics: false` there. The quick start disables updates on CI.

## Build and verify

From the repository root, using its pinned pnpm and Node.js versions:

```sh
pnpm install --frozen-lockfile --ignore-scripts
pnpm test:node-client
```

The command builds both module formats, emits declarations, packs the actual npm
artifact, installs it with npm's `--engine-strict` check, and runs isolated
consumer tests against that artifact. Its HTTP fixtures use loopback servers
and synthetic identities. The command builds a Rust fixture to test shared
profiles across both runtimes. The three-platform
Node-client workflow installs the pinned Rust toolchain for these tests and
checks Node.js 22, 24, and 26 on Linux, macOS, and Windows. It also tests each
major's initial release on Linux. Package builds use the repository's pinned
Node.js 26 toolchain and emit JavaScript compatible with Node.js 22; consumers
do not need the build toolchain.

`pnpm build:node-client` builds only the package. To create a local tarball, run
`npm pack --ignore-scripts` in `packages/node-client` after building. Product
releases are published by the repository Release workflow from the same tag as
the Rust crate; see [the release guide](https://github.com/sebastian-software/app-tracking/blob/main/docs/releasing.md).
The `bootstrap` dist-tag is only a placeholder for initial npm publisher setup
and contains no client implementation.

## Integrate a tool

```ts
import { Client } from "@sebastian-software/app-tracking";
import { homedir } from "node:os";
import { join } from "node:path";

const client = new Client({
  origin: "https://app-tracking.example.com",
  stateRoot: join(homedir(), ".example-tool", "tracking"),
  tool: "ferriki", // Must match the maintained event catalog.
  version: "1.2.3", // The integrating tool/library version.
  interaction: "terminal", // Set never for JSON, editor, and agent modes.
  policy: { offline: false },
});

// Choose an appropriate interactive point and supply the actual privacy link.
await client.requestOptIn(
  "Help prioritize language support. Privacy and settings: https://example.com/privacy",
);

// Observe actual use separately from a resource fetch or a cache hit.
await client
  .record("language.use", {
    language: "rust",
    source: "explicit",
  })
  .catch(() => {});

// Call once at a host-controlled boundary; this waits only for local handoff.
await client.flushInBackground().catch(() => {});
```

Import and construction do not collect system/project information, create state,
or access the network. `requestOptIn` opens a library-owned yes/no dialog.
Alternatively, call `requestOptInReminder(reason)` to offer yes, later, or never.
Later is the default. Eligible calls can repeat the prompt after 1, 3, 7, 14,
30, and 90 elapsed days before the sequence restarts. Prompt timing is saved
before display, including if input is interrupted;
deferral creates no reporting identity or observations. Never and withdrawal
prevent future reminders. Saved grants and refusals are reused. EOF, interruption,
CI, nonterminal input/output, and `interaction: "never"` leave an undecided
choice unchanged. An empty answer declines in the one-time dialog and defers in
the reminder dialog. The host owns its privacy
notice, suitable prompt location, and settings commands.

`setOptIn(true)` is for an explicit informed human settings choice; never infer
it from a committed repository setting. `setOptIn(false)` withdraws consent and
discards unsent data. `setDisabled(true)` stops all reporting and clears unsent
data. `status()` exposes the saved decision and effective restrictions;
`preview()` shows unsent rows/batches without the reporting credential.
`delete()` disables reporting and queues authenticated deletion. Call
`flushInBackground()` afterward; offline mode preserves the pending deletion.
`deletionPending: false` after delivery indicates acknowledgement. Deletion does
not automatically enable another reporting identity.

The constructor combines `DO_NOT_TRACK`, `APP_TRACKING_TELEMETRY`, the eight
CI flags checked by `isCiEnvironment` (`CI`, `CONTINUOUS_INTEGRATION`,
`GITHUB_ACTIONS`, `GITLAB_CI`, `BUILDKITE`, `CIRCLECI`, `JENKINS_URL`, and
`TF_BUILD`), and `APP_TRACKING_CI` with explicit host policy. The default-root
and hosted CLI helpers also read `APP_TRACKING_STATE_DIR` (absolute path
overriding the default personal reporting state root),
`APP_TRACKING_CI_STATE_DIR`, and `APP_TRACKING_SERVICE_STATISTICS`. The
[environment variable reference](https://github.com/sebastian-software/app-tracking/blob/main/docs/environment-variables.md)
lists every variable the package reads.
Environment or host vetoes remain effective over saved consent. CI uses separate
state and requires both `ciRevision: "telemetry-v1"` and
`isolatedCiState: true` in addition to its own explicit usage grant. An ordinary
environment value never grants usage consent. Offline mode permits already
consented local counting and blocks all network operations, including deletion.

For the hosted service, `hostedReportingClient` applies the SDK's shared
origin, state defaults, and environment policy. Use `recordOnce` for
observations counted once per client instance and `record` for repeated
observations. The
[paired integration guide](https://github.com/sebastian-software/app-tracking/blob/main/docs/client-comparison.md#use-hosted-reporting-from-a-library)
covers explicit settings actions and CI.

## Download a resource

Supply the exact byte length and SHA-256 from a trusted resource manifest:

```ts
await using artifact = await client.download(
  {
    id: "grammar-rust",
    url: "https://cdn.example.com/grammar-rust.bin",
    bytes: manifest.bytes,
    sha256: manifest.sha256,
    reporting: {
      metric: "resource.download",
      dimensions: { kind: "grammar" },
    },
  },
  { signal: cancellation.signal, timeoutMs: 60_000, maxBytes: 128 * 1024 * 1024 },
);
// Copy artifact.path into the host-owned cache before the artifact is disposed.
```

The host supplies `manifest` and an `AbortController` named `cancellation` in this
example. Plain JavaScript can call `await artifact.close()` in `finally` instead
of using `await using`. Closing is idempotent; temporary artifacts require
explicit disposal. Interrupted or failed downloads remove their partial files.

Downloads stream into a private temporary directory with backpressure. Exact
length and SHA-256 must match before a result is returned. Defaults are 128 MiB
and 60 seconds; explicit deadlines are bounded to ten minutes. Redirects,
credentials in URLs, queries, fragments, and compressed responses are rejected.
HTTPS is required except numeric loopback for tests. Cancellation and deadlines
abort the underlying request. No reporting identity, project ID, cookie, or
credential goes to resource hosts. Reporting refusal, lock contention, and
reporting outages do not invalidate an otherwise verified resource.

Cache placement and cache hits belong to the host. Successful downloads may
record `resource.download`; actual language use, including use from an already
populated cache, is a separate `language.use` observation. Call
`flushInBackground()` once at a suitable command boundary rather than for each
highlight.

For direct mirrors, set `userAgent: "ferriki/1.2.3 (node)"` and `retry: true`
on the resource as needed. Retries allow up to three attempts under one deadline
and honor bounded `Retry-After` delays. Direct requests inherit the host agent's
proxy and CA settings. The [standalone `download` function](https://github.com/sebastian-software/app-tracking/blob/main/docs/client-comparison.md#download-from-a-mirror-without-reporting-state)
requires no reporting client. The host checks offline policy before calling it.

### Signed downloads

Use `downloadSigned(resource, buildToken, options)` for the
[protected download protocol](https://github.com/sebastian-software/app-tracking/blob/main/docs/protected-downloads.md).
Pass a trusted `SignedResource` with the issuer URL, CDN origin, exact resource
path, SHA-256 and optional expected byte length. The bearer token goes only to
the issuer. The CDN request accepts exactly the signed path, token and expiry
for the configured origin. Both requests share one timeout and reject
redirects. A reporting declaration uses the normal opt-in policy.

See the [paired Rust and Node example](https://github.com/sebastian-software/app-tracking/blob/main/docs/client-comparison.md#download-a-pinned-resource-through-a-signed-link).

## State, delivery, and compatibility

Node stores state under
`stateRoot/<service-hash>/<tool>/node-events-v1[/ci]`. Rust continues to use
`events-v1`. These namespaces deliberately do not share decisions, credentials,
locks, or deletion state. A host that exposes both clients must expose their
separate choices and deletion controls. No grant is migrated or inferred from a
neighboring Rust profile.

The host must supply an absolute private local state directory. On Unix,
private directories/files use 0700/0600 and permissive state is rejected. On
Windows, the host must select a private user-profile directory with appropriate
ACLs. State files and final state directories cannot be symlinks. Writes use a
private temporary file, file synchronization, and atomic rename. An incomplete
temporary file is never loaded as committed state. Network shares are outside
the supported persistence contract.

The package uses a zero-dependency in-house directory lease (`mkdir` plus
`mtime` renewal) with a fixed 30-second stale threshold and five-second renewal,
without installing signal handlers or patching `node:fs` on import. Crashed
locks can be recovered after expiry. A compromised lease fails closed with a
sanitized state error. Atomic file replacement retries transient `EPERM`,
`EBUSY`, and `EACCES` errors (such as Windows antivirus or indexer locks) with
bounded backoff. A client serializes up to 256 pending local operations;
concurrent clients/processes may receive `TrackingError` with `code: "Busy"` and
can retry at their own command boundary. There are no synchronous filesystem
writes in the client. Recording is local and uses the finite registered metric
catalog.

The package launches its own `worker.cjs` with a random nonce and bounded local
configuration through stdin. It does not relaunch the consuming CLI, inherit
Node flags/preloads, or pass payloads/credentials in argv. Under Electron
(`process.versions.electron`), the worker sets `ELECTRON_RUN_AS_NODE=1`. Inside
Node single-executable applications (`node:sea`) or bundled hosts where
`worker.cjs` is not present alongside the module, `flushInBackground()` fails
fast with `TrackingError` (`code: "Background"`) instead of relaunching the host
binary or claiming delivery; hosts that bundle the SDK must either keep
`@sebastian-software/app-tracking` external or copy `dist/worker.cjs` beside
their bundle. The worker allowlists TLS CA and proxy environment variables
(`NODE_EXTRA_CA_CERTS`, `NODE_USE_SYSTEM_CA`, `NODE_USE_ENV_PROXY`,
`HTTPS_PROXY`, `HTTP_PROXY`, `NO_PROXY`, `SSL_CERT_FILE`, `SSL_CERT_DIR`) and
honors `NODE_USE_ENV_PROXY=1` without bypassing Node's built-in proxy agent. The
worker has a ten-second lifetime and a five-second HTTP deadline. It consumes a
fresh generation-bound job once and rechecks consent before sending. A network
lease prevents a completed withdrawal from racing a later upload. Only the
detached worker briefly retries state-lock contention; foreground calls return
`Busy`.

Delivery validates canonical batches with the maintained server validator and
accepts only an exact no-store receipt for the original ID and SHA-256. Lost or
invalid receipts retain immutable bytes and credentials for retry. Failures back
off from one minute to one day; successful fully drained delivery schedules the
next attempt one day later. A worker sends one batch or deletion page. Progress
continues while the consuming tool is used; this is not an always-on daemon.

The SDK bounds rows, daily counts, queued batches, payload size, and local
retention according to the [event contract](https://github.com/sebastian-software/app-tracking/blob/main/docs/event-batches.md).
Changed metric scope requires another explicit permission request. An expired
identity requires deletion before renewing its grant.

System collection happens only after gating and reports bounded categories.
Linux distribution and kernel are separate. On macOS, full context reports the
product version from a bounded read of `SystemVersion.plist` (with a bounded
`sw_vers -productVersion` fallback), as Rust does, not Darwin's kernel release.
An optional
`projectContext` callback runs once after permission and returns
`{ origin, packageJson }`: `origin: null` means confirmed absent and allows the
package fallback; omitted origin means unavailable and blocks fallback.
Normalization and hashes execute the same golden cases as Rust. Keep metadata
lookup inside the callback. Raw URLs, paths, CPU model strings, and environment
values are never event labels.

## Additional permissions

History and public usage require independent explicit choices. Call
`requestHistoryOptIn(reason)` or `requestPublicUsageOptIn(reason)` only from an
interactive consent command. For notice-only settings, show the exported
`HISTORY_NOTICE` or `PUBLIC_USAGE_NOTICE`, then call `setHistoryOptIn(boolean)`
or `setPublicUsageOptIn(boolean)` after the user's explicit choice. The exported
revision constants identify each disclosure. Publication requires ordinary
reporting and history grants; it does not follow automatically from either.

Use `historyStatus()` and `publicUsageStatus()` to show the saved decision and
whether it is pending. Explicitly call `syncHistoryPermission()` and
`syncPublicUsagePermission()` from settings to send changes; offline or rejected
changes stay pending. Acknowledgement starts eligibility on the following UTC
date and does not mean a monthly summary exists. Withdrawing history also
withdraws publication. Ordinary withdrawal, disabling, and deletion revoke both.

## Optional shared profile linking

Set `sharedProfileRoot` to an absolute private directory also used by Rust's
`with_shared_profile_v2`. Construction does not access it. After ordinary
reporting is enabled, use `requestProfileLinking` or an explicit settings
choice with `setProfileLinking`, and call `syncProfileLinking` to send it.
Use `profileStatus`, `profileResetPending`, `requestProfileReset`, and
`syncProfileReset` for settings. Reset applies only to the shared v2 profile;
legacy Rust v1 links require their own controls. A 404 reset stays pending.
See the [profile guide](https://github.com/sebastian-software/app-tracking/blob/main/docs/profile-linking.md) for recovery and scope.

## Independent update checks

`UpdateClient` implements the same version-service contract as Rust. It needs
no reporting client or consent. Import and construction perform no I/O:

```ts
import { UpdateClient } from "@sebastian-software/app-tracking";

const updates = new UpdateClient({
  origin: "https://app-tracking.example.com",
  cacheRoot: "/private/host-owned/update-cache", // Absolute; scoped to this endpoint.
  tool: "ardo",
  version: "1.0.0", // Running SemVer for local comparison.
  distribution: "github", // Shared release feed, independent of installation method.
  channel: "stable",
  serviceMetrics: false, // DNT: 1; functional updates remain available.
});
const cancellation = new AbortController();
try {
  const update = await updates.check("enabled", { signal: cancellation.signal });
  if (update) {
    // The host chooses stderr/interactive eligibility and installation guidance.
    console.error(`Update ${update.latestVersion}; see ${update.releaseUrl}`);
  }
} catch {
  // Optional update failures leave the command's stdout and result unchanged.
}
```

`check` accepts `enabled`, `disabled`, or `offline`. The last two perform no
filesystem or network work. Service statistics are on by default.
`DO_NOT_TRACK` and `serviceMetrics: false` suppress them and use the generic
User-Agent while preserving functional checks. When service statistics are
allowed, every catalog tool includes its stable version, bounded OS and OS
version (read from the system), CI flag, and Node.js major in the User-Agent.
A `repositoryOrigin` callback adds a tool-scoped hash derived from the OS
machine ID and that origin. Supply it only with explicit permission as
determined by `serviceStatisticsPolicy`. See the
[service-statistics contract](https://github.com/sebastian-software/app-tracking/blob/main/docs/service-statistics.md). Reporting refusal has no effect on updates. Results contain `latestVersion`, `releaseUrl`, and `stale`; no remote
shell command is accepted, installed, or executed.

For **Enable all**, **Stay offline** and **Customize**, set `onlineServices: true`
on the config passed to `offerHostedOptInReminder` and `runTelemetryCommand`,
and on the `CliClient`. Use `checkForUpdates` and `cli.reporting` for managed
checks and downloads. Both start off. Reopen choices with `telemetry services`.
See the [paired examples](https://github.com/sebastian-software/app-tracking/blob/main/docs/client-comparison.md#choose-online-services-per-tool).

There is one HTTP attempt per due call with the same **200 ms total network
budget** as Rust, including DNS, connection/TLS, headers, and body. Redirects are
rejected. Headers and JSON bodies are each bounded to 16 KiB. Schema, route,
SemVer, HTTPS links, and UTC timestamps are validated. Successful fresh checks
suppress requests for an hour; failures/stale responses use 5, 10, 20, 40, then
60 minutes of backoff. A notice is claimed before return, at most once per
release per 24 hours; higher releases can be offered immediately. Build metadata
does not change SemVer precedence. Original `checked_at` values survive 304s,
opaque strong/weak ETags are preserved, and source results expire after 24 hours.

Cache files live in `cacheRoot/node-updates-v1/<tool>.<distribution>.<channel>.json`.
They contain update metadata and throttles only. Rust's OS-locked update files
are separate: the two runtimes do not share update throttles or notices. Choose
one check owner when a product has multiple entry points. Node uses its existing
nonblocking 30-second interprocess lease with five-second renewal, checks the
lease before committing, and persists a retry claim before opening a connection.
A crashed lease can recover after expiry; the durable claim still backs off.
Corrupt, unknown-schema, or oversized (64 KiB) cache content is ignored and
repaired. Private files use 0600, directories 0700 on Unix; select a private
user-profile root with appropriate ACLs on Windows. Temporary writes are synced
and atomically replaced; incomplete temporary files are never treated as cache.
Network filesystems are outside the persistence contract.

Await each call. The SDK does not detach update work, install exit hooks, or poll
while idle. Cancellation destroys the HTTP request and settles after local
cleanup; no later update request or cache write follows settlement. A pre-request
claim already committed before cancellation remains as backoff. Node may finish
an underlying DNS resolver operation later, but it cannot send that aborted
request. Filesystem and scheduler time are additional to the network budget.
`UpdateError.code` distinguishes `Configuration`, `Cache`, `Network`,
`HttpStatus` (with numeric `status`), `InvalidResponse`, and `Cancelled`; errors
omit private paths, response bodies, and URLs.

## Optional CLI composition

`CliClient` adds a one-command lifecycle above the existing `Client` and
`UpdateClient`. Use one instance per actual command. It does not parse flags,
observe commands automatically, display an automatic dialog, or install process
signal handlers. The packed package includes an executable synthetic example in
`examples/cli.mjs`; its TypeScript declarations need no host-side mirror types.

Use `requestReportingOptInInSettings(reason)` when the user explicitly wants
to reconsider a refusal, and `enableCiReporting({ consent: "informed" })`
for an operator's separate CI choice. Shared helpers resolve a default root,
validate a private per-job CI directory, read the raw Git origin lazily, and
provide the hosted-service disclosure. The
[paired integration guide](https://github.com/sebastian-software/app-tracking/blob/main/docs/client-comparison.md#reporting-settings-and-project-context)
shows these methods alongside the Rust equivalents.

An Ardo integration can replace its local transport/cache/SemVer module and
reporting/service sequencing with SDK calls:

```ts
import { CliClient } from "@sebastian-software/app-tracking";

const services = new CliClient({
  origin,
  stateRoot,
  tool: "ardo",
  version,
  interaction: eligibleForHumanDialog ? "terminal" : "never",
  policy: hostPolicy, // Host maps its own environment variables here.
  invocation: {
    metric: "cli.invocation",
    categories: {
      dev: { command: "dev" },
      build: { command: "build" },
      preview: { command: "preview" },
    },
  },
  updates: { cacheRoot, distribution: "github", mode: hostUpdateMode },
});

try {
  await services.recordInvocation(commandCategory); // Once, where real work starts.
  await runCommand();
  if (eligibleForUpdateOutput) {
    const result = await services.checkForUpdates({ signal: commandSignal });
    if (result.ok && result.value) renderUpdate(result.value); // Host installation guidance.
  }
} finally {
  await services.complete(); // Also on failure/interruption; async disposal is supported.
}
```

The identifiers in this example are host-supplied values/functions. Ardo's own
flags, environment names, Vite hooks, privacy purpose/link, project discovery,
TTY/JSON/agent eligibility, silent logging, rendering, and installation detection
stay in Ardo. Call `recordInvocation` at the outer observation boundary, never
once in a wrapper and again for every watch iteration. Repeated calls on the
same instance return `alreadyRecorded`; calls after completion return `completed`.
Help, version, and settings paths do not call it. A configured category mapping
is validated against the maintained tool/metric catalog before use.

`recordInvocation`, `checkForUpdates`, and the reporting handoff in `complete`
return `AdvisoryResult<T>`: `{ ok: true, value }` or `{ ok: false, error }`.
Optional operational failures stay observable without rejecting normal command
completion, printing, or changing exit status. Invalid categories remain explicit
configuration errors. Settings operations reject on local failures. Completion
is idempotent: it cancels and joins any started update, joins local recording,
and hands off due reports once without waiting for delivery. No check starts
unless the host calls `checkForUpdates`. If an update should finish before exit,
await its result before calling `complete`; otherwise completion cancels it.
A check may start before or alongside `recordInvocation`: it reads saved
reporting state only when a request is due, and then reuses the status
`recordInvocation` observed, so the two do not compete for the state lock.
Under a reporting veto such as `DO_NOT_TRACK`, `complete` hands off only a due
pending deletion.
For a host-owned interruption, abort its signal and still await `complete` in
`finally`. The SDK cannot clean up after `SIGKILL` or a direct `process.exit()`.

Settings use the same low-level implementations and policy snapshot:

- `status()` returns ordinary reporting plus separate history, publication, and
  profile decisions/pending state. `preview()` omits credentials.
- `requestReportingOptIn(reason, reminder?)` explicitly invokes the maintained
  disclosure/dialog and saved-choice logic. It is never called automatically.
- `enableReporting({ consent: "informed" })` persists an explicit informed human
  settings choice and removes a saved disable. The host must first disclose the
  purpose/data/privacy link and obtain that choice; never derive it from config,
  CI flags, output eligibility, or an upgrade. Environment vetoes still win.
- `withdrawReporting()` discards unsent data and withdraws additional permissions.
  `disableReporting()` stops collection and discards unsent data. Both synchronize
  existing additional withdrawals best-effort when online and return pending
  status; a failed synchronization leaves the withdrawal pending without
  rejecting the call. They never grant history, publication, or profile linking.
- `deleteReporting()` persists authenticated deletion before local worker handoff.
  Its `deletion: "pending"` is a request, not confirmation; `handedOff: true` is
  only local scheduling. A failed handoff (for example `Background` in a Node
  SEA host, or `Busy`) resolves with `handedOff: false` and `handoffError`
  instead of rejecting, because the deletion is already saved; a later
  `complete()` or `telemetry sync` retries it. The returned status is captured before worker handoff,
  so it cannot race that worker's state lock or imply a later acknowledgement.
  `noIdentity` means there is no identity left to delete.
  Inspect `status().reporting.deletionPending` on a later settings call: only its
  transition from true to false after delivery demonstrates acknowledgement.
  Offline requests remain pending, and settings stay disabled afterward.

Offline policy overrides an enabled update mode and blocks all network work.
Reporting refusal/disable does not disable updates. CI retains its separate
state, revision/isolation prerequisites, and explicit grant. The low-level
`reporting` and `updates` clients remain available for advanced integrations.
Ardo adopted this composition in
[Ardo PR #440](https://github.com/sebastian-software/ardo/pull/440).

## Public API index

All public exports from `@sebastian-software/app-tracking`:

| Area                           | Exports                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     | Purpose                                                                                                                                                          |
| ------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Core clients and downloads     | `Client`, `UpdateClient`, `CliClient`, `download`, `downloadSigned`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         | Low-level reporting/download client, independent update client, one-command CLI wrapper, and standalone direct and signed downloads                              |
| Hosted client constructors     | `hostedReportingClient`, `hostedCiReportingClient`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          | Passive hosted reporting client and validated isolated-CI hosted client                                                                                          |
| Delegated CLI and reminders    | `runTelemetryCommand`, `offerHostedOptInReminder`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           | Execute the shared `telemetry` subcommand tree (matching Rust) and offer hosted spaced opt-in reminders                                                          |
| Policy and CI detection        | `serviceStatisticsPolicy`, `policyFromEnvironment`, `isCiEnvironment`, `validateCiStateRoot`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                | Resolve service-statistics and repository–device eligibility, evaluate environment vetoes, check all eight CI flags, and validate private per-job CI directories |
| Platform state and cache roots | `defaultReportingStateRoot`, `defaultSharedProfileRoot`, `defaultCacheRoot`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 | Resolve OS-idiomatic reporting state (honoring `APP_TRACKING_STATE_DIR`), shared v2 profile, and update cache paths without creating files                       |
| Repository context             | `discoverGitOrigin`, `discoverRepositoryContext`, `gitOrigin`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               | Worktree-safe raw Git origin lookup and bounded `package.json` fallback for lazy post-consent callbacks                                                          |
| Disclosures and constants      | `HOSTED_REPORTING_ORIGIN`, `HOSTED_REPORTING_NOTICE`, `HOSTED_REPORTING_REMINDER_TEMPLATE`, `hostedReportingReminderMessage`, `HISTORY_CONSENT_REVISION`, `HISTORY_NOTICE`, `PUBLIC_USAGE_CONSENT_REVISION`, `PUBLIC_USAGE_NOTICE`, `PROFILE_CONSENT_REVISION`, `PROFILE_NOTICE`, `UPDATE_NETWORK_BUDGET_MS`                                                                                                                                                                                                                                                                                                                | Hosted origin/notices, reminder formatter, additional-permission revision/notice constants, and the 200 ms update network budget                                 |
| Errors                         | `TrackingError`, `UpdateError`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              | Sanitized client/download and update errors with typed `code` properties                                                                                         |
| TypeScript types               | `ClientOptions`, `Status`, `Decision`, `PermissionOutcome`, `Recorded`, `OnceRecorded`, `Dimensions`, `ProjectContext`, `AdditionalPermissionStatus`, `ProfilePermissionStatus`, `Resource`, `SignedResource`, `DownloadOptions`, `VerifiedDownload`, `ErrorCode`, `Update`, `UpdateClientOptions`, `UpdateMode`, `UpdateErrorCode`, `CliClientOptions`, `CliStatus`, `HostedReportingOptions`, `CliCompletion`, `AdvisoryResult`, `InvocationRecorded`, `ServiceStatisticsPolicyOptions`, `ServiceStatisticsEvaluation`, `HostedCliConfig`, `TelemetryCommandOptions`, `TelemetryCommandResult`, `TelemetryStatusSnapshot` | Complete type definitions for reporting, updates, downloads, policy evaluation, and delegated CLI commands                                                       |
