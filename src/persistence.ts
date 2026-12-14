import { writePayloads } from './ingress-storage'
import type { Env } from './index'
import type { FanoutResult, NormalizedEvent } from './types'

export interface PersistResult {
  duplicate: boolean
  r2Keys: { raw: string; json: string }
  receivedAt: string
}

export function primaryKey(event: Pick<NormalizedEvent, 'source' | 'id'>): string {
  return `${event.source}:${event.id}`
}

export function r2Keys(receivedAtIso: string, id = crypto.randomUUID()): { raw: string; json: string } {
  const date = receivedAtIso.slice(0, 10).replaceAll('-', '/')
  const prefix = `events/${date}/${id}`
  return { raw: `${prefix}.raw`, json: `${prefix}.json` }
}

export function normalizedR2Key(rawKey: string): string {
  return rawKey.endsWith('.raw') ? `${rawKey.slice(0, -4)}.json` : `${rawKey}.json`
}

export async function persistEvent(
  env: Env,
  event: NormalizedEvent,
  rawBody: Uint8Array,
  contentType: string,
  subHash: string,
): Promise<PersistResult> {
  const receivedAt = new Date().toISOString()
  const keys = r2Keys(receivedAt)
  const id = primaryKey(event)

  const payload = { raw: rawBody, json: JSON.stringify(event), contentType }
  const insert = await env.EVENTS_DB.prepare(
    `INSERT OR IGNORE INTO events
       (id, received_at, sender_at, sub_slug, sub_name, source, type, title, url, severity, r2_key, fanout_results)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, '{}')`,
  )
    .bind(
      id,
      receivedAt,
      event.timestamp,
      subHash,
      event.subName,
      event.source,
      event.type,
      event.title,
      event.url ?? null,
      event.severity ?? null,
      keys.raw,
    )
    .run()

  if (insert.meta.changes === 0) {
    const existing = await env.EVENTS_DB.prepare('SELECT received_at, r2_key FROM events WHERE id = ?')
      .bind(id)
      .first<{ received_at: string; r2_key: string }>()
    if (!existing) throw new Error(`duplicate event row disappeared: ${id}`)
    const existingKeys = { raw: existing.r2_key, json: normalizedR2Key(existing.r2_key) }
    await writePayloads(env.EVENTS_RAW, { keys: existingKeys, ...payload })
    return { duplicate: true, r2Keys: existingKeys, receivedAt: existing.received_at }
  }

  await writePayloads(env.EVENTS_RAW, { keys, ...payload })

  return { duplicate: false, r2Keys: keys, receivedAt }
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
