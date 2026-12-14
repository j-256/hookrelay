import { applyD1Migrations, env } from 'cloudflare:test'
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import worker, { type Env } from '../../src/index'
import { enqueuePendingDeliveries, redriveDelivery } from '../../src/delivery'
import { RECOVERY_CAPACITY_BYTES } from '../../src/ingress-crypto'
import { recoverIngress } from '../../src/ingress-recovery'
import { ingestEvent } from '../../src/ingest'
import { importOperationalFallbacks, recordOperationalSignal } from '../../src/operations'
import { RETENTION_CONFIG_KEY } from '../../src/lib/runtime-config'
import { readOptionalSecret } from '../../src/lib/secret'
import { normalizedR2Key, primaryKey } from '../../src/persistence'
import { runD1Retention } from '../../src/retention'
import type { NormalizedEvent, Subscription } from '../../src/types'
import { recordingQueue } from '../helpers/queue'

const SUB_HASH = 'e'.repeat(64)
const PRIVATE = 'sensitive-body-and-provider-details'
const TYPE = 'application/octet-stream'
const RAW = new TextEncoder().encode(PRIVATE)
const EVENT: NormalizedEvent = {
  source: 'fixture', type: 'fixture.test', id: 'first', subName: 'test',
  timestamp: '2026-12-10T08:06:30.100Z', title: 'Fixture', body: PRIVATE, raw: { marker: PRIVATE },
}
const SUB: Subscription = {
  source: EVENT.source, name: EVENT.subName, enabled: true, auth: null,
  sinks: ['send', 'filtered'], sinkFilters: { filtered: { eventTypes: { exclude: ['*'] } } },
}
const db = env.EVENTS_DB
const due = () => db.prepare("UPDATE events SET ingress_due_at = '2000-01-01T00:00:00.000Z' WHERE ingress_due_at IS NOT NULL").run()
const states = async () => (await db.prepare(
  'SELECT sink_name, status, generation FROM deliveries ORDER BY sink_name',
).all()).results
const storedBytes = () => db.prepare('SELECT bytes FROM ingress_capacity').first<number>('bytes')
const objectKey = async () => (await db.prepare('SELECT r2_key FROM events').first<string>('r2_key'))!
const signal = () => db.prepare(
  'SELECT code, summary, resolution_reason, resolved_at FROM operational_signals ORDER BY last_seen_at DESC',
).first()
const send = (runtime: Env, event = EVENT, subscription = SUB, raw = RAW) =>
  ingestEvent(runtime, event, raw, TYPE, SUB_HASH, subscription)

function runtime(unavailable: 'both' | 'json' | 'none' = 'none') {
  const queue = recordingQueue()
  const bucket = unavailable === 'none' ? env.EVENTS_RAW : {
    async put(key: string, body: Uint8Array, options: R2PutOptions) {
      if (unavailable === 'json' && key.endsWith('.raw')) return env.EVENTS_RAW.put(key, body, options)
      throw Object.assign(new Error(PRIVATE), { status: 403 })
    },
  } as unknown as R2Bucket
  return { ...env, EVENTS_RAW: bucket, DELIVERY_QUEUE: queue.binding, messages: queue.messages }
}

beforeAll(async () => {
  await applyD1Migrations(db, env.TEST_MIGRATIONS!)
})

beforeEach(async () => {
  await db.exec('DELETE FROM events; DELETE FROM operational_signals; DELETE FROM maintenance_state; UPDATE ingress_capacity SET bytes = 0')
  await env.SUBS.delete(RETENTION_CONFIG_KEY)
})

afterEach(() => { vi.restoreAllMocks() })

