import { applyD1Migrations, env } from 'cloudflare:test'
import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { z } from 'zod'
import type { Env } from '../../src/index'
import type { NormalizedEvent } from '../../src/types'
import { OPERATIONS_FALLBACK_PREFIX } from '../../src/lib/runtime-config'
import {
  dispatchOperationalAlerts,
  importOperationalFallbacks,
  recordOperationalSignal,
  recordStaleDeliveries,
  resolveDeliverySignals,
} from '../../src/operations'
import { registerSink, type Sink } from '../../src/sinks'

const SUB_HASH = 'a'.repeat(64)
const EVENT_ID = 'fixture:operations-event'
const FAILING_SINK = 'operations-observer'
const IMPLICATED_SINK = 'operations-implicated'
const OBSERVER = 'operations-recorder'
const observeSpy = vi.fn(async (_event: NormalizedEvent) => {})
const failureSpy = vi.fn(async () => {
  throw new Error('DATABASE_SECRET must never be stored')
})

const failingSink: Sink<{}> = {
  type: 'operations-test-failure',
  configSchema: z.object({}).strict(),
  send: failureSpy,
}

async function clearFallbacks(): Promise<void> {
  const listed = await env.SUBS.list({ prefix: OPERATIONS_FALLBACK_PREFIX })
  await Promise.all(listed.keys.map((key) => env.SUBS.delete(key.name)))
}

function withUnavailableDatabase(): Env {
  return new Proxy(env as unknown as Env, {
    get(target, property, receiver) {
      if (property === 'EVENTS_DB') {
        return {
          prepare() {
            throw new Error('DATABASE_SECRET must never be stored')
          },
        }
      }
      return Reflect.get(target, property, receiver)
    },
  })
}

beforeAll(async () => {
  await applyD1Migrations(env.EVENTS_DB, env.TEST_MIGRATIONS!)
  try { registerSink(failingSink) } catch {}
  registerSink({ type: OBSERVER, configSchema: z.object({}).strict(), send: observeSpy })
})

beforeEach(async () => {
  failureSpy.mockClear()
  observeSpy.mockClear()
  await env.SINKS.put(`sink:${OBSERVER}`, JSON.stringify({ type: OBSERVER }))
  await env.EVENTS_DB.exec(
    'DELETE FROM operational_alert_deliveries; DELETE FROM operational_signals; DELETE FROM deliveries; DELETE FROM events;',
  )
  await clearFallbacks()
  await env.SINKS.put(`sink:${FAILING_SINK}`, JSON.stringify({ type: failingSink.type }))
  await env.SINKS.put(`sink:${IMPLICATED_SINK}`, JSON.stringify({ type: failingSink.type }))
})

