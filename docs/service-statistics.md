# Functional service statistics

The goal is useful measurement across the widest supportable population without
an unnecessary permission dialog. This path counts functional requests that
already reach app-tracking and emits no extra client request. Basic route
counts are independent of usage grants. The [measurement decision](adr/0010-metrics-purposes-and-consent.md) owns
the broader assessment and accepted uncertainty.

## Implemented scope

For a valid catalog version route, count the returned `200`, `304`, or `503`.
Store only server UTC day, reviewed tool/distribution/channel, response status,
and aggregate count. Each request increments a shared group directly. Eligible
Palamedes requests also increment a separate counter keyed by server UTC day
and the running stable version. Rust and Node send `Palamedes/<version>` when
service statistics are allowed. The service accepts only that exact
User-Agent shape and three canonical decimal version components from 0 to 9999. Older clients, other products, prereleases, and custom build metadata
are excluded from the version breakdown.

Eligible Palamedes clients also attach the OS platform and version, for example
`Palamedes/2.1.1 (macos/15.5)`. The OS breakdown counts a bounded macOS product
version, Windows release with build number, or a reviewed Linux distribution and
its release version, with at most three numeric components. For Linux, the
client reads the distribution and release from `/etc/os-release`. Missing
versions are grouped as `unknown`. Unknown Linux distributions and other
platforms use a family label with an unknown version. The server counts OS
labels by UTC day in a separate aggregate. The database does not store a joint
Palamedes-version and OS breakdown. The raw User-Agent, IP address,
request timestamp, and installation or repository identifiers are never
stored in these counters.
Invalid requests, health, admin, and telemetry requests are excluded.

After the OS label, current clients append `; ci=0` or `; ci=1`. They check
the same allowlisted environment flags as Palamedes. A false value means that
no recognized CI flag was set. Older client requests without this field do
not contribute to the CI breakdown. Node-based update checks and the Palamedes
npm launcher supply only their Node.js major as `; nodejs/24`. A directly
launched native binary has no Node.js major. The aggregates do not retain
environment values or CI provider labels. New Palamedes releases check for
updates by default in CI, using a short-lived background worker and a separate
CI cache. A runner can stop the worker during cleanup. Earlier releases require
`PALAMEDES_UPDATE_CHECK=1` to check in CI.

Each daily group caps at one trillion requests. Each Palamedes breakdown has
at most 128 distinct buckets per UTC day. The base route count still includes
otherwise eligible requests when a limit is reached. Counters are
retained for 24 calendar months, excluded from reads on expiry, and removed by bounded
maintenance. These service groups contain no individual history to link or
delete. They do not enter monthly history, cross-tool profiles, or public-usage
publication.

`DNT: 1` and `Sec-GPC: 1` exclude a request from optional statistics.
`UpdateClient::with_service_metrics(false)` sends DNT while preserving updates;
the host maps its analytics disable setting and `DO_NOT_TRACK` to this builder.
For eligible Palamedes checks the SDK reads only the allowlisted CI flags
and the bounded Node.js major from the npm launcher or Node process. The
service statistics control works both locally and in CI. Declining additional local reporting does not disable these aggregate
functional-request statistics; use the independent service-statistics opt-out.

## Palamedes repository–device pairs

Palamedes can attach one combined hash in standard mode, while there is no
personal reporting decision. It adds the hash to an existing eligible
version request. The SDK reads the Git origin lazily and uses the same
[Git URL normalization](project-identity.md) as the opt-in project lookup.
The input must be an unambiguous supported Git origin. The SDK reads
`/etc/machine-id` on Linux, `IOPlatformUUID` on macOS, or the Windows
`MachineGuid`. When either input is unavailable, the check proceeds without
the pair. The SDK computes SHA-256 over the UTF-8 bytes of
`palamedes-repository-device-v1`, a NUL separator, the machine ID as 32
lowercase hex digits, another NUL, and the canonical repository. The raw
origin and machine identifier stay local.

The service stores the pseudonymous hash with its UTC reporting day in a
separate table. The dashboard calculates the number of distinct pairs in
the selected period within the most recent 30 UTC days. Expired days are
excluded from reads and removed through bounded maintenance. The table
accepts at most 4,096 pairs per day. Client-side update caching, missing
metadata, ephemeral CI machines, shared machines or cloned IDs, and the cap
limit coverage. Counts represent observed pairs. The dashboard returns only
a count, and the hash does not enter the opt-in or public reporting streams.

`pmds telemetry disable` and the service-statistics veto prevent collection.
A personal decline, withdrawal, or opt-in omits the pair. Opt-in usage
reports use their separate repository hash and reporting profile. Network
and processor disclosures apply to the version request that carries the
pair. Review the additional end-device access and the basis for processing
before distributing a client that sends the pair.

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
keeps the existing `origin_version_requests` unit identifier. The Palamedes breakdown shows the
mix of stable versions among requests that carry a valid version. One install
can contribute multiple checks, and older clients contribute no version
breakdown. The server does not attest the reported version. Distribution
aliases label the requested route.

When enabled, the Edge Script runs before Bunny's CDN cache. It uses the
[Bunny Cache API](https://bunny.net/docs/scripting/cache) for fresh release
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
per isolate. No request values or database error text appear in that message.

## Deployment and private reads

Migration `0013-service-statistics.sql` adds the route counters and
`0015-palamedes-version-statistics.sql` and
`0016-palamedes-platform-statistics.sql`, `0017-palamedes-context-statistics.sql`,
and `0018-palamedes-repository-device-statistics.sql` add the Palamedes statistics. Runtime gets constrained writes via
`count_version_request_v1`, `count_palamedes_version_request_v1`,
`count_palamedes_platform_request_v1`, `count_palamedes_context_request_v1`,
and `count_palamedes_repository_device_request_v1`. Reporting gets only the aggregate read
`admin_service_requests_v1`.
Neither gets table access or the other role's capability. The migration also
prevents opt-out event definitions from selecting device/project collectors.

1. Publish the [English](https://sebastian-software.com/privacy#tool-version-statistics)
   and [German](https://sebastian-software.de/privacy#tool-version-statistics)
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
bounded windows. Tools are `all`, `ardo`, `dalo`, or `palamedes`. Other
parameters, including client/CI/project filters, are rejected. Results contain
`schema_version`, `period`, `scope`, `coverage`, and aggregate `rows` with
decimal-string counts. For `all` and `palamedes`, `palamedes_versions` and
`palamedes_platforms` show separate totals per running version and operating
system across the selected period. `palamedes_context` contains separately
counted `ci/yes`, `ci/no`, and `nodejs/<major>` labels.
`palamedes_repository_devices` is the decimal-string count of distinct pairs
within the requested period and the last 30 UTC days. Expired windows
return `outside_retention`. The
authenticated dashboard's **Version requests** report uses this API.
