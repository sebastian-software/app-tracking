# app-tracking

[![Node client: Node.js 22, 24, and 26](https://img.shields.io/badge/Node%20client-22%20%7C%2024%20%7C%2026-339933?logo=nodedotjs&logoColor=white)](./packages/node-client/README.md#build-and-verify)

Useful update notices. Service statistics. Optional detailed usage reporting.

app-tracking gives developer tools a shared service, with Rust and Node.js
clients for update checks and opt-in usage reporting. It helps maintainers
understand which versions, command categories, and supported platforms are used,
so they can make informed decisions about their tools. You can keep update checks enabled
without sharing usage.

**Using a tool that links here?** Start with
[what is shared, why, and how you stay in control](https://app-tracking.sebastian-software.com/)
([German](https://app-tracking.sebastian-software.de/)).
The page explains the design in plain language; the contracts below provide the
details.

**Integrating a tool?** Compare [Rust and Node.js](#rust-and-nodejs-side-by-side)
and follow the [paired integration examples](docs/client-comparison.md).

## Your choice comes first

Update checks and usage reporting remain independent. Every metric in the
current shipped event catalog requires opt-in:

- **Reporting starts with your opt-in.** Before consent, the client creates no
  usage-reporting identity, project hash, counters, or queue. CI reporting
  requires a separate explicit opt-in.
- **Updates work without reporting.** The update client checks public release
  metadata without a reporting identity. The check never installs or executes
  an update.
- **Choose online services per tool.** Hosts can offer **Enable all**, **Stay
  offline** or **Customize**. With this flow, update notifications and managed
  downloads start off and work without statistics. Users can choose version
  and platform statistics, a tool-specific repository–device hash, and usage
  reports separately. Package managers still install updates.
  [Integrate the dialog](docs/client-comparison.md#choose-online-services-per-tool).
- **Independent update clients** still include version and platform statistics
  by default. Hosts must apply the [service statistics](docs/service-statistics.md)
  policy before supplying an origin callback. Only an explicit grant enables
  the pair. Raw machine IDs and origins stay local.
- **You can inspect and change your choice.** Integrating tools must expose
  status, an unsent-payload preview, disable, and deletion controls. Disabling
  stops collection and upload and discards unsent usage. Deletion is a separate
  request; offline mode prevents that request from reaching the service.
- **Reporting stays in the background.** Both clients can record locally and
  deliver due reports in a short-lived worker, without waiting for telemetry
  networking in the command you run. Offline mode blocks networking.

Control commands belong to each integrating tool. Each SDK owns
its permission dialog and saved choice; the host supplies the product-specific
reason and exposes the settings. It needs no separate opt-in preference file.
See the [unified client guide](docs/unified-client.md) for these controls and
the [legacy consent contract](docs/telemetry-consent.md) for invocation-client
behavior. The legacy client bounds pending offline deletion to 90 days after
withdrawal, then shows deletion as unverified if it was not acknowledged.

## Service demand and optional statistics

A separate [service-statistics path](docs/service-statistics.md) can count
functional version requests by day, tool, distribution/channel, and response
category without usage consent. Eligible catalog tool clients (`ardo`, `dalo`,
`ferrolex`, `palamedes`, and future catalog tools) can also supply their running stable
version, operating system, CI flag, and Node.js major when available for
separate per-tool daily counts.
Clients with explicit permission can also supply one tool-scoped repository–device hash
to count distinct pairs over a 30-day window without linking across tools. The
hash is stored separately from the shared counters. The service honors DNT/GPC.
Rust uses `UpdateClient::with_service_metrics(false)`; Node uses
`serviceMetrics: false`. Both retain functional update checks.
The path has its own deployment switch and private reporting API; it measures
version requests handled by the Edge Script. One installation can contribute
multiple requests.

The [measurement decision](docs/adr/0010-metrics-purposes-and-consent.md) records
the objective of maximum useful measurement without unnecessary consent,
including defensible gray areas and the limits of each candidate design.
[ADR 0013](docs/adr/0013-repository-device-statistic-basis.md) describes the earlier approach to the repository–device hash.

## What detailed reporting can share

The legacy invocation and generic event protocols aggregate counts locally by
UTC day and normally upload daily while the tool is used. They have distinct
payloads and state:

- **Legacy invocation reporting** shares tool/version, an allowlisted command
  category, count, local/CI context, consent revision, and a tool/profile-scoped
  installation ID. Registration records consent time; installation and batch
  UUIDs encode their creation time. See the [invocation contract](docs/telemetry-api.md).
- **Generic event reporting** shares tool/version, metric, finite categorical
  dimensions, UTC day, count, local/CI context, and the explicit grant time.
  Installation and batch IDs are random hexadecimal identifiers with no
  embedded timestamp. See the [event-batch contract](docs/event-batches.md).

The [current event catalog](contracts/event-catalog.json) defines CLI invocation
counts for Ardo, Dalo, Ferrolex, and Palamedes, verified resource-download counts
by kind for Ferriki and by kind and language for Ferrolex, and Ferriki
language-use counts by language and explicit/dependency source. All shipped definitions use `opt_in`, full system context, and optional
project context. Full system context includes OS family and normalized version,
executable architecture, and CPU family; Linux also separates distribution,
distribution version, and kernel version. Raw hardware model strings are not
sent. The SDK checks collection policy before resolving system or project
context. Catalog definitions do not establish that consumer instrumentation is
already released.

When reliable repository metadata exists, both clients can include a SHA-256
hash of the normalized repository URL. This lets maintainers count reporting
repositories across clones, developers, and tools without receiving the URL.
**The hash is guessable from a known URL, so reporting is pseudonymous, not
promised anonymous.** Installation IDs are separate across tools.

The reporting payload excludes source code, command arguments, file paths,
repository URLs, usernames, machine names, environment contents, and skill
content or names. The [invocation contract](docs/telemetry-api.md) defines legacy
fields, and the [event-batch contract](docs/event-batches.md) owns generic fields.
The [project identity contract](docs/project-identity.md) explains the repository
hash.

The retention contract limits active usage reporting to 90 days, with physical
cleanup within another 24 hours and a seven-day maximum policy for ordinary
database backups. Deleting active data does not edit backups in place. Bunny
hosts the API and PlanetScale stores reporting data; infrastructure providers
also process network and security metadata under their own terms. See the
[retention and provider disclosure](docs/telemetry-retention.md) for those
boundaries.

These documents explain the implemented contract. They do not establish a
consumer's live settings or replace its released privacy notice. Production
activation requires the actual notice, provider configuration, and evidence in
the [operations runbook](docs/operations.md).

## What is ready

The version API, Rust and Node.js clients, consent-gated ingestion, deletion,
retention, and private maintainer reporting are implemented. The service builds
as a self-contained Bunny edge script; version-only operation needs no database
or telemetry configuration. Main-branch service deployments run through GitHub
Actions after automated checks.

Both libraries do nothing on import or construction. Consumer adoption and
production telemetry activation are separate steps. Private
[maintainer reporting](docs/reporting.md) requires explicit enablement, WorkOS
authorization, and a separate database login. Its counts describe participating
installations and repositories, not people or everyone who uses a tool.

The [unified client](docs/unified-client.md) adds one `record` API, verified
resource downloads, shared system collectors, and a persisted permission flow.
Its [generic event batches](docs/event-batches.md) are stored separately from
legacy invocation counts. The private dashboard has a separate metric-specific
event view with version, language/resource, and system breakdowns. The
[Node client](packages/node-client/README.md) provides a pure-JavaScript package
with ESM, CommonJS, declarations, and installed-package tests on Node.js 22, 24,
and 26. Both packages use one product version and
[release workflow](docs/releasing.md). Consumer rollout remains separate from
SDK implementation and publication.

[ADR 0010](docs/adr/0010-metrics-purposes-and-consent.md) records the implemented
service-statistics path and assessments for broader metrics. The generic
protocol supports an opt-out route, but the current shipped catalog contains no
production baseline metrics. Neither that mechanism nor the assessment enables
default-on client reporting. Durable historical summaries, public usage exports, and cross-tool profile
linking have separate explicit client permissions and default-disabled server
gates; see [monthly history](docs/monthly-history.md),
[public usage](docs/public-usage-consent.md),
[profile linking](docs/profile-linking.md), and the
[current activation state](docs/evidence/2026-10-28-additional-permissions.md)
(production gates enabled October 28, 2026). SDK support does not establish that
a consumer has enabled them or that a verified public summary exists.

## Try the service locally

Use the Node version in [.node-version](.node-version) and the pnpm version in
[package.json](package.json). No credentials are needed for this version-only
setup:

```sh
pnpm install --frozen-lockfile --ignore-scripts
pnpm check
pnpm dev
```

The server listens on `http://127.0.0.1:8787`. In a second terminal:

```sh
curl -i http://127.0.0.1:8787/v1/versions/dalo/github/stable
curl -i http://127.0.0.1:8787/health
```

`pnpm check` verifies formatting, types, synthetic tests, bundling, and SDK
registration in a local runtime harness. HTTP tests use ephemeral loopback
ports and do not contact public sources. The separate `pnpm smoke:upstreams`
command performs an opt-in, read-only check of the public oss-metrics snapshot.

`pnpm build` produces `dist/edge.js` for Bunny and `dist/service.js` with an
exported `createHandler` for integration; both have no external imports. The
[version API reference](docs/version-api.md) covers response and cache behavior.

## Rust and Node.js side by side

Both clients implement the same product contracts. This table and the
[paired examples](docs/client-comparison.md) are the integration entry point:
each task shows Rust followed by Node.js, including deliberate differences.

| Task                                                                                                                             | Rust                                                                                                                                         | Node.js                                                                                                                |
| -------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------- |
| [Quick start for a new CLI](docs/client-comparison.md#quick-start-for-a-new-cli) ([register the tool](docs/add-a-tool.md) first) | `cli::HostedCliConfig`, `run_telemetry`, `handle_internal_workers`                                                                           | `HostedCliConfig`, `runTelemetryCommand`, `CliClient`                                                                  |
| [Online service choices](docs/client-comparison.md#choose-online-services-per-tool)                                              | `HostedCliConfig::with_online_services`, `offer_hosted_opt_in_reminder`                                                                      | `onlineServices: true`, `offerHostedOptInReminder`                                                                     |
| [Independent update checks](docs/client-comparison.md#check-for-updates)                                                         | `UpdateClient::check`, `UpdateClient::for_ci`, `spawn_ci_background_check`                                                                   | `UpdateClient.check`                                                                                                   |
| [Tool-scoped repository–device statistics](docs/client-comparison.md#include-a-tool-scoped-repositorydevice-statistic)           | `UpdateClient::check_with_repository_origin`                                                                                                 | `UpdateClient.check` with `repositoryOrigin`                                                                           |
| [Service-statistics eligibility](docs/service-statistics.md)                                                                     | `cli::ServiceStatisticsPolicy`, `HostedCliConfig::service_statistics_policy`                                                                 | `serviceStatisticsPolicy`                                                                                              |
| [Delegated `telemetry` subcommand & CLI helpers](docs/client-comparison.md#delegate-the-telemetry-subcommand)                    | `cli::execute_telemetry`, `execute_telemetry_with_dry_run`, optional `clap` feature `cli::TelemetryCommand`; shared wording and `blocked_by` | `runTelemetryCommand`; same wording and `blocked_by`                                                                   |
| [Ordinary consent and spaced reminders](docs/client-comparison.md#ask-for-reporting-permission)                                  | `request_opt_in`, `request_opt_in_reminder`                                                                                                  | `requestOptIn`, `requestOptInReminder`                                                                                 |
| [Hosted reminders](docs/client-comparison.md#reporting-settings-and-project-context)                                             | `request_hosted_opt_in_reminder`, `cli::offer_hosted_opt_in_reminder`                                                                        | `requestHostedOptInReminder`, `offerHostedOptInReminder`                                                               |
| [Consent-gated repository context](docs/client-comparison.md#supply-optional-repository-context-lazily)                          | `with_project_context`, `with_project_directory`                                                                                             | Lazy `projectContext`, cached `projectDirectory`                                                                       |
| [Hosted reporting and per-session counters](docs/client-comparison.md#use-hosted-reporting-from-a-library)                       | `Client::hosted`, `record_once`                                                                                                              | `hostedReportingClient`, `recordOnce`                                                                                  |
| [Hosted CI reporting](docs/client-comparison.md#use-hosted-reporting-from-a-library)                                             | `Client::hosted_for_ci`, `enable_ci_reporting`                                                                                               | `hostedCiReportingClient`, `enableCiReporting`                                                                         |
| [Default state, profile, and cache roots](docs/environment-variables.md)                                                         | `cli::default_state_root`, `default_shared_profile_root`, `default_cache_root`                                                               | `defaultReportingStateRoot`, `defaultSharedProfileRoot`, `defaultCacheRoot`                                            |
| [Registered counters and background handoff](docs/client-comparison.md#record-an-actual-invocation)                              | `record`, `flush_in_background`; host handles worker entry                                                                                   | `record`, `flushInBackground`; package owns worker                                                                     |
| [Status and redacted preview](docs/client-comparison.md#inspect-and-change-settings)                                             | `status`, `preview`                                                                                                                          | `status`, `preview`                                                                                                    |
| [Withdrawal, disable, and deletion](docs/client-comparison.md#inspect-and-change-settings)                                       | `set_opt_in`, `set_disabled`, `delete`                                                                                                       | `setOptIn`, `setDisabled`, `delete`                                                                                    |
| [Verified downloads](docs/client-comparison.md#download-and-dispose-of-a-verified-resource)                                      | `download`; shared resource ID grammar, temporary file removed on drop                                                                       | `download`; same ID grammar, `close` or async disposal                                                                 |
| [Direct asset policy](docs/client-comparison.md#download-from-a-mirror-without-reporting-state)                                  | Standalone `download`, `with_retries`, `with_user_agent`, `with_platform_trust`                                                              | Standalone `download`, `retry`, `userAgent`, host proxy and CA settings                                                |
| [Signed downloads](docs/client-comparison.md#download-a-pinned-resource-through-a-signed-link)                                   | `SignedResource`, `download_signed`                                                                                                          | `SignedResource`, `downloadSigned`                                                                                     |
| [Monthly history and public usage](docs/client-comparison.md#request-separate-history-and-publication-permissions)               | Separate request (including `_in_settings`)/status/sync methods for each                                                                     | Separate request (including `InSettings`)/status/sync methods for each                                                 |
| [Shared v2 profile linking and reset](docs/client-comparison.md#link-and-reset-a-shared-v2-profile)                              | Explicit `_v2` methods (unsuffixed methods are legacy v1)                                                                                    | Explicit linking/reset methods                                                                                         |
| [CLI lifecycle composition](docs/client-comparison.md#compose-the-command-lifecycle)                                             | Optional synchronous `cli::CliClient`; ask, enable, and check for updates on `Client` and `UpdateClient` (or `HostedCliConfig`)              | Optional asynchronous `CliClient`, which also offers `requestReportingOptIn`, `enableReporting`, and `checkForUpdates` |

### Updates without reporting

The same update-only task in each language. Examples reflect the current source;
use a matching product release containing the shown APIs. Supply a private cache
path for the current platform and replace the synthetic origin with the host's
endpoint. Neither example constructs a reporting client or grants usage consent.

**Rust**

```rust
use app_tracking::{Mode, Tool, UpdateClient};

fn main() -> Result<(), Box<dyn std::error::Error>> {
    let updates = UpdateClient::new(
        "https://updates.example.com",
        "/private/example-tool/updates",
        Tool::new("ardo", "1.0.0", "github", "stable")?,
    )?.with_service_metrics(false);
    if let Ok(Some(update)) = updates.check(Mode::Enabled) {
        eprintln!("Update {}; see {}", update.latest_version, update.release_url);
    }
    Ok(())
}
```

**Node.js (ESM)**

```js
import { UpdateClient } from "@sebastian-software/app-tracking";

const updates = new UpdateClient({
  origin: "https://updates.example.com",
  cacheRoot: "/private/example-tool/updates",
  tool: "ardo",
  version: "1.0.0",
  distribution: "github",
  serviceMetrics: false,
});
try {
  const update = await updates.check("enabled");
  if (update) console.error(`Update ${update.latestVersion}; see ${update.releaseUrl}`);
} catch {
  // An advisory check must preserve the host command's output and exit status.
}
```

Both preserve the 200 ms network budget, local SemVer comparison, backoff, and
notice throttling. Rust is synchronous; Node returns a promise and supports
`AbortSignal`. Update caches and reporting state are separate between runtimes;
one host-owned check boundary avoids duplicate wrapper/native notices. The
[comparison guide](docs/client-comparison.md) continues with consent, invocation
recording, settings, downloads, additional permissions, and command completion.

## Integrate or contribute

For a Rust tool, start with the [crate README](crates/app-tracking/README.md),
then follow the [unified client guide](docs/unified-client.md). The SDK's explicit
`request_opt_in(reason)` call presents its shared explanation and saves the
answer for the tool/service/profile. The host chooses a suitable interactive
point, supplies the reason and privacy/settings link, maps process restrictions,
and exposes control commands. Construction, `record`, and `download` do not
prompt automatically; a changed metric scope needs a fresh permission request.
Legacy consent is not imported into the new client.

For a Node.js tool, use the [Node client guide](packages/node-client/README.md).
Its pure JavaScript bundles need no native addons. Node and Rust use separate
state and permission namespaces; grants and credentials are never copied.

Changes to shared client behavior must cover both implementations. Follow the
[client parity rules and known gaps](docs/client-parity.md) when contributing.
Keep the capability table and both language examples current in the same PR.
Mark an intentional difference explicitly rather than leaving an empty language
section; shared behavior is still verified by the fixtures in `contracts/`.

The [update integration guide](docs/rust-client.md) and
[legacy telemetry guide](docs/rust-telemetry-client.md) remain available for
existing APIs. Adopt generic reporting only after its service migration and
runtime grants are deployed; the [deployment runbook](docs/deployment.md)
describes service-first rollout and verification.

Questions, corrections, and integration ideas are welcome in
[GitHub issues](https://github.com/sebastian-software/app-tracking/issues).
Report vulnerabilities privately as described in the [security policy](SECURITY.md),
and see the [contributing guide](CONTRIBUTING.md) for setup and checks.
Current work is tracked in individual issues; the
[historical delivery roadmap](https://github.com/sebastian-software/app-tracking/issues/17)
is retired and kept only for reference. Repository work uses
[US English](docs/adr/0001-english-project-language.md); examples use synthetic
identifiers rather than real telemetry or private infrastructure details.

### Developer documentation

| Looking for…                       | Start here                                                                                                                                                                                                  |
| ---------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| The same task in Rust and Node.js  | [Paired client examples](docs/client-comparison.md), [parity rules and exceptions](docs/client-parity.md)                                                                                                   |
| Unified metrics and downloads      | [Unified client](docs/unified-client.md), [event batches](docs/event-batches.md), [current catalog](contracts/event-catalog.json)                                                                           |
| Terms and design decisions         | [Glossary](GLOSSARY.md), [ADRs](docs/adr/README.md), [RFCs](docs/rfcs/README.md)                                                                                                                            |
| Client environment variables       | [Environment variable reference](docs/environment-variables.md)                                                                                                                                             |
| Contributing and security reports  | [Contributing guide](CONTRIBUTING.md), [security policy](SECURITY.md)                                                                                                                                       |
| Consent, fields, and data lifetime | [Consent](docs/telemetry-consent.md), [API](docs/telemetry-api.md), [retention](docs/telemetry-retention.md), [project identity](docs/project-identity.md)                                                  |
| Service architecture and adoption  | [Service and data model](docs/rfcs/0001-service-api-and-data-model.md), [client and measurement](docs/rfcs/0002-client-consent-and-measurement.md), [migration](docs/rfcs/0003-deployment-and-migration.md) |
| Deployments and releases           | [Deployment](docs/deployment.md), [credentials](docs/credential-inventory.md), [product releases](docs/releasing.md), [operations](docs/operations.md)                                                      |
| Storage and ingestion evidence     | [Storage proof](docs/storage-proof.md), [ingestion](docs/telemetry-ingestion.md), [deletion and retention lifecycle](docs/telemetry-lifecycle.md)                                                           |
| Private maintainer statistics      | [Reporting guide](docs/reporting.md)                                                                                                                                                                        |
| Public project website             | [Preview, deployment, and linking guide](docs/website.md)                                                                                                                                                   |

## Related projects

- [Dalo](https://github.com/sebastian-software/dalo/issues/1001) supplied the
  originating requirements for shared update checks and reporting.
- [version-service](https://github.com/sebastian-software/version-service)
  provides the earlier update-service experience.
- [oss-metrics](https://github.com/sebastian-software/oss-metrics) supplies public
  release snapshots for version delivery. Any future export of usage aggregates
  is a separate decision.

## License

Available under [MIT](LICENSE-MIT) or [Apache-2.0](LICENSE-APACHE), at your
option. [ADR 0007](docs/adr/0007-dual-license.md) records the decision.
[Third-party notices](THIRD_PARTY_NOTICES.md),
[authentication notices](AUTH_NOTICES.md), and
[database driver notices](STORAGE_PROOF_NOTICES.md) cover bundled dependencies.