describe('operational signals', () => {
  it('aggregates a fixed summary without accepting exception text', async () => {
    const input = {
      code: 'ingress-authentication-rejected' as const,
      source: 'github',
      subName: 'repo',
    }
    await recordOperationalSignal(env as unknown as Env, input)
    await recordOperationalSignal(env as unknown as Env, input)

    const row = await env.EVENTS_DB.prepare(
      `SELECT code, severity, summary, occurrences, source, sub_name
       FROM operational_signals`,
    ).first<{
      code: string
      severity: string
      summary: string
      occurrences: number
      source: string
      sub_name: string
    }>()
    expect(row).toEqual({
      code: 'ingress-authentication-rejected',
      severity: 'warning',
      summary: 'A known route rejected webhook authentication',
      occurrences: 2,
      source: 'github',
      sub_name: 'repo',
    })
  })

  it('falls back to fixed-field KV and imports it after D1 recovers', async () => {
    await recordOperationalSignal(withUnavailableDatabase(), {
      code: 'ingress-persistence-rejected',
      source: 'github',
      subName: 'repo',
      eventId: 'github:event-1',
    })

    const listed = await env.SUBS.list({ prefix: OPERATIONS_FALLBACK_PREFIX })
    expect(listed.keys).toHaveLength(1)
    const stored = await env.SUBS.get(listed.keys[0]!.name)
    expect(stored).not.toContain('DATABASE_SECRET')
    expect(Object.keys(JSON.parse(stored!)).sort()).toEqual([
      'code',
      'eventId',
      'observedAt',
      'source',
      'subName',
      'version',
    ])

    await expect(importOperationalFallbacks(env as unknown as Env)).resolves.toBe(1)
    expect((await env.SUBS.list({ prefix: OPERATIONS_FALLBACK_PREFIX })).keys).toHaveLength(0)
    await expect(
      env.EVENTS_DB.prepare('SELECT code, occurrences FROM operational_signals').first(),
    ).resolves.toEqual({ code: 'ingress-persistence-rejected', occurrences: 1 })
  })

  it('keeps the failed stage through fallback and coalesces by event across stages', async () => {
    const signal = { code: 'ingress-persistence-rejected' as const, eventId: EVENT_ID }
    await recordOperationalSignal(withUnavailableDatabase(), { ...signal, stage: 'd1-event' })
    await importOperationalFallbacks(env)
    const summary = () => env.EVENTS_DB.prepare('SELECT summary, occurrences FROM operational_signals').first()
    expect(await summary()).toEqual({ summary: 'D1 could not persist an authenticated event', occurrences: 1 })
    await recordOperationalSignal(env, { ...signal, stage: 'r2' })
    expect(await summary()).toEqual({ summary: 'R2 could not store the event payloads', occurrences: 2 })
  })

  it('records stale active deliveries and resolves them on recovery', async () => {
    await env.EVENTS_DB.prepare(
      `INSERT INTO events
       (id, received_at, sub_slug, sub_name, source, type, title, r2_key, fanout_results)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, '{}')`,
    )
      .bind(
        EVENT_ID,
        '2020-01-01T00:00:00.000Z',
        SUB_HASH,
        'fixture-sub',
        'fixture',
        'fixture.event',
        'Fixture event',
        'events/fixture.raw',
      )
      .run()
    await env.EVENTS_DB.prepare(
      `INSERT INTO deliveries
       (event_id, sink_name, status, attempts, created_at, updated_at)
       VALUES (?, ?, 'retrying', 1, ?, ?)`,
    )
      .bind(EVENT_ID, FAILING_SINK, '2020-01-01T00:00:00.000Z', '2020-01-01T00:00:00.000Z')
      .run()

    await expect(recordStaleDeliveries(env as unknown as Env, {
      sinks: [FAILING_SINK],
      alertCooldownMinutes: 60,
      staleDeliveryMinutes: 15,
    })).resolves.toBe(1)
    await expect(
      env.EVENTS_DB.prepare('SELECT code, resolved_at FROM operational_signals').first(),
    ).resolves.toEqual({ code: 'delivery-stale', resolved_at: null })

    await resolveDeliverySignals(env as unknown as Env, EVENT_ID, FAILING_SINK)
    const resolved = await env.EVENTS_DB.prepare(
      'SELECT resolved_at FROM operational_signals',
    ).first<{ resolved_at: string | null }>()
    expect(resolved?.resolved_at).not.toBeNull()
  })

  it('alerts new incidents behind old, already reported signals and respects cooldown', async () => {
    const runtime = env as unknown as Env
    const input = { code: 'ingress-persistence-rejected' as const, eventId: EVENT_ID, stage: 'r2' as const }
    const config = { sinks: [OBSERVER], alertCooldownMinutes: 60, staleDeliveryMinutes: 15 }
    await env.EVENTS_DB.prepare(
      `INSERT INTO operational_signals
       (fingerprint, code, severity, summary, first_seen_at, last_seen_at)
       SELECT printf('%064x', key), 'ingress-persistence-rejected', 'critical', 'Old incident', '2020', '2020'
       FROM json_each(?)`,
    ).bind(JSON.stringify(Array(105).fill(0))).run()
    await env.EVENTS_DB.prepare(
      `INSERT INTO operational_alert_deliveries (fingerprint, sink_name, alerted_occurrences)
       SELECT fingerprint, ?, 1 FROM operational_signals`,
    ).bind(OBSERVER).run()
    await recordOperationalSignal(runtime, input)
    expect(await dispatchOperationalAlerts(runtime, config)).toMatchObject({ delivered: 1, failed: 0 })
    expect(observeSpy).toHaveBeenCalledOnce()
    expect(observeSpy.mock.calls[0]![0].title).toBe('R2 could not store the event payloads')
    await recordOperationalSignal(runtime, input)
    expect((await dispatchOperationalAlerts(runtime, config)).delivered).toBe(0)
    await env.EVENTS_DB.prepare('UPDATE operational_alert_deliveries SET next_attempt_at = ?').bind('2020').run()
    expect((await dispatchOperationalAlerts(runtime, config)).delivered).toBe(1)
    expect(observeSpy).toHaveBeenCalledTimes(2)
    expect(observeSpy.mock.calls[1]![0].body).toContain('Occurrences: 2')
  })

  it('reserves one send per signal and destination across overlapping maintenance passes', async () => {
    const runtime = env as unknown as Env
    const config = { sinks: [OBSERVER, FAILING_SINK], alertCooldownMinutes: 60, staleDeliveryMinutes: 15 }
    await recordOperationalSignal(runtime, { code: 'ingress-persistence-rejected', eventId: EVENT_ID })
    await Promise.all([dispatchOperationalAlerts(runtime, config), dispatchOperationalAlerts(runtime, config)])
    expect(observeSpy).toHaveBeenCalledOnce()
    expect(failureSpy).toHaveBeenCalledOnce()
    const sent = await env.EVENTS_DB.prepare(
      'SELECT sink_name, attempts, alerted_occurrences FROM operational_alert_deliveries ORDER BY sink_name',
    ).all()
    expect(sent.results).toEqual([
      { sink_name: FAILING_SINK, attempts: 1, alerted_occurrences: 0 },
      { sink_name: OBSERVER, attempts: 1, alerted_occurrences: 1 },
    ])
    await env.EVENTS_DB.prepare('UPDATE operational_alert_deliveries SET next_attempt_at = ?').bind('2020').run()
    await dispatchOperationalAlerts(runtime, config)
    expect(observeSpy).toHaveBeenCalledOnce()
    expect(failureSpy).toHaveBeenCalledTimes(2)
  })

  it('continues the backlog in bounded passes and rechecks resolution before sending', async () => {
    const runtime = env as unknown as Env
    const config = { sinks: [OBSERVER], alertCooldownMinutes: 60, staleDeliveryMinutes: 15 }
    for (let i = 0; i < 24; i++) {
      await recordOperationalSignal(runtime, { code: 'ingress-persistence-rejected', eventId: String(i) })
    }
    const first = await dispatchOperationalAlerts(runtime, config)
    expect(first.delivered).toBe(20)
    expect(new Set(observeSpy.mock.calls.map(([event]) => event.id)).size).toBe(20)
    observeSpy.mockImplementationOnce(async () => {
      await env.EVENTS_DB.prepare("UPDATE operational_signals SET resolved_at = '2026'").run()
    })
    const next = await dispatchOperationalAlerts(runtime, config)
    expect(next.delivered).toBe(1)
    expect(new Set(observeSpy.mock.calls.map(([event]) => event.id)).size).toBe(21)
  })

  it('detects additional stale deliveries when earlier ones remain open', async () => {
    const config = { sinks: [OBSERVER], alertCooldownMinutes: 60, staleDeliveryMinutes: 15 }
    await env.EVENTS_DB.prepare(
      `INSERT INTO events (id, received_at, sub_slug, sub_name, source, type, title, r2_key)
       VALUES (?, '2020', ?, 'fixture-sub', 'fixture', 'event', 'Fixture', 'events/fixture.raw')`,
    ).bind(EVENT_ID, SUB_HASH).run()
    await env.EVENTS_DB.prepare(
      `INSERT INTO deliveries (event_id, sink_name, status, created_at, updated_at)
       SELECT ?, 'sink-' || key, 'pending', '2020', '2020' FROM json_each(?)`,
    ).bind(EVENT_ID, JSON.stringify(Array(107).fill(0))).run()
    for (let i = 0; i < 3; i++) await recordStaleDeliveries(env, config)
    const total = await env.EVENTS_DB.prepare('SELECT count(*) AS total FROM operational_signals').first('total')
    expect(total).toBe(107)
  })

  it('skips implicated sinks and does not recurse when an alert fails', async () => {
    await recordOperationalSignal(env as unknown as Env, {
      code: 'delivery-exhausted',
      source: 'fixture',
      subName: 'fixture-sub',
      eventId: EVENT_ID,
      sinkName: IMPLICATED_SINK,
    })

    await expect(dispatchOperationalAlerts(env as unknown as Env, {
      sinks: [IMPLICATED_SINK, FAILING_SINK],
      alertCooldownMinutes: 60,
      staleDeliveryMinutes: 15,
    })).resolves.toEqual({ delivered: 0, failed: 1, skipped: 1 })
    expect(failureSpy).toHaveBeenCalledOnce()
    await expect(
      env.EVENTS_DB.prepare('SELECT COUNT(*) AS total FROM operational_signals').first(),
    ).resolves.toEqual({ total: 1 })
    const alert = await env.EVENTS_DB.prepare(
      `SELECT sink_name, attempts, last_error
       FROM operational_alert_deliveries`,
    ).first<{ sink_name: string; attempts: number; last_error: string }>()
    expect(alert).toEqual({
      sink_name: FAILING_SINK,
      attempts: 1,
      last_error: 'operations alert delivery failed',
    })
    expect(JSON.stringify(alert)).not.toContain('DATABASE_SECRET')
  })
})
