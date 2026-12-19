# ADR 0013: Legal basis for repository–device statistics

- Status: Historical for the pre-decision flow
- Date: 2026-12-19
- Last updated: 2026-12-19
- Refines: [ADR 0010](0010-metrics-purposes-and-consent.md)

The [managed service policy](../service-statistics.md#repositorydevice-pairs)
now requires an explicit grant before the SDK reads either input for the pair.
The decision below documents the earlier design. It does not authorize the
current clients to send the pair while the user is undecided.

## Context

Catalog tools can attach a tool-scoped repository–device hash to an eligible
update check while there is no personal reporting decision. The
[service-statistics contract](../service-statistics.md#repositorydevice-pairs)
owns the exact design. The SDK computes SHA-256 over
`<tool>-repository-device-v1`, the OS machine ID (`/etc/machine-id`,
`IOPlatformUUID`, or `MachineGuid`), and the canonical Git origin. Only the hash
leaves the device. The service stores it with the tool ID and UTC day, accepts
at most 4,096 pairs per tool per day, and keeps them for 30 UTC days. The
private dashboard shows only distinct-pair counts per tool.

Unlike the base route counters, the pair reads device information that the
update lookup itself does not need. [ADR 0010](0010-metrics-purposes-and-consent.md)
requires separate assessments of that device access and of the following
personal-data processing, and it excludes physical machine identity as a
general identifier (A04). Until now the contract asked for that review before a
client that sends the pair is distributed.

The update service is free of charge and runs on CDN and database resources
that I pay for. Request counts alone cannot tell one machine or CI loop that
checks repeatedly apart from broad adoption. Without a rough count of distinct
repository–device pairs per tool, capacity planning and guarding against
runaway cost and load have no reliable denominator.

## Decision

I base the repository–device statistic, in exactly the design above, on the
following position.

**Device access.** Reading the machine ID and Git origin relies on the
"strictly necessary" exception in
[Section 25(2) No. 2 TDDDG](https://www.gesetze-im-internet.de/ttdsg/__25.html)
(Article 5(3) of the ePrivacy Directive). The service the user requests is the
free update check. Offering it requires protecting it technically against
runaway cost and load, and that needs a bounded count of the distinct
repository–device pairs that actually use the update path. The read happens
only when an eligible check is due. The raw values stay on the device; only a
one-way, tool-scoped hash leaves it. The result is bounded, short-lived, and
never joined with usage reporting.

**Processing.** The service processes the hash on the basis of legitimate
interests under Article 6(1)(f) GDPR: operating and protecting the free update
service and planning its cost and capacity. The balancing rests on these
factors:

- The hash is pseudonymous and scoped per tool, so it does not link across
  tools.
- The service stores only the hash, tool ID, and UTC day, at most 4,096 pairs
  per tool per day, for 30 UTC days.
- The dashboard shows only distinct-pair counts. The hash does not enter opt-in
  usage reporting, monthly history, or public reporting.
- Objecting is easy and documented. For hosts that apply the shared
  service-statistics policy, `<tool> telemetry disable`,
  `APP_TRACKING_SERVICE_STATISTICS=0`, `APP_TRACKING_TELEMETRY` set to any value
  other than `on` (such as `off`), `DO_NOT_TRACK=1`, and any personal reporting
  decision each stop the pair (see the
  [environment variable reference](../environment-variables.md)). The service also records no statistics,
  including the pair, for requests that carry `DNT: 1` or `Sec-GPC: 1`.

**Accepted risk.** The scope of the "strictly necessary" exception for this
kind of measurement is not settled in German or EU practice. I accept that
residual legal uncertainty. This is an engineering and legal assessment, not
approval by an authority.

This record covers only the repository–device statistic. It does not lift the
A04 exclusion in ADR 0010 for raw machine IDs, other hardware identifiers, or
any other purpose. Opt-in installation and repository measures (U06, U07)
remain separate.

## Consequences

- The hash may be used only to count distinct pairs per tool. Any other use
  needs a new assessment.
- Public privacy disclosures must name this purpose, the legal basis, the
  retention, and the opt-outs.
- Reassess this decision before continuing collection if any of these occur:
  guidance or a ruling from an authority or court on comparable CLI
  measurements; a complaint or authority inquiry; a change in purpose, such as
  using the hash for anything beyond counting distinct pairs; longer retention;
  or linkage across tools.

## Change history

- 2026-12-19: Record the strictly necessary exception for the device read,
  legitimate interests for processing, the accepted legal uncertainty, and the
  review triggers.
