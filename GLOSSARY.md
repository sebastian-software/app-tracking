# App tracking

## Functional service statistics

Shared counts of existing functional requests, reduced directly to reviewed
route/day/response categories. The route counts need no extra device access.
By default, eligible clients also send their running version, OS and OS
version, a CI flag, and a Node.js major, and standard-mode tools can add a
tool-scoped repository–device hash derived from the machine ID. These measure
service demand and remain separate from opt-in local usage observations. See
the [service-statistics contract](docs/service-statistics.md).

App tracking covers release discovery and voluntary usage measurement for
developer tools. A tool, an installation, a project, and a person are different
things.

## Language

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
