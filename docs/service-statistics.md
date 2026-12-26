# Functional service statistics

The goal is useful measurement across the widest supportable population without
an unnecessary permission dialog. This path counts functional requests that
already reach app-tracking and emits no extra client request. Basic route
counts are independent of usage grants. The [measurement decision](adr/0010-metrics-purposes-and-consent.md) owns
the broader assessment and accepted uncertainty.

In the [managed online services flow](client-comparison.md#choose-online-services-per-tool),
checks require a saved choice. A functional-only check carries DNT and a generic
User-Agent. The SDK asks separately about platform and version counts, the
repository–device pair and ordinary usage. The standalone update APIs rely on
the host to enforce that policy.

## Implemented scope

For a valid catalog version route, count the returned `200`, `304`, or `503`.
Store only server UTC day, reviewed tool/distribution/channel, response status,
and aggregate counts. Each `200` or `304` for a stale snapshot increments
`stale_count` within its HTTP total. This subset must not be added to the total.
Older deployments counted only totals, so zero recorded stale responses before
rollout does not establish historical freshness. Eligible
catalog tool requests (`ardo`, `dalo`, `ferrolex`, `palamedes`, and future catalog tools)
also increment separate per-tool counters keyed by tool ID, server UTC day, and
the running stable version. Rust and Node send `<Product>/<version>` (using the
tool's canonical product token, e.g., `Palamedes/2.1.1`, `Dalo/1.4.2`,
`Ardo/0.9.0`) when service statistics are allowed. The service accepts only that
exact User-Agent shape for the requested route's tool and three canonical
decimal version components within plausible release bounds (`0.0.1` through
`99.99.999`, excluding `0.0.0`), enforced by both the service parser/storage
adapter and the database before recording a version bucket. Older clients,
mismatched products, prereleases, implausible version numbers, and custom build
metadata still increment the base route counter but are excluded from the
version breakdown.

Eligible clients also attach the OS platform and version, for example
`Dalo/1.4.2 (macos/15.5)` or `Palamedes/2.1.1 (macos/15.5)`. The OS breakdown
counts a bounded macOS product version, Windows release with build number, or a
reviewed Linux distribution and its release version, with at most three numeric
components. For Linux, the client reads the distribution and release from
`/etc/os-release`. Missing versions are grouped as `unknown`. Unknown Linux
distributions and other platforms use a family label with an unknown version.
The server counts OS labels per tool and UTC day in a separate aggregate. The
database does not store a joint version and OS breakdown. The raw User-Agent, IP
address, request timestamp, and installation or repository identifiers are never
stored in these counters.
Invalid requests, health, admin, and telemetry requests are excluded.

After the OS label, current clients append `; ci=0` or `; ci=1`. They check the
unified allowlisted CI flags (`CI`, `CONTINUOUS_INTEGRATION`, `GITHUB_ACTIONS`,
`GITLAB_CI`, `BUILDKITE`, `CIRCLECI`, `JENKINS_URL`, `TF_BUILD`). A false value
means that no recognized CI flag was set. Older client requests without this
field do not contribute to the CI breakdown. Node-based update checks and npm
launchers (via `APP_TRACKING_NPM_NODE_MAJOR`, with `PALAMEDES_NPM_NODE_MAJOR`
retained as a fallback for `palamedes`) supply only their Node.js major as
`; nodejs/24`. A directly launched native binary has no Node.js major. The
aggregates do not retain environment values or CI provider labels. CLIs can
check for updates silently in CI using a short-lived detached background worker
(`cli::UPDATE_WORKER_ARGUMENT`) and a separate CI cache (`UpdateClient::for_ci`).

Each daily group caps at one trillion requests. Each per-tool breakdown
(version, platform, and context) has at most 128 distinct buckets per UTC day,
and repository–device tracking accepts at most 4,096 distinct pairs per tool
per UTC day. These daily caps are **first come, first served**: once a day's
128 buckets or 4,096 pairs are filled (including by unusual or unauthenticated
client-supplied values within the accepted syntax), additional distinct values
for that UTC day are not recorded in that breakdown while already-seen buckets
and the base route count continue to increment. Optional breakdown writes run
in isolated subtransactions so lock contention or a statement timeout on a
breakdown never prevents the base route count, and already-recorded
repository–device pairs short-circuit via an existence check before taking the
per-tool cap lock. The shared base row is written last, so concurrent requests
wait on its row lock only for the end of each transaction. A request whose base
count fails keeps none of its breakdowns. Counters are
retained for 24 calendar months, excluded from reads on expiry, and removed by bounded
maintenance. These service groups contain no individual history to link or
delete. They do not enter monthly history, cross-tool profiles, or public-usage
publication.

`DNT: 1` and `Sec-GPC: 1` exclude a request from optional statistics.
`UpdateClient::with_service_metrics(false)` sends DNT while preserving updates;
the host maps its analytics disable setting, saved personal `disabled` veto, and
`DO_NOT_TRACK` to this builder (centralized in `ServiceStatisticsPolicy` /
`serviceStatisticsPolicy`). Rust's `HostedCliConfig::update_client()` and
Node's `CliClient` apply this policy before each update request and fail closed
when saved state cannot be read. The service statistics control works both locally
and in CI, and a saved personal `disabled` veto also suppresses CI service
statistics. Declining additional local reporting does not disable these
aggregate functional-request statistics; use `<tool> telemetry disable` or the
independent service-statistics opt-out. The hosted in-tool notice
(`contracts/hosted-reporting-notice.json`) summarizes these fields, the
repository–device hash, and the opt-outs, and `<tool> telemetry status` reports
them as "Update-check statistics". `APP_TRACKING_SERVICE_STATISTICS=0`
(or `false`, `off`, `no`, `disabled`) is the shared opt-out for every tool
whose host evaluates this policy; see the
[environment variable reference](environment-variables.md).

## Repository–device pairs

Catalog tools can attach one combined hash after explicit permission for the pair.
An absent choice or an old reporting grant never permits it. It adds the hash to an existing eligible version
request. The SDK reads the Git origin lazily and uses the same
[Git URL normalization](project-identity.md) as the opt-in project lookup. The
input must be an unambiguous supported Git origin. The SDK reads
`/etc/machine-id` on Linux, `IOPlatformUUID` on macOS, or the Windows
`MachineGuid`. When either input is unavailable, the check proceeds without the
pair. The SDK computes SHA-256 over the UTF-8 bytes of
`<tool>-repository-device-v1`, a NUL separator, the machine ID as 32 lowercase
hex digits, another NUL, and the canonical repository. Scoping the domain prefix
per tool keeps existing Palamedes counts intact while keeping hashes unlinkable
across tools. The raw origin and machine identifier stay local.

The service stores the pseudonymous hash with its tool ID and UTC reporting day
in `app_tracking.tool_repository_devices_v1`. The dashboard calculates the
number of distinct pairs per tool in the selected period within the most recent
30 UTC days. Expired days are excluded from reads and removed through bounded
maintenance. The table accepts at most 4,096 pairs per tool per day. Client-side
update caching, missing metadata, ephemeral CI machines, shared machines or
cloned IDs, and the cap limit coverage. Counts represent observed pairs. The
dashboard returns only counts, and the hash does not enter the opt-in or public
reporting streams.

`<tool> telemetry disable` and the service-statistics veto prevent collection.
The pair is independent of the usage decision. Opt-in usage reports
use their separate repository hash and reporting profile. Network and processor
disclosures apply to the version request that carries the pair.
[ADR 0013](adr/0013-repository-device-statistic-basis.md) describes the earlier pre-decision design.

## Assessment and limits

The base route counters use values needed to answer the requested lookup and
response categories generated by the service. They initiate no additional
terminal storage/access for analytics. This follows the distinction in
[LfDI Baden-Wuerttemberg's FAQ, section 3.1](https://www.baden-wuerttemberg.datenschutz.de/faq-zu-cookies-und-tracking-2/)
between automatically received requests and actively obtaining more device
information. The March 2022 FAQ is supporting guidance, not a CLI-specific
ruling; read it with the [DSK's November 2024 guidance, paragraphs 13-15 and 88-95](https://www.datenschutzkonferenz-online.de/media/oh/OH_Digitale_Dienste.pdf).

The purpose is to understand demand for delivery routes and maintain service
availability. Immediate grouping avoids user profiles. This supports using
legitimate interests for incidental personal-data processing before aggregation,
subject to actual transparency, necessity, balancing, and processor duties.
This is an engineering/legal assessment, not approval by an authority. Network
providers still process connection metadata. The route and platform counts
use aggregate dimensions. The repository–device statistic has its own
limited retention and separate storage described above. Processor, region, transfer, logging, and public
privacy disclosures must cover that processing. The collection switch is an
operator setting, not consent from the people using a tool.

The repository–device pair adds a device read that the lookup itself does not
need. The current hosted policy requires an affirmative choice before
discovering the Git origin or reading the machine ID for this statistic. This
changes the premise of [ADR 0013](adr/0013-repository-device-statistic-basis.md).
Review the shared privacy notice and the tool's actual network paths before
rolling out the managed flow.

The running-version breakdown uses the version already compiled into the
binary, without a separate request or system probe. The client deliberately
transmits that field for aggregate release-adoption and security-update
measurement. The base route assessment does not establish a legal basis for
this additional field. The OS breakdown also reads data from the device and
has a distinct collection purpose, compatibility and support planning. The CI
flag distinguishes development and automation environments, and the Node.js
major informs runtime support. Review these client-supplied fields for the
intended markets and disclose them before distributing clients that send them.

A new CLI analytics request is a different acquisition path. Command/version
or local language-use reporting needs a separate assessment even without an
identifier. Current rich events retain their opt-in route. U01-U13 in the
measurement decision explain the narrower candidates and contrary evidence.

## Coverage and delivery

The unit is **version requests handled by the Edge Script**. The private API
keeps the existing `origin_version_requests` unit identifier. Each per-tool version breakdown shows the
mix of stable versions among requests that carry a valid version. One install
can contribute multiple checks, and older clients contribute no version
breakdown. The server does not attest the reported version. Distribution
aliases label the requested route.

When enabled, the Edge Script runs before Bunny's CDN cache. It uses the
[Bunny Cache API](https://bunny.net/docs/scripting/cache) for release
metadata, and records the validated fields of each eligible request even on a
script-cache hit. An older post-cache deployment counts only requests that
miss its CDN cache. Client cache hits, offline use, opt-outs, runner/isolate
teardown, the eight-pending-write limit, and storage failures reduce coverage.
Anonymous clients can generate traffic; counts do not authenticate human use.

Writes use [Bunny's documented `Bunny.v1.waitUntil`](https://bunny.net/docs/scripting/runtime),
a one-second network cancellation signal, and no application retry. Unknown
commit outcomes must not increment twice. A missing background runtime hook
disables collection. Statistics failures cannot change the update response or
its cache/ETag behavior. Accounting is best effort. A failed write emits only
the fixed `service_statistics_write_failed` label at most once per minute
per isolate. Observations dropped at the eight-pending-write limit are counted,
and `service_statistics_dropped count=<n>` reports that count at most once per
minute per isolate, so bursts or a slow database show up as undercounting. No
request values or database error text appear in either message.

## Deployment and private reads

Migration `0013-service-statistics.sql` adds the route counters, migrations
`0015`–`0018` add the initial Palamedes tables, and migration
`0019-tool-service-statistics.sql` generalizes extended breakdowns and 30-day
repository–device pairs to all catalog tools (`tool_version_requests_v1`,
`tool_platform_requests_v1`, `tool_context_requests_v1`, and
`tool_repository_devices_v1`) while migrating historical Palamedes rows and
preserving legacy `count_palamedes_*` functions during rollout/rollback. Runtime
gets constrained writes via `count_version_request_v1` and
`count_tool_service_request_v1` (plus legacy `count_palamedes_*` wrappers).
Migration `0026-stale-version-counts.sql` adds the subset and the runtime
function `count_stale_version_request_v1`. The function records the total,
optional breakdowns, and subset in one transaction. Reapply the runtime grants
before publishing the new handler. Rollback keeps the original counters working.
Reporting gets only the aggregate read `admin_service_requests_v1`.
Neither gets table access or the other role's capability. Migration `0013`
prevents opt-out event definitions from selecting device/project collectors,
and migration `0022-storage-ingestion-maintenance-hardening.sql` adds
subtransaction isolation, fast-path pair lookups, and tighter version bounds for
`count_tool_service_request_v1`, as well as silent drops when a shared tool-wide
opt-out baseline event quota is exhausted so legitimate clients are not errored
with `count_limit`.

1. Publish the [English](https://app-tracking.sebastian-software.com/privacy#tool-version-statistics)
   and [German](https://app-tracking.sebastian-software.de/privacy#tool-version-statistics)
   disclosures and confirm that both live pages show the version statistics section.
2. Set `APP_TRACKING_SERVICE_METRICS_ENABLED=1` and run the normal main
   deployment. Confirm that its runtime configuration step reports
   `"service_metrics_enabled":true`. The deployment verifies
   `EdgeScriptExecutionPhase=2` and probes both a script-cache HIT and ETag
   revalidation without counting test traffic.
3. Use the reporting read check to verify aggregate database access. Then open
   **Version requests** in the private dashboard, verify the first real counts,
   and record the first observed date. Empty dates have no established
   collection coverage. Deployment probes send `DNT: 1` so they do not
   contribute to the totals.

The version requests switch is independent of `APP_TRACKING_TELEMETRY_ENABLED`. `configure-telemetry.ts`
applies migrations and grants when either path is enabled. An unset switch
leaves existing deployments off. Rollback requires both the artifact and the
current switch to support collection. Editing these files performs no deployment.

`GET /v1/admin/service-requests?from=2026-10-01&until=2026-10-29&tool=all`
uses existing WorkOS session and same-origin checks. `from` is inclusive,
`until` exclusive, with at most 90 days per query; query 24-month history in
bounded windows. Tools are `all` or any tool registered in `src/catalog.ts`
(`ardo`, `dalo`, `ferrolex`, `palamedes`). Other parameters, including client/CI/project
filters, are rejected. Results contain `schema_version`, `period`, `scope`,
`coverage`, and aggregate `rows` with decimal-string counts, plus generalized
`versions` (`{ tool_id, version, count }`), `platforms` (`{ platform, count }`),
`context` (`{ context, count }`), and `repository_devices` (`{ tool_id, count }`,
distinct pairs per tool within the requested period and the last 30 UTC days).
Expired windows return `outside_retention`. The authenticated dashboard's
**Version requests** report uses this API.
