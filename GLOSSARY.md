# App tracking

App tracking covers release discovery, aggregate service statistics, and
voluntary usage measurement for developer tools. A tool, an installation, a
project, and a person are different things.

## Language

**Functional service statistics**:
Shared counts of existing functional requests, reduced directly to reviewed
route/day/response categories. The route counts need no extra device access.
By default, eligible clients also send their running version, OS and OS
version, a CI flag, and a Node.js major, and standard-mode tools can add a
tool-scoped repository–device hash derived from the machine ID. These measure
service demand and remain separate from opt-in local usage observations. See
the [service-statistics contract](docs/service-statistics.md).

**Standard mode**:
The default operating state before a user has recorded a personal usage
reporting decision (`undecided`, with neither opt-in collection nor a saved
disable or pending deletion). In standard mode, eligible catalog tools may
attach a tool-scoped repository–device hash to due version checks when service
statistics are allowed.

**Repository–device pair**:
A tool-scoped pseudonymous SHA-256 hash derived locally from the OS machine ID
and a normalized Git origin (`<tool>-repository-device-v1\0...`), attached to
eligible version checks in standard mode and retained for 30 UTC days to count
distinct observed pairs per tool without linking across tools. Raw machine IDs
and origins stay local.

**Tool**:
A product whose releases and usage are measured, such as Dalo or Palamedes.
_Avoid_: Project, app instance

**Installation**:
A local tool setup in a user profile. An installation is not necessarily one
person, device, or executable copy.
_Avoid_: User, visitor

**Reporting installation**:
An installation that participates in usage reporting after explicit consent.

**Project**:
A repository used with a tool. Clones and worktrees of the same repository
represent one project; a distinct fork represents a different project.
_Avoid_: Tool, directory name, package name

**Reporting project**:
A project represented in accepted usage reports during a stated period.

**Maintainer**:
A person explicitly authorized to inspect private tool usage statistics.
Maintainer access is distinct from an installation's permission to submit reports.

**Invocation**:
One execution of the tool's command entry point. A wrapper and the native
binary it launches do not constitute two invocations.

**Component invocation**:
One explicit dispatch of a tool or plugin within a host tool. It is a separate
observation from the host's command invocation and from internal per-file work.

**Catalog load**:
A catalog resource consumed by a process. A load does not necessarily involve
a network request, and repeated loads are not necessarily different catalogs.

**Service request**:
An actual request to an operated online endpoint, including requests served
from a shared cache. It is not evidence of a local command or unique user.

**Usage report**:
A set of locally summarized observations. Legacy reports contain invocation
counts; generic reports retain each registered metric's observation unit.

**Unified client**:
The current Rust (`app_tracking::client::Client`) and Node.js (`Client`) SDK
supporting registered generic event batches, verified and signed downloads,
shared system collectors, consent reminders, additional permissions, and shared
v2 profile linking. Uses `events-v1` (Rust) and `node-events-v1` (Node) state
namespaces.

**Legacy client**:
The earlier Rust-only invocation-reporting client (`app_tracking::telemetry::Client`)
implementing `telemetry-v1` invocation batches and UUIDv7 installation/batch IDs.
Kept compatible for existing callers; its consent and state are never imported
into the unified client.

**Hosted reporting**:
Configuration wired to the shared Sebastian Software app-tracking service origin,
default state paths, shared disclosures, and environment policy (via
`Client::hosted`, `HostedCliConfig`, `hostedReportingClient`, or
`runTelemetryCommand`).

**Metric**:
A registered measurement with a stable ID, observation unit, collection route,
and allowed dimensions. A generic counter is not automatically a CLI invocation.

**Resource descriptor**:
The caller's resource identity, URL, expected byte length, and SHA-256, with an
optional registered download observation. It does not define cache placement.

**Verified download**:
A completed transfer whose length and digest match its resource descriptor.
It is distinct from a cache read or subsequent use of the resource.

**Closed batch**:
An immutable snapshot of summarized usage submitted as one operation. A retry
represents that same operation, not newly observed activity.

**Receipt**:
The retained acknowledgement that a particular batch was accepted. Receiving
a receipt again does not add usage or mean its underlying data is still retained.

**Consent grant**:
An affirmative decision covering a documented reporting purpose and data scope.
A grant is distinct from an update setting or permission to run the tool.

**Consent revision**:
A versioned string identifying the exact disclosure and data scope covered by a
grant (such as `telemetry-v1`, `monthly-history-v1`, `public-usage-v1`, or
`profile-linking-v1`). Unknown or retired revisions stop collection until a
fresh grant is recorded.

**Isolated CI state**:
A dedicated, existing, private per-job state directory that does not overlap
personal state, required alongside a recognized CI environment flag,
`APP_TRACKING_CI=telemetry-v1`, and an explicit operator grant before CI usage
reporting can run.

**Monthly history**:
Separately permitted, screened monthly usage summaries retained for up to 24
months after occurrence month end (`monthly-history-v1`), built only from future
usage after server acknowledgement. Detailed source reports still expire after
90 days.

**Publication**:
A third, separately permitted scope (`public-usage-v1`, requiring both ordinary
reporting and monthly history) that allows future usage to contribute to
independently screened, rounded-down public monthly usage totals with no
identifiers, unique counts, or fine breakdowns.

**Profile linking (v1 / v2)**:
An optional, local-use-only, separately permitted feature (`profile-linking-v1`)
that associates participating tools on the same machine via a random local
profile file so private maintainer queries can count cross-tool overlap. **v1**
is the legacy Rust-only shared profile format; **v2** is the versioned shared
format with a directory lock that interoperates between Rust and pure-JavaScript
Node clients without migrating v1 grants.

**Reporting period**:
The interval during which the reported usage occurred, independent of when its
report arrived.

**Update check**:
A request for release information. It does not establish whether a person used
a feature or how many invocations occurred.

**Distribution channel**:
The route through which a tool is installed and updated, such as npm, Cargo,
Homebrew, or a standalone binary.

**Release channel**:
A release selection such as stable or preview. Version checks use a shared
release feed across installation methods.

**Release feed**:
Shared release metadata used to choose which version of a tool to advertise,
independent of how the tool was installed.

**Withdrawal**:
The end of an installation's consent to usage collection and reporting.

**Coverage**:
The known availability and limitations of the observations supporting a
reported metric. Coverage does not establish participation by all tool users.
