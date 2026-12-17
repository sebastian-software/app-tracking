# GitHub Actions credential inventory

Use this map to find the consumer of a credential before replacing it. The
scopes below describe the intended configuration. Check GitHub for the live
grants. Keep actual values, provider account details, rotation dates, and
verification results in the private password manager.

## Production

Only jobs on the `main` branch should read these environment secrets.
A scheduled job must run without manual approval. Verify each change with
the consumer in the last column before retiring the previous credential.

| GitHub name                           | Purpose                               | Consumer and verification                                                             |
| ------------------------------------- | ------------------------------------- | ------------------------------------------------------------------------------------- |
| `APP_TRACKING_MIGRATION_DATABASE_URL` | Schema changes, grants, maintenance   | Deploy, retention and operations. Check both scheduled runs.                          |
| `APP_TRACKING_RUNTIME_DATABASE_URL`   | Restricted telemetry writes           | Deploy and ingestion. Check a synthetic ingestion and deletion.                       |
| `APP_TRACKING_REPORTING_DATABASE_URL` | Aggregate reads                       | Run the reporting read check on main.                                                 |
| `APP_TRACKING_WORKOS_CLIENT_ID`       | AuthKit application                   | Compare the production login redirect with the application.                           |
| `APP_TRACKING_WORKOS_ORGANIZATION_ID` | Permitted organization                | Verify the redirect and membership. A similar name is insufficient.                   |
| `APP_TRACKING_WORKOS_ISSUER`          | Trusted token issuer                  | Use the application's discovery document. The issuer can identify the environment.    |
| `APP_TRACKING_WORKOS_API_KEY`         | Server-side authentication            | Verify a fresh authorized reporting login with the replacement key.                   |
| `APP_TRACKING_WORKOS_COOKIE_PASSWORD` | Local session encryption              | Deploy and sign in again. Rotation invalidates existing sessions.                     |
| `FERRIKI_DOWNLOAD_TOKEN`              | Protected grammar and theme read test | Run the Ferriki download deployment with the verified catalog pins.                   |
| `FERRIGURA_DOWNLOAD_TOKEN`            | Protected font read test              | Run the Ferrigura download deployment with the verified catalog pins.                 |
| `BUNNY_API_KEY`                       | Provider provisioning and deployment  | Verify scripts, storage, pull zones, cache purges, Shield and both download services. |
| `RETENTION_HEARTBEAT_URL`             | Optional external monitor             | Confirm receipt after scheduled retention succeeds.                                   |

The scheduled `retention` and `operations` workflows pass
`APP_TRACKING_MAINTENANCE_DATABASE_URL` as `MAINTENANCE_DATABASE_URL` and fall
back to the migration credential while that `production` secret doesn't exist.
`run-retention.ts` and `check-operations.ts` treat an empty value as unset.
The maintenance login's role, named by `MAINTENANCE_ROLE` when running
`grant-maintenance.ts`, can execute only the bounded maintenance and
operations-health functions. After creating the secret, confirm that a
scheduled run of each workflow reached and passed its database step (an
`operations` run skips its database check while telemetry is disabled), then
remove the fallback. It cannot run schema
changes or history recovery, which stay with the migration credential. See the
[storage proof runbook](storage-proof.md) for setup.

Keep database roles separate. Prefer parallel logins during migration and
check role grants before switching. Preserve the three WorkOS identifiers
when rotating an API key. See [reporting](reporting.md#enable-on-the-existing-bunny-service),
[operations](operations.md) and [deployment](deployment.md#production-credentials).

## Other trust boundaries

- The [storage proof](storage-proof.md) uses `PROOF_MIGRATION_DATABASE_URL`,
  `PROOF_RUNTIME_DATABASE_URL`, `PROOF_RUNTIME_ROLE` and `PROOF_BUNNY_API_KEY`
  only in the approved `proof` environment. Remove temporary values afterward.
- The release PR job uses `RELEASE_PLEASE_TOKEN` on main. The two
  [publishing jobs](releasing.md) use OIDC with the `release` environment.
  The build jobs that run third-party build tooling get neither.
  Cargo receives a short-lived `CARGO_REGISTRY_TOKEN` from the login step.
  Neither an organization secret of that name nor `LIMEN_INSTALL_TOKEN`
  is required by these workflows.
- GitHub issues `GITHUB_TOKEN` per job. Check each job's permissions.
  Keep generated tokens out of the password manager.
- The [protected download](protected-downloads.md) issuer stores token
  digests and a separate CDN signing key. Never distribute its signing key
  to readers. Use separate tokens for independent consumers.

## Reconcile live access

Run from the repository with an account that can list Actions secrets.
These commands show names and timestamps without retrieving secret values.

```sh
gh secret list
gh api repos/{owner}/{repo}/actions/organization-secrets --jq '.secrets[].name'
gh api repos/{owner}/{repo}/environments --paginate --jq '.environments[].name' |
  while IFS= read -r environment; do
    printf '\n%s\n' "$environment"
    gh secret list --env "$environment"
  done
rg -o --no-filename 'secrets\.[A-Z0-9_]+' .github/workflows | sort -u
```

Check dynamic references and reusable workflows separately. Compare the
results with the private inventory after each rotation or consumer change.
An environment secret overrides a same-named repository or organization
secret only for jobs using that environment. After verification, remove
obsolete copies and repeat the checks. Confirm other consumers before
changing an organization grant. Record the date, verification run and
remaining dependencies without copying any credentials into issues or logs.
