# Generic event batches

This version-1 counter contract is separate from the legacy
[CLI invocation contract](telemetry-api.md). It uses no new telemetry protocol
generation and does not activate reporting for existing consumers.

## Submission

`POST /v1/event-batches` accepts JSON, at most 60,000 bytes and 64 distinct
dimension rows. Cookies, content encoding, query strings, fragments, unknown
fields, and duplicate JSON keys are rejected. Headers cap at 16 KiB. Responses
use `Cache-Control: no-store`. The server deadline is three seconds.

| Field             | Meaning                                                                          |
| ----------------- | -------------------------------------------------------------------------------- |
| `schema_version`  | Exactly `1`.                                                                     |
| `tool_id`         | Registered product catalog key.                                                  |
| `batch_id`        | Random 64-character lowercase hexadecimal delivery ID, stable across retries.    |
| `collection`      | `opt_out` or `opt_in`; must match every registered metric in the batch.          |
| `mode`            | `local` or `ci`.                                                                 |
| `installation_id` | Only for opt-in: random tool/service/profile-scoped 64-character hexadecimal ID. |
| `consented_at`    | Only for opt-in: epoch milliseconds of the explicit grant.                       |
| `rows`            | Nonempty array of counter rows.                                                  |

An opt-in batch requires a 64-character hexadecimal bearer credential. The
first valid batch claims the installation ID and immutable credential hash,
grant timestamp, and mode. Subsequent requests authenticate that identity.
The database stores SHA-256 of the credential. The client keeps the credential
only in private local state. Initial registration rejects grants older than
90 days; grant timestamps more than five minutes in the future are rejected. A client declaration is not attestation
that an official binary ran or that a human made the declaration.

Opt-out batches have no bearer credential, installation ID, or grant timestamp.
The receiver validates their registered metrics without assigning an
installation identity. Neither route trusts client-supplied metric definitions.
The initial product catalog contains no production baseline metric; fixtures
exercise the mechanism with a separate synthetic catalog entry. Opt-out
definitions must use `system: "none"` and cannot enable project context; the
SDK, receiver, and database catalog enforce this boundary. A baseline label
alone does not establish a legal basis for a new local observation. Functional
[service statistics](service-statistics.md) use their own server aggregate table
and never enter this client-event route.

## Counter rows

