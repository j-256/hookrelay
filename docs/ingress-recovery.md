# Recover interrupted webhook and email intake

Start in **Operational health**. A critical `ingress-persistence-rejected` signal means storage or delivery preparation failed. Read its summary and check the event's payload state before considering a sender replay. An HTTP 500 can leave recoverable work behind. Acknowledging a signal does not stop recovery or mark a notification delivered.

## Set up recovery

1. Before upgrading, back up D1 under the same access controls as the original and apply the [D1 migrations](deployment.md#apply-migrations-before-deployment). The migration adds recovery state without replaying historical events.
2. Generate **32 independent random bytes** with a cryptographic generator and encode them as standard padded base64. Store the value in an operator-controlled credential store with a tested restore path. Keep production and development keys separate. Never reuse receiver, signing or handoff keys.
3. Install the value as the Worker's `INGRESS_RECOVERY_KEYS` secret through protected stdin or the Wrangler prompt. Secret installation can change the serving deployment. For local development, put a separate value in the ignored, owner-only `.dev.vars` file. Neither route configuration nor a sink may reference this secret.
4. Run `pnpm deploy:check` against the selected checkout. The preflight verifies the migration ledger and secret **name**. It cannot read or validate the installed value. Missing or malformed keys block new intake before any plaintext fallback. Follow the [deployment verification procedure](deployment.md#verify-the-result).
5. Check the alert destination under `operations` in `routes.jsonc`. Preview with `pnpm sync --put-operations` and review open signals with `pnpm operations signals` before applying. Older open signals can send real messages. Configure an independent operations destination where possible. The scheduled recovery pass runs even when alerts are disabled.

To rotate keys, set the secret to `new,previous` (two base64 values, no whitespace). New records use the first key. Both keys can recover pending records. Keep the previous key until all earlier versions have stopped writing and their pending events have drained. Preserve the matching keys separately for any backups you may need to restore. A wrong but well-formed key can encrypt new arrivals without being able to open old ones.

## Diagnose an incident

Open `/admin/health` and follow **Awaiting storage** to `/admin/events?delivery=recovery`. The count covers events, including filtered events and routes without sinks. Use the oldest age and encoded bytes in use to judge urgency. The event list shows UTC receipt times with millisecond precision, scheduled attempts and when the next pass may retry. A held delivery cannot be redriven. The raw endpoint returns `503` with `Retry-After` while storage is incomplete, even if one object already exists.

The dashboard excludes held events from the delivery totals and last accepted time. For older events without a completion marker, a recorded delivery decision is required to count as accepted. This omits historical routes without decisions, including intentional empty destinations.
| Observation | Operator action |
| --- | --- |
| R2 storage failure | Check bucket write errors and the recovery backlog. Let the scheduled pass retry. A surviving object is preserved. |
| Missing or invalid key, or payload verification failure | Verify the key history for this instance. Restore the original key alongside the active key. Do not clear encrypted rows. |
| D1 intake or capacity failure | Inspect D1 availability, free space and the recovery backlog. A transaction that rolled back has no recoverable copy. Request sender redelivery promptly if needed. |
| D1 delivery preparation failure | Inspect pending payloads and the outbox. The next pass can finish an interrupted release even if both objects already exist. |
| Older event with missing objects | Check original sender history and the original subscription. There is no retroactive recovery copy. Avoid reconstructing authenticated bodies from titles or summaries. |
| Repeated event identity on another subscription | Inspect sender identifiers and route ownership. Do not replay another subscription's data. |

Use the [reviewed disposition workflow](management.md#operational-dispositions) for accepted historical loss. Never treat a recorded event, a successful Worker invocation, or an empty delivery queue as proof of delivery. An authentic retry with the original event identity can repair a pending event. A different identity can create a second notification.

## What survives a failure

The first D1 transaction records event metadata, the original per-sink decisions and an encrypted copy of the raw body, content type and normalized JSON. AES-256-GCM binds the envelope to its event ID, subscription hash and randomly allocated object path. D1 still contains ordinary event metadata. The encryption protects the additional payload copy. No raw recovery bytes enter KV, queue messages, operational alerts or diagnostics.

R2 receives separate create-only writes. The Worker holds pending deliveries until both objects exist. A second D1 transaction releases delivery, removes the encrypted chunks and resolves the associated open storage signal. Queue publication can then use the normal outbox. A duplicate pending event uses the **first** payload and decisions even if routing changed. Completed filtered decisions remain terminal. An empty destination list is valid.

The first sweep becomes eligible one minute after staging. The five-minute schedule claims due events in order and backs off from five minutes to one hour. A claim advances its own due time before attempting work, so interrupted or overlapping sweeps do not require manual lease cleanup. Each pass handles at most 20 events and 24 encrypted chunks, with one write attempt per object. Outbox delivery and normal pruning skip incomplete intake. D1 pruning also skips active deliveries. Held payloads remain encrypted until successful release, including during a prolonged outage. Monitor capacity and keep old keys available. D1 backups and Time Travel may retain earlier encrypted copies after release.

For older versions without a recovery marker, the sweep checks recent events between five minutes and one day old that have no delivery decisions or previous persistence signal. It checks up to ten object pairs per pass and reports missing objects without inferring delivery intent. Older retained history is outside this check. Do not roll back to a Worker that ignores delivery holds while staged events exist.

## Capacity and plan limits

The recovery buffer admits up to 128 MiB of encoded ciphertext per database. A full buffer rejects the **whole** new transaction. This cap excludes ordinary metadata, indexes, SQLite overhead and history. A smaller remaining database allowance can be exhausted first. Inspect the database and restore storage availability before redelivery. For a raw body and normalized JSON of 64 KiB each, allow about 171 KiB per event after base64 plus header and authentication overhead, or roughly 760 concurrent events before the buffer fills.

Chunks are at most 512 KiB of ASCII per row, below the D1 row limit of 2,000,000 bytes. The envelope ceiling is 12 MiB encoded per event. For each chunk, budget an insert, a delete and two capacity counter updates in addition to event, delivery and index writes. At one chunk per event, 25,000 events in a day would consume the Free account's 100,000 daily written rows on these changes alone. Actual exhaustion can occur earlier. Free limits a database to 500 MB and each Worker invocation to 50 D1 queries, with a batch counted as one query. Twenty recoveries can require 60 calls just to claim, read and release records before other maintenance. An exhausted quota can delay recovery and alerts or reject intake. Lowering the sweep batch and traffic reduces load but increases backlog time. Use the [Paid execution profile](../README.md#cost-guardrails-and-free-compatibility) for the configured burst capacity. Free CPU and daily write capacity are unverified for a particular installation. These are workload estimates. See [D1 limits](https://developers.cloudflare.com/d1/platform/limits/), [batch semantics](https://developers.cloudflare.com/d1/worker-api/d1-database/#batch) and [D1 pricing](https://developers.cloudflare.com/d1/platform/pricing/), verified 2026-12-14.
