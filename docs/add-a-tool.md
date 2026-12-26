# Add a new tool

A tool must be registered in this repository before either client can use the
hosted service for it. Without a registration, `Client::registered`,
`HostedCliConfig::reporting_client`, Node's `Client` and `CliClient` reject the
tool ID with a configuration error, and update checks return `404 unknown_tool`.

Registration happens in one PR. Both clients embed the event catalog at build
time, so the tool also needs an app-tracking release (crate and npm package)
that contains its catalog entry. The service change is deployed, and that
release is published, before any tool release that depends on them. The client quick starts
([Rust](../crates/app-tracking/README.md#quick-start-for-a-new-cli),
[Node.js](../packages/node-client/README.md#quick-start-for-a-new-cli), and the
[paired guide](client-comparison.md#quick-start-for-a-new-cli)) assume it is
done. [#95](https://github.com/sebastian-software/app-tracking/pull/95), which
registered Ardo, is a complete worked example.

## 1. Update checks

- Add the tool's distributions to [`src/catalog.ts`](../src/catalog.ts). Use
  `github` as the canonical distribution. Other labels such as `npm` or
  `standalone` are compatibility aliases for existing installations; new
  integrations send `github`.
- The version comes from the tool's GitHub release in the public oss-metrics
  snapshot (`github.<tool>.release`). Make sure the tool's repository is part of
  that snapshot.
- Add the tool to the tables in [the version API](version-api.md) and
  [service statistics](service-statistics.md).

## 2. Usage reporting

- Add the tool and its metrics to
  [`contracts/event-catalog.json`](../contracts/event-catalog.json). Every
  metric needs a collection route (normally `opt_in`), finite dimension
  values, and its system and project context settings. Keep dimension values
  coarse: command categories, not arguments.
- Copy the file unchanged to
  [`crates/app-tracking/fixtures/event-catalog.json`](../crates/app-tracking/fixtures/event-catalog.json).
  The Rust crate packages that copy, and `test/events.test.ts` checks that both
  files are identical. The Node package bundles the contract directly.
- Register the tool in the database with a new numbered migration in
  [`db/migrations`](../db/migrations). Never edit an applied migration. The
  migration inserts the catalog entry and extends every tool allowlist: the
  history, publication, and service-request constraints and the admin, history,
  profile, and permission functions that check `p_tool`. Copy the current
  definitions from the latest migration that changed them.
- Extend the tool lists in the service code under `src/reporting/` and
  `src/telemetry/` (events, history, profiles, and service requests) and the
  matching tests, including `test/storage/` for the migration.

## 3. Privacy notice and disclosure

- The hosted disclosure (`hosted_reporting_notice` / `HOSTED_REPORTING_NOTICE`)
  links to the [shared privacy notice](https://app-tracking.sebastian-software.com/privacy)
  of all our tools. It covers what works in the same way everywhere: consent, usage
  reports, update checks, providers, retention, deletion, and rights.
- The tool publishes its own short notice at `/privacy/` on its website, and the shared
  notice links to it. [ferrolex.dev/privacy](https://ferrolex.dev/privacy/) is a template
  for tools with online services, and [ferriki.dev/privacy](https://ferriki.dev/privacy/)
  for libraries. The notice says:
  - who is responsible, with the contact address
  - what the tool never sends
  - which files it loads, from which server, and what the server learns
  - what its usage reports count
  - what it stores on the device
  - who hosts the website, and what the website loads and stores
  - which rights people have, with the right to object in its own paragraph
- Both notices have to be online before the tool asks anyone for permission.
- The host supplies a short purpose for its own prompts, with the address of the tool's
  notice, for example "Help prioritize Example Tool commands and platform support. What
  Example Tool sends: https://example.com/privacy/".

## 4. Integrate the client

- Follow the quick start for the tool's language. Use the registered tool ID
  and the metric and dimension values from the catalog exactly.
- Expose `<tool> telemetry` with status, preview, disable, and delete. The
  delegated command provides all of them.
- Depend on the app-tracking release that contains the tool's catalog entry.
- Release the tool only after the service PR is deployed. Check
  `GET /v1/versions/<tool>/github/stable` and a reporting round trip against
  production, as described in the [deployment runbook](deployment.md).