Each row has `day` (integer UTC epoch day), `metric`, matching `collection`,
exact SemVer `tool_version`, finite categorical `dimensions`, and integer
`count` between 1 and 1,000,000. Accept the current UTC date and preceding six
dates. Complete dimensions excluding `count` must be unique within a batch.
The [limits](#limits) section lists batch and daily caps.

The metric's registered system profile determines whether `system` is absent,
contains platform context, or includes full context. Shared keys are `os`,
`os_version`, `arch`, and `cpu_family`. Linux full context may additionally have
`linux` with `distribution`, `distribution_version`, and `kernel_version`.
Only the bounded categories in client/receiver validation are accepted.

A metric may additionally permit the existing `project_id` (64 lowercase
hexadecimal characters) and `project_id_version` (exactly `1`) pair. They are
optional together and accepted only on the opt-in route. The SDK resolves
this context lazily and uses the shared repository normalization contract.

The [catalog](../contracts/event-catalog.json),
[receiver validation](../src/telemetry/events.ts), and
[SQL boundary](../db/migrations/0008-generic-events.sql) define exact allowed
values. A new metric using existing primitives requires catalog registration
and deployment, without a tool-specific handler branch. Preserve old allowed
values while previously shipped clients/queued data still need them.

## Limits

These limits are bounds, not bot attestation. The receiver and
[SQL boundary](../db/migrations/0023-deletion-tombstones.sql) enforce them:

| Limit                      | Opt-in (per installation)                       | Opt-out baseline (per tool and mode)        |
| -------------------------- | ----------------------------------------------- | ------------------------------------------- |
| Batch size                 | 60,000 bytes, 1–64 rows                         | Same                                        |
| Row count value            | 1–1,000,000                                     | Same                                        |
| Batch total                | 10,000,000; above it `400 count_limit`          | Same                                        |
| Daily count quota, per day | 10,000,000; above it `400 count_limit`          | 10,000,000; above it the batch is dropped   |
| Daily row quota, per day   | 1,024 rows; above it `400 count_limit`          | 100,000 rows; above it the batch is dropped |
| Upload rate                | 10 attempts per rolling 60 s; `429` beyond that | None in SQL                                 |

Daily quotas apply per UTC occurrence day of the rows. A rejected batch is not
partially accepted. The upload rate applies to a registered installation and
also counts rejected authenticated attempts; it never spends usage quota.

A baseline batch over its daily quota is **dropped without an error**. It gets
the same `200` receipt as an accepted batch, but nothing is stored: no counts
and no retained receipt. The drop is deliberate: a shared quota should not make
well-behaved clients discard their batches with `count_limit`. As a result, an
integrator cannot tell a dropped baseline batch from a stored one. The initial catalog has no production
baseline metric. The [provider gateway limit](deployment.md#opt-in-telemetry-runtime)
applies to all routes in addition to these limits.

## Responses

All responses use `Cache-Control: no-store`. Errors use
`{"schema_version":1,"error":{"code":"..."}}`. `429` and `503` carry
`Retry-After: 60`. Both clients treat a response without `no-store` as a
failure. Unless noted, a failed upload keeps the batch and retries with the
shared backoff (`1, 5, 30, 60, 360, 1440` minutes), combined with a valid
`Retry-After` using the later deadline. A batch whose day leaves the seven-date
submission window is discarded locally. See the [parity notes](client-parity.md).

| Route and status                                            | Meaning                                                                                                       | Rust and Node clients                                                                        |
| ----------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------- |
| `POST` `200`                                                | Receipt with exactly `batch_id` and `payload_sha256`: stored, an identical retry, or a dropped baseline batch | Remove the batch after checking both fields                                                  |
| `POST` `400 count_limit`                                    | Batch total or a daily count/row quota exceeded                                                               | Drop the batch, add its counts to `dropped`, and reset backoff                               |
| `POST` other `400`                                          | Invalid batch, schema, tool, or duplicate dimensions                                                          | Keep and retry with backoff                                                                  |
| `POST` `401 unauthorized`                                   | Missing or wrong credential                                                                                   | Keep and retry with backoff                                                                  |
| `POST` `409`                                                | `registration_conflict`, `batch_conflict`, or `consent_required`                                              | Keep and retry with backoff                                                                  |
| `POST` `410 installation_revoked` or `installation_expired` | Identity deleted (including before registration) or expired                                                   | Keep and retry with backoff                                                                  |
| `POST` `413`, `415`                                         | Body over 60,000 bytes; wrong content type                                                                    | Keep and retry with backoff                                                                  |
| `POST` `429 rate_limited`                                   | Upload rate exceeded                                                                                          | Keep and retry after the later of backoff and `Retry-After`                                  |
| `POST` `503 service_unavailable`                            | Unknown outcome or dependency failure                                                                         | Keep and retry the same batch ID after the later of backoff and `Retry-After`                |
| `DELETE` `204`                                              | Deletion complete                                                                                             | Mark deletion confirmed                                                                      |
| `DELETE` `202` `{"status":"pending"}`                       | More batches remain                                                                                           | Reset backoff; next page after at least 60 s or a larger valid `Retry-After`                 |
| `DELETE` `404 installation_not_found`                       | No registered identity; a tombstone now blocks its first upload                                               | Mark deletion confirmed                                                                      |
| `DELETE` `400 invalid_request`, `401`, `503`, other         | Malformed request, wrong credential, tombstone not recorded, or unknown outcome                               | Keep the credential and deletion pending; retry with backoff                                 |
| Either route, `404 not_found` or `405 method_not_allowed`   | Unknown path, generic routes not deployed or disabled, or wrong method                                        | Upload: keep and retry with backoff. Deletion: not a confirmation; keep it pending and retry |

## Receipts and storage

Canonical JSON sorts object keys recursively, retaining array order. The
receiver calculates SHA-256 of those bytes. On success it returns HTTP 200 with
exactly `batch_id` and `payload_sha256`. Retrying the same authenticated identity,
batch ID, and hash returns the same receipt without incrementing counts.
Conflicting hashes or identity ownership return a conflict.

One transaction validates the trusted catalog, authenticates/claims identity,
checks a retained receipt, updates quotas, and inserts the batch and counts.
Invalid rows roll the transaction back. A runtime login receives only the two
fixed submission/deletion functions; it cannot edit catalogs or query tables.

Counters, identity state, and receipts are stored separately from legacy CLI
tables. New counters do not contribute to existing invocation charts.
`reporting_events_v1` hides revoked/inactive identities and expired counts.
Registration requires a grant no older than 90 days. Registered identities
expire after 90 days of inactivity; continuing acknowledged uploads preserve
the identity without asking for renewed consent on a fixed calendar schedule.
It has no public or ordinary runtime SELECT grant.

## Deletion and retention

`DELETE /v1/event-installations/{installation_id}` requires its bearer
credential and `App-Tracking-Tool` header. It immediately revokes visibility,
removes the identity's day quotas, keeps only a minimal tombstone (tool, ID,
token hash, and deactivation time), and deletes up to 100 batches per call.
HTTP 202 means another page is needed; HTTP 204 confirms completion. Scheduled
maintenance also purges the remaining batches of revoked identities, so a
pending deletion finishes even if the client never calls again. The operations
check fails when a revoked identity still has batches an hour after deletion.

Deletion and upload share a per-installation lock. Deleting an identity the
server never registered records a pre-registration tombstone (tool, ID,
credential hash, and deletion time) for 14 days and returns
`404 installation_not_found`. A later first upload with that ID and credential
returns `410 installation_revoked` instead of registering. Repeating the
deletion within 14 days does not renew the tombstone. If the tombstone cannot
be recorded, deletion returns `503 service_unavailable` with `Retry-After: 60`
and never confirms; the client keeps its credential and retries. A generic
routing 404 is not deletion confirmation.
Each tool records at most 100,000 new pre-registration tombstones per UTC day;
beyond that, deletion of an unregistered identity returns the same retryable
`503` until the next UTC day. Deletions of registered identities and repeated
deletions of an already tombstoned identity are not counted. Because a 14-day
lifetime touches at most 15 UTC days, a tool keeps at most 1,500,000 unexpired
tombstones, plus expired rows awaiting scheduled cleanup.
Old identity credentials remain local until confirmation; deletion does not
enable another identity automatically.

Counter detail is retained for at most 90 UTC days plus scheduled cleanup lag;
receipts and inactive identity state expire after 90 days. Day quotas are
kept for eight UTC days, one more than the seven-day submission window.
Pre-registration tombstones expire after 14 days; scheduled cleanup removes them
and their per-tool daily counters. The existing
maintenance workflow drains bounded event cleanup pages before completing its
legacy pass. An older deployment without migration 0008 still performs legacy
retention. No indefinite aggregate history or public export is added here.

Deploy the additive migration and runtime grants before moving consumers to
this contract. Legacy consumers continue to use their existing API and state.
