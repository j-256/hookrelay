import { MAX_PARTS, openPayloads, sealPayloads, type IngressIdentity } from './ingress-crypto'
import { INGRESS_LOG } from './ingress-diagnostics'
import { IngressFailure, writePayloads, type Payloads } from './ingress-storage'
import type { Env } from './index'
import type { DeliveryPlan, FanoutResult, NormalizedEvent } from './types'

export interface PersistResult {
  duplicate: boolean
  legacy: boolean
  r2Keys: { raw: string; json: string }
  receivedAt: string
}

export function primaryKey(event: Pick<NormalizedEvent, 'source' | 'id'>): string {
  return `${event.source}:${event.id}`
}

export function r2Keys(receivedAtIso: string): { raw: string; json: string } {
  const date = receivedAtIso.slice(0, 10).replaceAll('-', '/')
  const prefix = `events/${date}/${crypto.randomUUID()}`
  return { raw: `${prefix}.raw`, json: `${prefix}.json` }
}

export function normalizedR2Key(rawKey: string): string {
  return rawKey.endsWith('.raw') ? `${rawKey.slice(0, -4)}.json` : `${rawKey}.json`
}

const INITIAL_RECOVERY_DELAY_MS = 60_000

interface StoredEvent extends IngressIdentity {
  sub_name: string
  received_at: string
  ingress_due_at: string | null
  ingress_completed_at: string | null
}

// A fresh, random R2 path fences the first writer. A duplicate cannot add destinations,
// replace the sealed bytes, or change filtered decisions while a recovery is pending
async function stage(
  env: Env,
  event: NormalizedEvent,
  row: IngressIdentity,
  receivedAt: string,
  payload: Payloads,
  plans: readonly DeliveryPlan[],
): Promise<StoredEvent> {
  const db = env.EVENTS_DB
  const parts = await sealPayloads(env, row, payload)
  const due = new Date(Date.now() + INITIAL_RECOVERY_DELAY_MS).toISOString()
  const decisions = [...new Map(plans.map(plan => [plan.sinkName, plan])).values()]
  const statements = [
    db.prepare(
      `INSERT INTO events
       (id, received_at, sender_at, sub_slug, sub_name, source, type, title, url, severity, r2_key, ingress_due_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT(id) DO NOTHING`,
    ).bind(row.id, receivedAt, event.timestamp, row.sub_slug, event.subName, event.source, event.type,
      event.title, event.url ?? null, event.severity ?? null, row.r2_key, due),
    db.prepare(
      `INSERT INTO deliveries (event_id, sink_name, status, decision_reason, created_at, updated_at)
       SELECT e.id, json_extract(plan.value, '$.sinkName'),
         CASE WHEN json_extract(plan.value, '$.deliver') THEN 'pending' ELSE 'filtered' END,
         json_extract(plan.value, '$.decisionReason'), e.received_at, e.received_at
       FROM events e, json_each(?) plan WHERE e.id = ? AND e.r2_key = ?`,
    ).bind(JSON.stringify(decisions), row.id, row.r2_key),
    ...parts.map((part, index) => db.prepare(
      `INSERT INTO ingress_payloads (event_id, part, ciphertext)
       SELECT id, ?, ? FROM events WHERE id = ? AND r2_key = ?`,
    ).bind(index, part, row.id, row.r2_key)),
    db.prepare(
      `SELECT id, received_at, sub_slug, sub_name, r2_key, ingress_due_at, ingress_completed_at
       FROM events WHERE id = ?`,
    ).bind(row.id),
  ]
  let results
  try {
    results = await db.batch(statements)
  } catch (error) {
    const capacity = error instanceof Error && error.message.includes('ingress_capacity_limit')
    throw new IngressFailure(capacity ? 'd1-capacity' : 'd1-event')
  }
  const stored = results.at(-1)?.results[0] as StoredEvent | undefined
  if (!stored) throw new IngressFailure('d1-event')
  if (stored.sub_slug !== row.sub_slug && !(stored.sub_slug === 'legacy-redacted' && stored.sub_name === event.subName)) {
    throw new IngressFailure('event-conflict')
  }
  return stored
}