describe('durable ingress', () => {
  it('reproduces the incident, then recovers original bytes and decisions before the same sweep publishes', async () => {
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {})
    const failed = runtime('both')
    await expect(send(failed)).rejects.toMatchObject({ stage: 'r2' })
    expect(failed.messages).toHaveLength(0)
    expect(await signal()).toMatchObject({ code: 'ingress-persistence-rejected', summary: 'R2 could not store the event payloads' })
    const chunks = await db.prepare('SELECT * FROM ingress_payloads').all()
    expect(chunks.results).toHaveLength(1)
    expect(JSON.stringify(chunks.results)).not.toContain(PRIVATE)
    expect(JSON.stringify(errors.mock.calls)).not.toContain(PRIVATE)
    expect(await storedBytes()).toBeGreaterThan(RAW.length)

    const ready = runtime()
    expect(await enqueuePendingDeliveries(ready)).toEqual({ queued: 0, deferred: 0 })
    expect(await redriveDelivery(ready, primaryKey(EVENT), 'send')).toMatchObject({ ok: false })
    expect(await recoverIngress(ready)).toMatchObject({ recovered: 0, deferred: 0 })
    expect(ready.messages).toHaveLength(0)
    await due()
    await worker.scheduled({} as ScheduledController, ready)
    const key = await objectKey()
    const raw = await env.EVENTS_RAW.get(key)
    expect(raw?.httpMetadata?.contentType).toBe(TYPE)
    expect(await raw!.text()).toBe(PRIVATE)
    expect(await (await env.EVENTS_RAW.get(normalizedR2Key(key)))!.json()).toEqual(EVENT)
    expect(await states()).toEqual([
      { sink_name: 'filtered', status: 'filtered', generation: 0 },
      { sink_name: 'send', status: 'queued', generation: 1 },
    ])
    expect(ready.messages).toHaveLength(1)
    expect(JSON.stringify(ready.messages)).not.toContain(PRIVATE)
    expect(await storedBytes()).toBe(0)
    expect(await signal()).toMatchObject({ resolution_reason: 'recovered', resolved_at: expect.any(String) })
    await worker.scheduled({} as ScheduledController, ready)
    expect(ready.messages).toHaveLength(1)
  })

  it('repairs partial storage on a duplicate without accepting replacement policy or body', async () => {
    await expect(send(runtime('json'))).rejects.toMatchObject({ stage: 'r2' })
    const key = await objectKey()
    expect(await env.EVENTS_RAW.head(key)).not.toBeNull()
    expect(await env.EVENTS_RAW.head(normalizedR2Key(key))).toBeNull()
    const altered = { ...SUB, sinks: ['replacement'] }
    const changed = { ...EVENT, title: 'altered', body: 'changed' }
    const ready = runtime()
    for (let i = 0; i < 2; i++) {
      expect(await send(ready, changed, altered, new Uint8Array([1]))).toMatchObject({ duplicate: true })
    }
    expect(await (await env.EVENTS_RAW.get(normalizedR2Key(key)))!.json()).toEqual(EVENT)
    expect(await (await env.EVENTS_RAW.get(key))!.text()).toBe(PRIVATE)
    expect(ready.messages.map(m => m.sinkName)).toEqual(['send'])
    expect(await storedBytes()).toBe(0)
    expect(await states()).toHaveLength(2)
  })

  it('keeps a late R2 failure from reopening a duplicate already recovered by another invocation', async () => {
    const first = runtime()
    const second = runtime()
    const overlapping = {
      ...first,
      EVENTS_RAW: {
        async put(key: string) {
          if (key.endsWith('.json')) await send(second)
          throw Object.assign(new Error('timeout'), { status: 403 })
        },
      } as unknown as R2Bucket,
    }
    await expect(send(overlapping)).rejects.toMatchObject({ stage: 'r2' })
    expect(second.messages).toHaveLength(1)
    expect(await storedBytes()).toBe(0)
    expect(await signal()).toBeNull()
  })

  it('prevents a colliding ID on another subscription from resuming the first event', async () => {
    await expect(send(runtime('both'))).rejects.toMatchObject({ stage: 'r2' })
    const ready = runtime()
    await expect(ingestEvent(ready, EVENT, RAW, TYPE, 'b'.repeat(64), SUB)).rejects.toMatchObject({ stage: 'event-conflict' })
    expect(ready.messages).toHaveLength(0)
    expect(await storedBytes()).toBeGreaterThan(0)
    expect(await env.EVENTS_RAW.head(await objectKey())).toBeNull()
  })

  it('handles a full-size binary payload, multiple D1 chunks, and staged key rotation', async () => {
    const raw = new Uint8Array(1024 * 1024).fill(255)
    const event = { ...EVENT, body: 'x'.repeat(raw.length) }
    await expect(send(runtime('both'), event, SUB, raw)).rejects.toMatchObject({ stage: 'r2' })
    expect(await db.prepare('SELECT count(*) AS n FROM ingress_payloads').first<number>('n')).toBeGreaterThan(1)
    await due()
    const rotated = { ...runtime(), INGRESS_RECOVERY_KEYS: btoa('a'.repeat(32)) + ',' + env.INGRESS_RECOVERY_KEYS }
    expect(await recoverIngress(rotated)).toMatchObject({ recovered: 1, failed: false })
    const key = await objectKey()
    const saved = await (await env.EVENTS_RAW.get(key))!.arrayBuffer()
    expect(await crypto.subtle.digest('SHA-256', saved)).toEqual(await crypto.subtle.digest('SHA-256', raw))
    expect(await storedBytes()).toBe(0)
  })

  it('backs off unavailable keys and never leaks ciphertext or deletes pending records during pruning', async () => {
    await expect(send(runtime('both'))).rejects.toMatchObject({ stage: 'r2' })
    await due()
    const bad = { ...runtime(), INGRESS_RECOVERY_KEYS: btoa('z'.repeat(32)) }
    const now = Date.now()
    expect(await recoverIngress(bad, now)).toMatchObject({ recovered: 0, deferred: 1 })
    expect(await recoverIngress(bad, now)).toMatchObject({ recovered: 0, deferred: 0 })
    expect(await signal()).toMatchObject({ summary: 'The encrypted ingress payload could not be prepared or verified' })
    expect(await env.EVENTS_RAW.head(await objectKey())).toBeNull()
    await env.SUBS.put(RETENTION_CONFIG_KEY, JSON.stringify({ d1Days: 1 }))
    expect(await runD1Retention(bad, new Date(now + 2 * 86_400_000))).toMatchObject({ deleted: 0 })
    expect(await storedBytes()).toBeGreaterThan(0)
    expect(await recoverIngress(runtime(), now + 5 * 60_000)).toMatchObject({ recovered: 1 })
    expect(await storedBytes()).toBe(0)
  })

  it('rejects malformed key material before staging and cannot expose the key to destinations', async () => {
    expect(readOptionalSecret(env, 'INGRESS_RECOVERY_KEYS')).toBeUndefined()
    await expect(send({ ...runtime(), INGRESS_RECOVERY_KEYS: 'invalid' })).rejects.toMatchObject({ stage: 'recovery-key' })
    expect(await db.prepare('SELECT id FROM events').first()).toBeNull()
    expect(await storedBytes()).toBe(0)
  })

  it('rolls back the complete intake transaction when the staging budget is full', async () => {
    await db.prepare('UPDATE ingress_capacity SET bytes = ?').bind(RECOVERY_CAPACITY_BYTES).run()
    try {
      await expect(send(runtime())).rejects.toMatchObject({ stage: 'd1-capacity' })
      expect(await db.prepare('SELECT id FROM events').first()).toBeNull()
      expect(await states()).toEqual([])
      expect(await storedBytes()).toBe(RECOVERY_CAPACITY_BYTES)
    } finally {
      await db.prepare('UPDATE ingress_capacity SET bytes = 0').run()
    }
  })

  it('keeps delayed KV fallback records from reopening a recovered event', async () => {
    await recordOperationalSignal({ ...env, EVENTS_DB: {} as D1Database }, {
      code: 'ingress-persistence-rejected', stage: 'd1-event', eventId: primaryKey(EVENT),
      source: EVENT.source, subName: EVENT.subName,
    })
    await send(runtime())
    await importOperationalFallbacks(env)
    expect(await signal()).toBeNull()
  })

  it('claims a due item once across overlapping scheduled passes', async () => {
    await expect(send(runtime('both'))).rejects.toMatchObject({ stage: 'r2' })
    await due()
    const ready = runtime()
    const results = await Promise.all([recoverIngress(ready), recoverIngress(ready)])
    expect(results.map(item => item.recovered).sort()).toEqual([0, 1])
    expect(await enqueuePendingDeliveries(ready)).toEqual({ queued: 1, deferred: 0 })
    expect(ready.messages).toHaveLength(1)
  })

  it('releases a legitimately empty plan without adding destinations on a later duplicate', async () => {
    const ready = runtime()
    await send(ready, EVENT, { ...SUB, sinks: [] })
    await send(ready)
    expect(await states()).toEqual([])
    expect(await storedBytes()).toBe(0)
    expect(await recoverIngress(ready, Date.now() + 10 * 60_000)).toMatchObject({ missing: 0 })
    expect(ready.messages).toHaveLength(0)
  })
})

