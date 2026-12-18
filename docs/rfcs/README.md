# Requests for Comments

These RFCs record the initial app-tracking design proposals. All four RFCs are
now implemented (with [ADR 0011](../adr/0011-monthly-history-retention.md)
selecting a 24-month horizon instead of RFC 0004's original five-year proposal).
Executable behavior is owned by the maintained contracts below; do not treat
these RFCs as competing specifications.

| RFC                                            | Proposal                              | Status                                                                                                                                                                                  |
| ---------------------------------------------- | ------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| [0001](0001-service-api-and-data-model.md)     | Service, API, and data model          | Implemented; see [version API](../version-api.md), [telemetry API](../telemetry-api.md), [event batches](../event-batches.md), [reporting](../reporting.md)                             |
| [0002](0002-client-consent-and-measurement.md) | Client, consent, and measurement      | Implemented; see [unified client](../unified-client.md), [consent](../telemetry-consent.md), [project identity](../project-identity.md), [service statistics](../service-statistics.md) |
| [0003](0003-deployment-and-migration.md)       | Deployment, migration, and validation | Implemented; see [deployment](../deployment.md), [storage proof](../storage-proof.md), [lifecycle](../telemetry-lifecycle.md), [operations](../operations.md)                           |
| [0004](0004-historical-usage-summaries.md)     | Historical usage summaries            | Implemented (24-month horizon via [ADR 0011](../adr/0011-monthly-history-retention.md)); see [monthly history](../monthly-history.md), [public usage](../public-usage-consent.md)       |

**Current activation state:** Production gates for 24-month monthly history,
public monthly usage totals, and optional cross-tool profile linking remain
default-disabled in configuration and were enabled in production on October 28,
2026 (history and public coverage starting November 1, 2026; no backfill of
earlier usage or ordinary grants). See the
[October 28, 2026 activation receipt](../evidence/2026-10-28-additional-permissions.md)
for released components, verified notices, and remaining first-month evidence.

[Accepted ADRs](../adr/README.md) constrain these proposals. Maintained contract
documents own exact route names, limits, identity scope, retention periods,
runtime versions, and deployment settings. Implementation and operations records
preserve the distinction between agreed direction, implemented contracts, and
observed production evidence.

The [historical delivery roadmap](https://github.com/sebastian-software/app-tracking/issues/17)
recorded the original delivery order and dependencies. It is retired; current
work is tracked in individual issues. Version delivery was the first slice and
did not wait for the telemetry database or consent flow.

Use sequential, zero-padded filenames. Once a proposal is implemented, move
executable contract details to maintained API documentation and configuration,
and link that owner from the RFC rather than maintaining competing versions.
