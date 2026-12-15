# RFC 0002: Client, consent, and measurement

- Status: Implemented; see [unified client](../unified-client.md), [client consent](../telemetry-consent.md), [project identity](../project-identity.md), and [service statistics](../service-statistics.md)
- Date: 2026-10-22
- Constraints: [ADR 0004](../adr/0004-independent-updates-and-opt-in-telemetry.md),
  [ADR 0005](../adr/0005-repository-derived-project-identity.md)

## Shared client boundary

The accepted [measurement decision](../adr/0010-metrics-purposes-and-consent.md)
now selects independent [functional service statistics](../service-statistics.md)
without prior usage consent and records narrower no-consent candidates and
their uncertainty. The local-reporting lifecycle below continues to describe
the current attributable opt-in clients; it is not a universal legal rule for
all service measurement.

The implemented [Rust update client](../rust-client.md) supplies version checks
for Dalo and Palamedes through a runtime-independent wire contract. The [Rust telemetry client](../rust-telemetry-client.md) implements the consent,
queue, and deletion lifecycle. Consumer adoption remains separate. Sharing a library must not
force one tool's installation-channel policy, command names, or output behavior
on another. Additional runtimes can implement the same protocol later.

The shared layer owns consent-aware reporting state, version comparison,
throttling, counters, immutable batches, transport limits, and repository
normalization. The host tool supplies its identity, version, distribution,
command classification, project context, and presentation of update guidance.

Only the designated CLI entry point reports an invocation. npm wrappers,
native binaries, and embedded library use must not all count the same command.
Library consumers do not report automatically merely because they import code.

### Proposed extension: collection routes and downloads