describe('interrupted and legacy ingestion', () => {
  it('recovers after both object writes succeed but the release transaction fails', async () => {
    const ready = runtime()
    await db.prepare(`CREATE TRIGGER fixture_interruption BEFORE UPDATE OF ingress_completed_at ON events
      BEGIN SELECT RAISE(ABORT, 'synthetic interruption'); END`).run()
    try {
      await expect(send(ready)).rejects.toMatchObject({ stage: 'd1-deliveries' })
      expect(await storedBytes()).toBeGreaterThan(0)
      expect(ready.messages).toHaveLength(0)
      const key = await objectKey()
      expect(await env.EVENTS_RAW.head(key)).not.toBeNull()
      expect(await env.EVENTS_RAW.head(normalizedR2Key(key))).not.toBeNull()
    } finally {
      await db.prepare('DROP TRIGGER fixture_interruption').run()
    }
    await due()
    await worker.scheduled({} as ScheduledController, ready)
    expect(ready.messages).toHaveLength(1)
    expect(await storedBytes()).toBe(0)
  })

  it('alerts on a stuck write even when the original invocation left no signal', async () => {
    await expect(send(runtime('both'))).rejects.toMatchObject({ stage: 'r2' })
    await db.exec('DELETE FROM operational_signals')
    await due()
    expect(await recoverIngress(runtime('both'))).toMatchObject({ deferred: 1 })
    expect(await signal()).toMatchObject({ summary: 'R2 could not store the event payloads', resolved_at: null })
  })

  it('detects legacy missing objects while preserving acknowledgements and legitimate empty decisions', async () => {
    const now = Date.now()
    const older = 48 * 60 * 60_000
    const recent = 15 * 60_000
    for (const [id, age] of [['known', recent], ['unexplained', recent], ['old', older], ['intact', recent]] as const) {
      await db.prepare(
        `INSERT INTO events(id,received_at,sub_slug,sub_name,source,type,title,r2_key)
         VALUES (?,?,?,'test','fixture','test','example',?)`,
      ).bind(id, new Date(now - age).toISOString(), SUB_HASH, id + '.raw').run()
    }
    await db.prepare(
      `INSERT INTO operational_signals(fingerprint,code,severity,summary,event_id,first_seen_at,last_seen_at,resolved_at)
       VALUES ('reviewed','ingress-persistence-rejected','critical','Earlier','known','2026','2026','2026')`,
    ).run()
    await env.EVENTS_RAW.put('intact.raw', 'test')
    await env.EVENTS_RAW.put('intact.json', '{}')
    const ready = runtime()
    expect(await recoverIngress(ready, now)).toMatchObject({ missing: 1, failed: false })
    expect(await recoverIngress(ready, now)).toMatchObject({ missing: 0 })
    expect((await db.prepare('SELECT event_id FROM operational_signals WHERE resolved_at IS NULL').all()).results)
      .toEqual([{ event_id: 'unexplained' }])
    expect(ready.messages).toHaveLength(0)
  })

  it('rotates the bounded recovery batch past blocked events', async () => {
    const unavailable = runtime('both')
    for (let i = 0; i < 21; i++) {
      await expect(send(unavailable, { ...EVENT, id: String(i) })).rejects.toMatchObject({ stage: 'r2' })
    }
    await due()
    const now = Date.now()
    expect(await recoverIngress(unavailable, now)).toMatchObject({ deferred: 20, limited: true })
    expect(await recoverIngress(runtime(), now)).toMatchObject({ recovered: 1, limited: false })
  })
})
