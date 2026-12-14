import { applyD1Migrations, env } from 'cloudflare:test'
import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { z } from 'zod'
import worker, { type Env } from '../../src/index'
import { HttpError } from '../../src/lib/http'
import { OPERATIONS_CONFIG_KEY, WATCHDOG_PATH } from '../../src/lib/runtime-config'
import { readOptionalSecret, WATCHDOG_SECRET } from '../../src/lib/secret'
import { dispatchOperationalAlerts, recordOperationalSignal, resolveOperationalSignal } from '../../src/operations'
import { registerSink } from '../../src/sinks'
import { completeSweep } from '../../src/watchdog'

const token = 'S'.repeat(43)
const runtime: Env = { ...env, HOOKRELAY_STATUS_TOKEN: token }
const send = vi.fn(async () => {})
const sink = 'fixture-destination'
const config = { sinks: [sink], alertCooldownMinutes: 60, staleDeliveryMinutes: 15 }
const signal = { code: 'delivery-exhausted', source: 'fixture', subName: 'private-name', eventId: 'private-event', sinkName: sink } as const
const other = { ...signal, sinkName: 'other-sink' }
const database = runtime.EVENTS_DB
const read = (target = runtime, secret = token, method = 'GET') => worker.fetch(
  new Request(`https://example.org${WATCHDOG_PATH}`, { method, headers: { Authorization: 'Bearer ' + secret } }),
  target, {} as ExecutionContext,
)

async function status() {
  const response = await read()
  expect(response.status).toBe(200)
  expect(response.headers.get('cache-control')).toContain('no-store')
  const text = await response.text()
  for (const value of [token, 'private-name', 'private-event', 'fixture-destination', 'other-sink', 'private-error']) {
    expect(text).not.toContain(value)
  }
  return JSON.parse(text)
}

beforeAll(async () => {
  await applyD1Migrations(database, runtime.TEST_MIGRATIONS!)
  registerSink({ type: 'watchdog-recorder', configSchema: z.object({}).strict(), send })
})

beforeEach(async () => {
  send.mockReset()
  await database.exec(`DELETE FROM operational_signals; UPDATE watchdog_state SET scheduled_at = NULL, completed_at = NULL, unreported_recoveries = 0;`)
  await runtime.SUBS.put(OPERATIONS_CONFIG_KEY, JSON.stringify(config))
  for (const name of [sink, 'backup']) {
    await runtime.SINKS.put('sink:' + name, JSON.stringify({ type: 'watchdog-recorder' }))
  }
})