async function finish(env: Env, row: IngressIdentity, payload: Payloads, inline: boolean): Promise<void> {
  const attempts = await writePayloads(env.EVENTS_RAW, payload, inline)
  const now = new Date().toISOString()
  const db = env.EVENTS_DB
  try {
    // Delete the encrypted copy and release the outbox together, including after a crash
    const completed = await db.batch([
      db.prepare(
        `DELETE FROM ingress_payloads WHERE event_id = ?
         AND EXISTS (SELECT 1 FROM events WHERE id = ? AND r2_key = ?)`,
      ).bind(row.id, row.id, row.r2_key),
      db.prepare(
        `UPDATE events SET ingress_due_at = NULL, ingress_completed_at = ?
         WHERE id = ? AND r2_key = ? AND ingress_due_at IS NOT NULL`,
      ).bind(now, row.id, row.r2_key),
      db.prepare(
        `UPDATE operational_signals SET resolved_at = ?, resolution_reason = 'recovered'
         WHERE code = 'ingress-persistence-rejected' AND event_id = ? AND resolved_at IS NULL
           AND EXISTS (SELECT 1 FROM events e WHERE e.id = ? AND e.r2_key = ? AND e.sub_name = operational_signals.sub_name)`,
      ).bind(now, row.id, row.id, row.r2_key),
      db.prepare(
        'SELECT 1 FROM events WHERE id = ? AND r2_key = ? AND ingress_completed_at IS NOT NULL',
      ).bind(row.id, row.r2_key),
    ])
    if (!completed.at(-1)?.results.length) throw new IngressFailure('d1-deliveries')
  } catch {
    throw new IngressFailure('d1-deliveries')
  }
  if (attempts > 1) console.warn({ msg: INGRESS_LOG.RETRIED, attempts })
}

export async function resumeIngress(env: Env, row: IngressIdentity, inline = false): Promise<void> {
  const { results } = await env.EVENTS_DB.prepare(
    `SELECT ciphertext FROM ingress_payloads WHERE event_id = ? ORDER BY part LIMIT ?`,
  ).bind(row.id, MAX_PARTS + 1).all<{ ciphertext: string }>()
  if (!results.length) {
    const done = await env.EVENTS_DB.prepare(
      'SELECT 1 FROM events WHERE id = ? AND r2_key = ? AND ingress_completed_at IS NOT NULL',
    ).bind(row.id, row.r2_key).first()
    if (done) return
  }
  const payload = await openPayloads(env, row, results.map(part => part.ciphertext))
  const keys = { raw: row.r2_key, json: normalizedR2Key(row.r2_key) }
  await finish(env, row, { ...payload, keys }, inline)
}

export async function persistEvent(
  env: Env,
  event: NormalizedEvent,
  rawBody: Uint8Array,
  contentType: string,
  subHash: string,
  plans: readonly DeliveryPlan[] = [],
): Promise<PersistResult> {
  const receivedAt = new Date().toISOString()
  const keys = r2Keys(receivedAt)
  const row = { id: primaryKey(event), sub_slug: subHash, r2_key: keys.raw }
  const payload = { keys, raw: rawBody, json: JSON.stringify(event), contentType }
  const stored = await stage(env, event, row, receivedAt, payload, plans)
  if (stored.r2_key === row.r2_key) {
    await finish(env, row, payload, true)
    return { duplicate: false, legacy: false, r2Keys: keys, receivedAt }
  }

  const existing = { raw: stored.r2_key, json: normalizedR2Key(stored.r2_key) }
  if (stored.ingress_due_at) {
    await resumeIngress(env, stored, true)
  } else {
    await writePayloads(env.EVENTS_RAW, { ...payload, keys: existing })
  }
  return {
    duplicate: true,
    legacy: !stored.ingress_due_at && !stored.ingress_completed_at,
    r2Keys: existing,
    receivedAt: stored.received_at,
  }
}

export async function loadNormalizedEvent(env: Env, eventId: string): Promise<NormalizedEvent> {
  const row = await env.EVENTS_DB.prepare('SELECT r2_key FROM events WHERE id = ?')
    .bind(eventId)
    .first<{ r2_key: string }>()
  if (!row) throw new Error(`event not found: ${eventId}`)
  const obj = await env.EVENTS_RAW.get(normalizedR2Key(row.r2_key))
  if (!obj) throw new Error(`normalized event missing from R2: ${eventId}`)
  return JSON.parse(await obj.text()) as NormalizedEvent
}

export async function updateFanoutResult(
  env: Env,
  eventId: string,
  sinkName: string,
  result: FanoutResult,
): Promise<void> {
  await env.EVENTS_DB.prepare(
    `UPDATE events
     SET fanout_results = json_patch(fanout_results, json_object(?, json(?)))
     WHERE id = ?`,
  )
    .bind(sinkName, JSON.stringify(result), eventId)
    .run()
}
