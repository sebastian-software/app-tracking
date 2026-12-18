# Bunny–PlanetScale storage proof

This is the implementation and runbook for [issue #6](https://github.com/sebastian-software/app-tracking/issues/6).
It exercises the storage boundary with synthetic data. It does not enable the
public telemetry routes, consent collection, or a production reporting client.
The [telemetry contract](telemetry-api.md) remains authoritative.

## Shape

The candidate uses the existing Bunny Edge Scripting SDK 0.13.0 and the pinned
`@neondatabase/serverless` 1.2.0 driver in HTTP mode. PlanetScale documents
`https://<database-host>/sql` for this driver. The edge calls a parameterized
Postgres function once per operation, without persistent connections,
WebSockets, a row-by-row network loop, or cache-backed deduplication.

`db/migrations/0001-storage.sql` introduces the candidate schema:

- `reporting_installations`: immutable tool/installation identity, credential
  hash, consent declaration/context, activity, and finite lifecycle state.
- `telemetry_batches`: unique composite batch key, canonical-content hash, and
  original receipt time.
- `usage_counts`: batch-attributable contributions; composite foreign keys
  prevent crossing tool/installation boundaries.
- `daily_quotas`: installation/day counts updated with the receipt and usage.

The installation row is the shared write/revocation lock. A new batch writes
its receipt, updates daily quotas, bulk-inserts usage with
`jsonb_array_elements`, and advances activity in one statement transaction.
A duplicate returns the existing receipt without adding usage or activity.
A different content hash fails. A constraint violation anywhere rolls back
every write. Revocation takes the same lock before deleting contributions.
There is no denormalized aggregate store to repair.

This internal boundary expects the future HTTP layer to validate the exact
wire schema, raw JSON rules, command catalog, canonical hash, credential
hash, and request rate. The functions add database constraints, authority,
identity/time, row/count/quota and uniqueness checks. They are not a complete
implementation of issues #7 and #8. In particular, production error mapping,
rate limiting, expired-row visibility, tombstone cleanup, and scheduled
retention remain those issues' work. The probe deliberately uses a simpler
synthetic protocol and SQLSTATE-only failures, not the public v1 protocol.

## Credentials and migrations

Use one logical `app_tracking` database inside the existing shared Postgres
cluster. It has its own owner, migration and runtime roles. The existing
application's logical database and credentials are separate. Sharing compute
adds no second cluster but shares capacity, outages, and cluster backup/PITR.
Do not use cluster-wide grants to implement application isolation.

Keep `MIGRATION_DATABASE_URL` outside the edge runtime. Its dedicated managed
LOGIN role inherits only the stable, non-login `app_tracking_owner` role,
which owns this logical database and its schema/functions. It has no
`CREATEDB`, `CREATEROLE`, superuser, or cross-application membership. Runtime
uses a different managed LOGIN role with no inherited roles, database CONNECT,
schema usage, and execution on the named application functions. No table grants or
`pg_read_all_data`/`pg_write_all_data` membership are needed.

An administrator bootstraps the empty logical database, ownership, CONNECT
policy, and managed role membership once. When an administrator needs temporary
membership to transfer ownership, grant and revoke that membership in the same
transaction; it must not survive commit. Revoke PUBLIC access only on this
new database. Do not change another application's access policy.

Configure runtime/proof login defaults to `statement_timeout='2500ms'` and
`lock_timeout='1500ms'` before applying function grants. Each login can set
its own defaults with `ALTER ROLE CURRENT_USER SET ...`; the scoped migrator
needs no cluster-wide role-administration permission. `grant-runtime.ts`
checks these defaults, revokes the superseded v0 proof functions
(`register_installation`, `accept_batch`, `revoke_installation`) from the
runtime role, and rejects privileged, inherited, table-privileged, or
out-of-allowlist runtime roles (including any EXECUTE on reporting,
maintenance, or configuration functions). Temporary proof runs grant the v0
functions only for the proof role via `grantProof` and revoke them on teardown.

Scheduled retention and operations require a dedicated login. Create a managed
role without inherited privileges and grant it CONNECT on `app_tracking` only.
Use the PostgreSQL role name without the connection username's branch suffix
for `MAINTENANCE_ROLE`. Keep the suffix in the connection URL.
`grant-maintenance.ts` verifies that the maintenance role has no superuser or
DDL flags, no inherited role memberships, no direct table privileges, and no
EXECUTE outside the bounded maintenance and operations functions
(`maintain_v1`, `maintain_events_v1`, `maintain_service_requests_v1`,
`maintain_history_v1`, `maintain_profiles_v1`, and `operations_health_v1`).
Supply the maintenance URL as `MAINTENANCE_DATABASE_URL` to `run-retention.ts`
and `check-operations.ts`, including during manual deployment checks.

```sh
MIGRATION_DATABASE_URL=... MIGRATION_OWNER_ROLE=app_tracking_owner pnpm db:migrate
MIGRATION_DATABASE_URL=... RUNTIME_ROLE=... node scripts/storage/grant-runtime.ts
MIGRATION_DATABASE_URL=... MAINTENANCE_ROLE=... node scripts/storage/grant-maintenance.ts
```

The migration runner validates the owner name before `SET LOCAL ROLE`.
Its compatibility default remains `postgres`; shared-cluster deployment sets
`MIGRATION_OWNER_ROLE=app_tracking_owner` explicitly. Use app-scoped ownership
for shared deployments.

Supply secrets through the execution environment, not literal shell history
or committed files. The examples show variable names, not real values.
`psql` 16 or newer must be installed. Remote connections use TLS certificate
verification with the system trust store (`PGSSLROOTCERT=system`), unless an
explicit trusted CA file is supplied through that environment variable.
Only disposable local PostgreSQL tests use `sslmode=disable` on loopback.

The migration runner inspects the version/SHA-256 journal in one short
transaction under its advisory lock, verifies all already-applied checksums,
and then applies and commits each pending migration file in its own
transaction with migration-sized statement and process timeouts (60 s / 120 s).
After taking its advisory lock, each transaction sets `lock_timeout='2s'`, so a
migration never queues behind a long transaction while blocking every later
reader and writer of the same table. A lock timeout or deadlock rolls back the
whole file, which the runner retries after 1, 2, 4, and 8 seconds before it
fails the deployment.

Existing migrations are immutable after release. Add a new numbered migration
for a later change, and follow these rules for tables with live traffic:

- Add a table check with `ADD CONSTRAINT ... NOT VALID` in one migration and
  run `VALIDATE CONSTRAINT` in a later, separate migration. Both statements in
  one file share one transaction, so the `ACCESS EXCLUSIVE` lock from the first
  would be held during validation and the split would gain nothing.
- Build an index on an existing table with `CREATE INDEX CONCURRENTLY` in a
  file whose leading comment block contains `-- app-tracking:no-transaction`.
  The runner applies such a file in autocommit mode under a session advisory
  lock and the same lock timeout. Its statements cannot roll back as a unit, so
  the file must be safe to re-run: start with `DROP INDEX CONCURRENTLY IF
  EXISTS` for the index it builds. The runner refuses to record the file while
  any invalid index remains in the application schema.
- Replace functions with `CREATE OR REPLACE FUNCTION` and keep their
  signatures, so existing grants stay in place.

A checksum mismatch aborts before pending files run;
a failed migration rolls back only that file while preserving earlier committed
migrations, so re-running is safe and resumable. The journal and schema belong
to the stable application owner; the migrator manages them through its owner
membership. Runtime and maintenance roles have no ownership. Roll forward
schema changes; an application-bundle rollback does not undo data.

Functions use `SECURITY DEFINER` with a fixed `pg_catalog` search path and
schema-qualified objects. Public execution is revoked. Runtime role defaults
bound statements to 2.5 seconds and lock waits to 1.5 seconds. The HTTP driver
has a 2.8-second deadline, without transparent application retries. A timeout
is an unknown outcome: retry the original batch identity and payload.

The runtime role cannot directly access application tables or create objects
in the application schema. PostgreSQL still allows harmless built-in queries;
this is not a database-wide ban on SQL. The edge exposes only fixed function
calls and never accepts caller-selected SQL or a database destination.

## Reproducible database tests

CI starts pinned PostgreSQL 19.0 in a disposable service container, creates an
app-scoped database owner/migrator and an unprivileged runtime role, and runs:

```sh
MIGRATION_DATABASE_URL=... MIGRATION_OWNER_ROLE=app_tracking_owner RUNTIME_DATABASE_URL=... RUNTIME_ROLE=... pnpm test:storage
```

The same suite runs against an isolated PlanetScale database before the edge
probe. It verifies clean/repeated migration, runtime privileges, composite
foreign keys, two concurrent direct-TCP duplicate claims, installation-lock serialization,
late insertion failure, full-transaction rollback, discarded acknowledgements,
and safe retry. It removes only installations it created; it does not clear an
existing dataset. Eight simultaneous direct-TCP process connections from GitHub Actions intermittently
ended with a closed connection before returning SQLSTATE. This suite uses two
connections to test database serialization, without automatic retries. The live
probe independently retains eight parallel requests through the HTTP driver.
The local run is evidence about Postgres behavior, not proof
of PlanetScale's proxy or Bunny runtime.

## Temporary live probe

Use the existing deployment workflow's `storage_proof` input. This runs a
short-lived authenticated Bunny probe against synthetic installations in the
database. It does not create a permanent staging environment or modify the
version deployment. The script and linked Pull Zone are removed after the run, with an additional
cleanup step for failure or cancellation.

Create a GitHub `proof` environment before a live run. Allow only the reviewed
branch, require approval, and configure the temporary environment secrets below.
Use an isolated Bunny account and test database. Remove the branch rule after
the run and keep the environment restricted between tests.

| Secret                         | Purpose                                                                            |
| ------------------------------ | ---------------------------------------------------------------------------------- |
| `PROOF_BUNNY_API_KEY`          | Isolated test account credential                                                   |
| `PROOF_MIGRATION_DATABASE_URL` | Database setup and assertions; never sent to Bunny                                 |
| `PROOF_RUNTIME_DATABASE_URL`   | Unprivileged test role passed to the temporary script as an encrypted Bunny secret |
| `PROOF_RUNTIME_ROLE`           | Exact database role to grant/test, without the connection-routing suffix           |

Use a short expiry for the proof runtime login. Remove the temporary Actions
secrets after verification; retain production credentials separately when the
real telemetry service is ready. The per-run probe authorization token is
random, memory-only on the runner, and stored as an encrypted Bunny secret.
The probe logs no body, ID, SQL parameter, provider error, or credential.
Resource IDs and hostname stay in ignored `.deployment/` state.

```sh
gh workflow run deploy.yml --ref BRANCH -f storage_proof=true
```

The live suite sends 256 distinct synthetic rows, a body padded to exactly
65,536 bytes, eight concurrent copies, a changed-content conflict, an
acknowledgement discarded after commit, a caller timeout and identical retry,
and a late-insert failure followed by a fresh valid transaction with the same
uncommitted identity. Every successful operation must use one HTTP database
subrequest and complete in less than three seconds. Repeated requests must
bypass the CDN cache. It records first-observed and repeated latency, instance
reuse, and available Deno/process heap snapshots. Unsupported memory APIs are
reported as unavailable and cannot turn a committed write into a failed response.
A heap snapshot is not peak active memory; process RSS is not an isolate-memory
measurement. Do not substitute
local Node measurements for missing edge observations or promise behavior in
untested regions.

Only sanitized measurements become an artifact. No connection details,
provider IDs, probe hostname, report payloads, or real traffic are published.
If cleanup fails, the workflow fails and requires private inspection of the
run's temporary target. The runtime role's short expiry limits lingering
access; confirm removal rather than treating expiry as completed cleanup.

## Evidence and outstanding decisions

On 2026-10-26, the real PlanetScale database suite passed against Postgres
18.6 aarch64 on a shared PS-5 cluster in AWS Frankfurt (one primary, two
replicas). The migration role has no database/role creation privilege; the
runtime role can connect to the new logical database and cannot connect to
the existing application's logical database. The schema is owned by the
stable app-specific owner. Synthetic contributions are removed after each run.
Four retained backups were observed, none protected, with a two-day configured
retention. No restore was performed or claimed.

The real Bunny/HTTP-driver probe passed on 2026-10-26 in
[Actions run 40298117267](https://github.com/sebastian-software/app-tracking/actions/runs/40298117267).
The [sanitized result](evidence/2026-10-26-storage-proof.json) contains no credentials,
resource IDs, hostnames, installation IDs, or report payloads:

| Observation                              | Result                                                               |
| ---------------------------------------- | -------------------------------------------------------------------- |
| Real database checks                     | 26 checks, three consecutive successful runs                         |
| Live HTTP checks                         | 12, including eight concurrent copies: one accepted, seven duplicate |
| Maximum fixture                          | 256 rows, 65,536-byte request, 11 samples                            |
| Database subrequests                     | One per successful operation, independent of row count               |
| First successful maximum request         | 550.01 ms inside handler; 813.99 ms client round trip                |
| Maximum-fixture handler median / maximum | 199.79 ms / 550.01 ms                                                |
| Largest observed database duration       | 537.24 ms                                                            |
| Observed instances / activation attempts | Three / two                                                          |
| Cache behavior                           | No shared cache hits; responses require no-store/no-cache            |
| Heap measurements                        | Unavailable through both runtime APIs                                |

These are small synthetic observations, not a capacity benchmark, latency SLO,
or proof for every edge region. First-observed invocation one does not isolate
platform cold-start time; the client timing ends when response headers arrive.
This run needed a second activation attempt after a platform 508 response;
activation retries preserve the original immutable batch. Missing acknowledgements
and caller timeouts remain unknown outcomes and require identical retry.

The probe completed maximum-size fixtures without a runtime memory-limit error,
but measured peak memory and headroom remain unknown. No local process
measurement substitutes for that missing observation. Issue #6 keeps this limit
visible rather than claiming a measured memory budget. The public telemetry
routes remain disabled.

Temporary Bunny scripts, encrypted test secrets, and linked Pull Zones were
removed by the workflow. Permanent database migration/runtime credentials are
held separately in repository Actions secrets `APP_TRACKING_MIGRATION_DATABASE_URL`
and `APP_TRACKING_RUNTIME_DATABASE_URL`; no migration credential is deployed to
Bunny. The three proof-only repository secrets were removed after verification;
the temporary database role was revoked and deleted. The existing version-service
health check still succeeds, with public telemetry routes disabled.

Normal PlanetScale backup/PITR remains the recovery approach. This proof adds
no restore service or separate deletion journal. Verify the actual configured
retention against the [retention policy](telemetry-retention.md) before
telemetry launch; processor/logging/transfer review remains issue #11.

Primary references checked on 2026-10-24:

- [PlanetScale HTTP driver configuration](https://planetscale.com/docs/postgres/connecting/neon-serverless-driver)
- [PlanetScale managed roles](https://planetscale.com/docs/postgres/connecting/roles)
- [Neon driver 1.2.0 configuration](https://github.com/neondatabase/serverless/blob/v1.2.0/CONFIG.md)
- [Bunny runtime](https://bunny.net/docs/scripting/runtime)
- [Bunny limits](https://bunny.net/docs/scripting/limits)
- [Bunny encrypted secrets](https://bunny.net/docs/scripting/secrets)

The subsequent [gated ingestion implementation](telemetry-ingestion.md) adds the
public v1 functions, command catalog, upload limits, and real HTTP-handler tests.
The original synthetic functions remain available to this isolated storage proof;
the public handler only calls the v1 functions.