describe('independent observation', () => {
  it('closes access by default and never delegates the status credential to a route', async () => {
    expect(readOptionalSecret(runtime, WATCHDOG_SECRET)).toBeUndefined()
    expect((await read({ ...runtime, HOOKRELAY_STATUS_TOKEN: undefined })).status).toBe(404)
    expect((await read({ ...runtime, HOOKRELAY_STATUS_TOKEN: 'invalid' }, 'invalid')).status).toBe(404)
    expect((await read(runtime, 'T'.repeat(token.length))).status).toBe(401)
    expect((await read(runtime, token, 'POST')).status).toBe(405)
    const broken = { ...runtime, EVENTS_DB: { prepare() { throw new Error('private-error') } } as unknown as D1Database }
    const failure = await read(broken)
    expect(failure.status).toBe(503)
    expect(await failure.text()).toBe('')
  })

  it('requires a completed sweep and ignores a late older completion', async () => {
    expect(await status()).toMatchObject({ version: 1, sweep: null, intakeReady: true, alertsEnabled: true })
    const tick = Date.now() - 1000
    await worker.scheduled({ scheduledTime: tick } as ScheduledController, runtime)
    const observed = await status()
    expect(observed.sweep.scheduledAt).toBe(new Date(tick).toISOString())
    expect(Date.parse(observed.sweep.completedAt)).toBeGreaterThanOrEqual(tick)
    await completeSweep(database, tick - 300_000)
    expect((await status()).sweep).toEqual(observed.sweep)
    await runtime.SUBS.delete(OPERATIONS_CONFIG_KEY)
    expect((await status()).alertsEnabled).toBe(false)
    expect(await (await read({ ...runtime, INGRESS_RECOVERY_KEYS: '' })).json()).toMatchObject({ intakeReady: false })
    expect(send).not.toHaveBeenCalled()
  })

  it('reports self-exclusion immediately and preserves automatic recoveries across polls', async () => {
    await recordOperationalSignal(runtime, signal)
    expect((await status()).alerts).toEqual({ selfExcluded: 1, permanent: 0, retryFailed: 0, overdue: 0, pending: 0 })
    await resolveOperationalSignal(runtime, signal)
    await resolveOperationalSignal(runtime, signal)
    expect(await status()).toMatchObject({ alerts: { selfExcluded: 0 }, unreportedRecoveries: 1 })
    await recordOperationalSignal(runtime, signal)
    await database.exec("UPDATE operational_signals SET resolution_reason = 'accepted-loss', resolved_at = '2026'")
    expect((await status()).unreportedRecoveries).toBe(1)
    expect(send).not.toHaveBeenCalled()
  })

  it('suppresses fallback for another successful recipient, including repeat observations during cooldown', async () => {
    const both = { ...config, sinks: [sink, 'backup'] }
    await runtime.SUBS.put(OPERATIONS_CONFIG_KEY, JSON.stringify(both))
    await recordOperationalSignal(runtime, signal)
    await dispatchOperationalAlerts(runtime, both)
    await recordOperationalSignal(runtime, signal)
    expect(send).toHaveBeenCalledOnce()
    expect(Object.values((await status()).alerts)).toEqual([0, 0, 0, 0, 0])
    await resolveOperationalSignal(runtime, signal)
    expect((await status()).unreportedRecoveries).toBe(0)
    await recordOperationalSignal(runtime, signal)
    await resolveOperationalSignal(runtime, signal)
    expect((await status()).unreportedRecoveries).toBe(1)
  })

  it('distinguishes terminal replies from temporary failures and resets on success', async () => {
    await recordOperationalSignal(runtime, other)
    send.mockRejectedValueOnce(new HttpError('private-error', 404))
    await dispatchOperationalAlerts(runtime, config)
    expect((await status()).alerts.permanent).toBe(1)
    await database.exec("UPDATE operational_alert_deliveries SET next_attempt_at = '2000'")
    await dispatchOperationalAlerts(runtime, config)
    expect(Object.values((await status()).alerts)).toEqual([0, 0, 0, 0, 0])
    await resolveOperationalSignal(runtime, other)
    expect((await status()).unreportedRecoveries).toBe(0)
  })

  it('allows a single transient retry on the next scheduled tick and detects stalled sends', async () => {
    await recordOperationalSignal(runtime, other)
    send.mockRejectedValueOnce(new HttpError('private-error', 429)).mockRejectedValueOnce(new HttpError('private-error', 503))
    const tick = Date.now() - 12_000
    await dispatchOperationalAlerts(runtime, config, tick)
    expect(await database.prepare('SELECT next_attempt_at FROM operational_alert_deliveries').first('next_attempt_at'))
      .toBe(new Date(tick + 300_000).toISOString())
    expect((await status()).alerts).toMatchObject({ pending: 1, permanent: 0, retryFailed: 0 })
    await database.exec("UPDATE operational_alert_deliveries SET next_attempt_at = '2000', failure_since = '2000'")
    expect((await status()).alerts.overdue).toBe(1)
    await recordOperationalSignal(runtime, other)
    await dispatchOperationalAlerts(runtime, config)
    expect((await status()).alerts.retryFailed).toBe(1)
    await database.exec("UPDATE operational_alert_deliveries SET next_attempt_at = '2000'")
    await dispatchOperationalAlerts(runtime, config)
    expect((await status()).alerts.retryFailed).toBe(0)
    await resolveOperationalSignal(runtime, other)
    expect((await status()).unreportedRecoveries).toBe(0)
  })

  it('reports starved new alerts without letting later observations reset the deadline', async () => {
    await recordOperationalSignal(runtime, other)
    await database.exec("UPDATE operational_signals SET first_seen_at = '2000'")
    await recordOperationalSignal(runtime, other)
    expect((await status()).alerts.overdue).toBe(1)
    await dispatchOperationalAlerts(runtime, config)
    expect((await status()).alerts.overdue).toBe(0)
  })
})
