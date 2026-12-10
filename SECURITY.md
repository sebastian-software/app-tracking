# Security policy

## Report a vulnerability

Please don't open a public issue, pull request, or discussion for a security
problem. Report it privately through GitHub instead:

1. Open the repository's [Security tab](https://github.com/sebastian-software/app-tracking/security).
2. Choose **Report a vulnerability**, or go straight to the
   [new advisory form](https://github.com/sebastian-software/app-tracking/security/advisories/new).

Only the maintainers can see the report. We'll follow up in the advisory,
coordinate a fix and release there, and credit you if you'd like.

A useful report includes the affected component and version (or commit), the
steps to reproduce, and what an attacker could gain. Please use synthetic data
and don't access, change, or delete other people's reports or accounts while
testing.

## Scope

This repository contains:

- the Rust crate `app-tracking` (`crates/app-tracking`),
- the Node.js package `@sebastian-software/app-tracking` (`packages/node-client`),
- the hosted version, telemetry, and download service (`src`), and
- its database migrations and the private reporting dashboard.

Both client packages ship from the same product version. Fixes are released
from `main` as a new version of both packages; see the
[release guide](docs/releasing.md). Please check the latest release or `main`
before reporting.

## Privacy questions

For questions about personal data processed by the hosted service, or to
exercise your data rights, use the contact in the
[privacy policy](https://sebastian-software.com/privacy#tool-usage-reports).
The [consent disclosure](docs/telemetry-consent.md#disclosure-supplied-before-opt-in)
names the same operator and privacy contact.
