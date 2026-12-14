import type { Env } from './index'
import { MAX_PARTS, type IngressIdentity } from './ingress-crypto'
import { INGRESS_LOG, LEGACY_BATCH, RECOVERY_BATCH } from './ingress-diagnostics'
import { IngressFailure } from './ingress-storage'
import { recordOperationalSignal, resolveOperationalSignal } from './operations'
import { normalizedR2Key, resumeIngress } from './persistence'

const MINUTE_MS = 60_000
const BACKOFF_MINUTES = 5
const MAX_BACKOFF_MINUTES = 60
const LEGACY_WINDOW_MS = 24 * 60 * MINUTE_MS
const LEGACY_GRACE_MS = 5 * MINUTE_MS
const LEGACY_CURSOR = 'ingress:legacy-cursor'
const SWEEP_SIGNAL = { code: 'ingress-persistence-rejected', stage: 'recovery-sweep' } as const

interface Candidate extends IngressIdentity {
  sub_name: string
  source: string
  ingress_due_at: string
  ingress_attempts: number
  parts: number
}

function signalFor(row: Pick<Candidate, 'source' | 'sub_name' | 'id'>) {
  return {
    code: 'ingress-persistence-rejected' as const,
    source: row.source,
    subName: row.sub_name,
    eventId: row.id,
  }
}

// Pre-migration rows cannot prove the intended fanout. Only flag recent missing
// objects, skip known incidents (including acknowledgements), and never invent a plan
async function checkLegacyIngress(env: Env, now: number): Promise<number> {
  const db = env.EVENTS_DB
  const cursor = await db.prepare('SELECT value FROM maintenance_state WHERE key = ?')
    .bind(LEGACY_CURSOR).first<string>('value')
  const rows = await db.prepare(
    `SELECT id, sub_name, source, r2_key, received_at FROM events e
     WHERE ingress_due_at IS NULL AND ingress_completed_at IS NULL
       AND received_at BETWEEN ? AND ?
       AND (received_at, id) > (coalesce(json_extract(?, '$[0]'), ''), coalesce(json_extract(?, '$[1]'), ''))
       AND NOT EXISTS (SELECT 1 FROM deliveries WHERE event_id = e.id)
       AND NOT EXISTS (SELECT 1 FROM operational_signals
                       WHERE event_id = e.id AND code = 'ingress-persistence-rejected')
     ORDER BY received_at, id LIMIT ?`,
  ).bind(new Date(now - LEGACY_WINDOW_MS).toISOString(), new Date(now - LEGACY_GRACE_MS).toISOString(),
    cursor, cursor, LEGACY_BATCH).all<Pick<Candidate, 'id' | 'sub_name' | 'source' | 'r2_key'> & { received_at: string }>()
  let missing = 0
  for (const row of rows.results) {
    const objects = await Promise.all([row.r2_key, normalizedR2Key(row.r2_key)].map(key => env.EVENTS_RAW.head(key)))
    if (objects.some(object => !object)) {
      await recordOperationalSignal(env, { ...signalFor(row), stage: 'legacy-incomplete' })
      missing++
    }
  }
  const last = rows.results.at(-1)
  if (last && rows.results.length === LEGACY_BATCH) {
    await db.prepare(
      `INSERT INTO maintenance_state (key, value, updated_at) VALUES (?, ?, ?)
       ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`,
    ).bind(LEGACY_CURSOR, JSON.stringify([last.received_at, last.id]), new Date(now).toISOString()).run()
  } else if (cursor) {
    await db.prepare('DELETE FROM maintenance_state WHERE key = ?').bind(LEGACY_CURSOR).run()
  }
  return missing
}

export async function recoverIngress(env: Env, now = Date.now()) {
  const started = Date.now()
  const result = { recovered: 0, deferred: 0, missing: 0, limited: false, failed: false }
  try {
    const candidates = await env.EVENTS_DB.prepare(
      `SELECT id, sub_slug, sub_name, source, r2_key, ingress_due_at, ingress_attempts,
              (SELECT count(*) FROM ingress_payloads WHERE event_id = events.id) AS parts
       FROM events WHERE ingress_due_at <= ? ORDER BY ingress_due_at, id LIMIT ?`,
    ).bind(new Date(now).toISOString(), RECOVERY_BATCH + 1).all<Candidate>()
    let parts = 0
    for (const row of candidates.results) {
      if (result.recovered + result.deferred >= RECOVERY_BATCH || parts + row.parts > MAX_PARTS) {
        result.limited = true
        break
      }
      const delay = Math.min(MAX_BACKOFF_MINUTES, BACKOFF_MINUTES * 2 ** row.ingress_attempts)
      const claim = await env.EVENTS_DB.prepare(
        `UPDATE events SET ingress_due_at = ?, ingress_attempts = ingress_attempts + 1
         WHERE id = ? AND r2_key = ? AND ingress_due_at = ?`,
      ).bind(new Date(now + delay * MINUTE_MS).toISOString(), row.id, row.r2_key, row.ingress_due_at).run()
      if (!claim.meta.changes) continue
      parts += row.parts
      try {
        await resumeIngress(env, row)
        result.recovered++
      } catch (error) {
        result.deferred++
        const stage = error instanceof IngressFailure ? error.stage : 'd1-event'
        await recordOperationalSignal(env, {
          ...signalFor(row), stage, attemptedAt: new Date(started).toISOString(),
        })
      }
    }
    result.missing = await checkLegacyIngress(env, now)
    await resolveOperationalSignal(env, SWEEP_SIGNAL)
  } catch {
    result.failed = true
    await recordOperationalSignal(env, SWEEP_SIGNAL)
  }
  const log = result.failed || result.deferred || result.missing || result.limited ? console.warn : console.log
  log({ msg: INGRESS_LOG.SWEEP, ...result, elapsedMs: Date.now() - started })
  return result
}