[ADR 0010](../adr/0010-metrics-purposes-and-consent.md#host-and-infrastructure-responsibilities)
proposes product-defined typed metrics, shared system collectors, and separate
`record` and `download` entry points. A shared `request_opt_in(message)` dialog
owns explanation, selection, and persistence; `set_opt_in(bool)` supports
explicit settings changes. Collection route is independent
of whether the operation only records an observation or downloads a resource.
The SDK checks the registered route and applicable policy before collecting
context or evaluating a data closure.

The shared download client in
[issue #48](https://github.com/sebastian-software/app-tracking/issues/48) performs
the transfer and integrity checks, returns a verified artifact to the caller's
cache, and records eligible download observations through the same reporting
machinery. Reporting failure or refusal does not prevent a download. Cache
reads and subsequent resource use remain separate from successful transfers.
The new [unified Rust client](../unified-client.md) implements this boundary
alongside the unchanged invocation and update APIs. Node and consumer rollout
remain separate work under #48.

## Consent, reporting, and process lifetime

The maintained [telemetry API](../telemetry-api.md),
[client consent](../telemetry-consent.md), and
[retention policy](../telemetry-retention.md) settle the v1 contract from issue #5.
They own exact schemas, limits, per-tool/context identity, consent precedence,
CI opt-in, disclosure, withdrawal/offline deletion/reset, retry, and retention.
Production activation is recorded in issue #11. The Rust library implements the lifecycle
through explicit host calls; it never opts consumers in automatically.

The native CLI persists counts and uses a short-lived subprocess of the same
binary for a due telemetry operation. It never waits for network delivery. The
worker rechecks consent and private durable state and sends at most one request;
there is no permanent daemon, project discovery, or invocation counting in the
worker. See [ADR 0008](../adr/0008-background-telemetry-delivery.md) and the
[client guide](../rust-telemetry-client.md) for lifecycle and failure boundaries.
Version checks retain their independent [client contract](../rust-client.md).

## Repository identity

The maintained [normalization v1 contract](../project-identity.md) and executable
fixtures now define the implemented identity component from issue #9. They own
the exact supported forms and conservative rejection rules; the design rationale
below does not broaden that support. The component ships with the 0.2 client and does not enable collection automatically.

Resolve project context only for consenting reporting. A global operation need
not have a project. A missing or rejected identity does not discard otherwise
valid usage; it contributes to the explicitly unknown-project category.

The proposed lookup order is Git `origin`, then `package.json.repository` only
when origin is absent. Support documented string/object forms and explicit
package-manager shorthand. Select the package associated with the tool's
project context rather than an arbitrary dependency package. A present but
unsupported origin must not silently become a different upstream project via
package metadata.

Normalization version 1 should:

- Parse supported clone URLs and SCP-style SSH syntax structurally.
- Strip user information and credentials before constructing the canonical
  identity; never log the input, including on errors.
- Normalize host casing and known provider aliases. Normalize path casing only
  where the provider's repository semantics support it.
- Unify supported SSH and HTTPS identities for the same provider/repository.
- Remove supported clone suffixes and trailing separators without collapsing
  distinct generic-host paths.
- Handle ports, queries, fragments, escaping, and aliases with explicit rules.
  Do not blindly remove distinctions that a self-hosted server can use.
- Reject local paths, unresolved SSH aliases, encoded path ambiguities, and
  unsupported inputs rather than using a directory name as a fallback.
- Perform no network request to identify or resolve a private repository.

Illustrative canonicalization fixtures, to become executable before release:

| Input                                                        | Expected relationship                                    |
| ------------------------------------------------------------ | -------------------------------------------------------- |
| `git@github.com:example-org/example-project.git`             | Same identity as the HTTPS form below                    |
| `https://github.com/example-org/example-project.git`         | Canonical input `github.com/example-org/example-project` |
| `https://github.com/example-org/example-project/`            | Same identity as the supported clone forms               |
| `https://github.com/another-org/example-project.git`         | Distinct project                                         |
| Same repository with different `repository.directory` values | One project                                              |
| Worktree and primary checkout sharing origin                 | One project                                              |
| Local-only directory or unresolved SSH alias                 | No project identity                                      |

Hash the canonical UTF-8 input with SHA-256, with no installation salt or tool
prefix. Include the normalization version beside the resulting hash. Different
normalization versions must not be silently assumed comparable. Rename/move
continuity and any future cross-version mapping require a separate design.

## What the measurements mean

| Measurement                    | Definition                                                              | Important limit                                        |
| ------------------------------ | ----------------------------------------------------------------------- | ------------------------------------------------------ |
| Reported invocations           | Sum of accepted invocation counts in the period                         | Can miss offline, expired, and unconsented usage       |
| Active reporting installations | Distinct participating installation identities with usage in the period | Shared profiles and identity resets affect the count   |
| Active reporting projects      | Distinct known repository identities with usage in the period           | Missing metadata and repository moves affect the count |
| Command distribution           | Counts by allowlisted command                                           | Not command arguments or user intent                   |
| Version adoption               | Reported usage and installations by tool version                        | Not all installed copies, including inactive ones      |

Deduplicate installations and projects across the whole requested period.
Adding daily distinct counts does not produce weekly or monthly distinct
counts. Multiple developers on one repository count as one project while all
their accepted invocations contribute to usage.

Keep local and explicitly enabled CI usage distinguishable. Do not infer
human-versus-agent use from terminal presence. Report how much usage has no
project identity. Cross-tool project counts are possible because project IDs
share a contract; cross-tool installation counts need an explicit identity
scope and are not implied.

Opt-in bias, multiple devices, shared profiles, copied environments, lost state,
late reports, deletion, and spoofed clients limit inference. Even complete
server collection covers only the reporting population. No number is labeled
unique users, people, or total adoption without independent supporting evidence.

## Accepted v1 retention and retry policy

The [retention policy](../telemetry-retention.md) and
[wire contract](../telemetry-api.md) replace the initial seven-day/90-day and
64 KiB/256-row proposals with exact adopted rules and rationale. Do not use this
RFC as a second copy of numeric values. Ordinary provider recovery restores one
consistent snapshot, not new usage; there is no separate deletion-history store
or blanket purge. The policy documents the database-rollback boundary explicitly.

## Excluded collection

Do not collect raw repository/source URLs, local paths, command arguments,
usernames, machine names, skill names or contents, arbitrary errors, source
code, or free-form logs. OS/architecture, distribution, session IDs, timing,
and finer feature dimensions require an explicit question they answer before
joining the initial payload. Transport-visible IP addresses are a separate
infrastructure concern, not made absent by omitting an IP field.

## Acceptance evidence

- No telemetry state, collection, or transmission before consent or after withdrawal.
- Identical hashes for supported equivalent URLs across tools and clones;
  distinct forks remain distinct and secrets never appear in diagnostics.
- Exactly one invocation counted through an npm/native wrapper chain.
- Concurrent counters, batch closure, replay, and partial failures do not
  double-count or erase new local usage.
- Short commands, JSON output, offline mode, CI exclusion, and disabled checks
  retain the host tool's behavior and tested latency budget.
- Weekly/monthly distinct counts, unknown-project usage, late arrival, and
  deletion have real database fixtures rather than sums of daily unique counts.
- A published consenting client is observed against the service with isolated
  synthetic data and credentials; no separate staging deployment is required.

## Prior art and review inputs

These are comparative inputs, not authorization to copy another tool's policy:

- [Next.js project identity](https://github.com/vercel/next.js/blob/canary/packages/next/src/telemetry/project-id.ts)
  and [storage](https://github.com/vercel/next.js/blob/canary/packages/next/src/telemetry/storage.ts).
- [Angular CLI analytics](https://angular.dev/cli/analytics).
- [Go telemetry](https://go.dev/doc/telemetry).
- [Homebrew analytics](https://docs.brew.sh/Analytics).
- [GDPR](https://eur-lex.europa.eu/eli/reg/2016/679/oj/eng),
  [Section 25 TDDDG](https://www.gesetze-im-internet.de/ttdsg/__25.html), and
  [EDPB Guidelines 2/2023](https://www.edpb.europa.eu/documents/guideline/guidelines-22023-on-technical-scope-of-art-53-of-eprivacy-directive_en)
  for review of the concrete consent, update-only, and deployment design.
