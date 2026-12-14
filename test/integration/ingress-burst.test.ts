import { applyD1Migrations, createExecutionContext, createMessageBatch, env } from 'cloudflare:test'
import { afterEach, beforeAll, expect, it, vi } from 'vitest'
import { z } from 'zod'
import { DELIVERY_QUEUE_NAME } from '../../src/delivery'
import worker, { type Env } from '../../src/index'
import { hmacSha256Hex } from '../../src/lib/hmac'
import { OPERATIONS_CONFIG_KEY } from '../../src/lib/runtime-config'
import { subscriptionKvKeyForSlug } from '../../src/lib/subscription'
import { normalizedR2Key } from '../../src/persistence'
import { registerSink } from '../../src/sinks'
import type { NormalizedEvent } from '../../src/types'
import { recordingQueue } from '../helpers/queue'

const SINK = 'synthetic-receiver'
const SECRET_NAME = 'TEST_INCIDENT_KEY'
const EVENTS = [
  'pull_request.labeled', 'pull_request.labeled', 'pull_request.labeled', 'pull_request.labeled',
  'pull_request.review_requested', 'pull_request.opened', 'workflow_run.completed', 'workflow_run.requested',
]
const EXPECTED = ['pull_request.opened', 'workflow_run.completed']
const db = env.EVENTS_DB
const send = vi.fn(async (_event: NormalizedEvent) => {})

beforeAll(async () => {
  await applyD1Migrations(db, env.TEST_MIGRATIONS!)
  registerSink({ type: SINK, configSchema: z.object({}).strict(), send })
})

afterEach(() => { vi.restoreAllMocks() })

it('recovers a burst of signed GitHub events and dispatches only the original eligible notifications', async () => {
  const route = crypto.randomUUID()
  const secret = crypto.randomUUID()
  const subscriptionKey = await subscriptionKvKeyForSlug(route)
  const subscription = {
    name: 'fixture', source: 'github', enabled: true, sinks: [SINK],
    auth: { scheme: 'github-sha256', secretEnv: SECRET_NAME },
    filter: { eventTypes: { include: EXPECTED } },
  }
  await env.SUBS.put(subscriptionKey, JSON.stringify(subscription))
  await env.SINKS.put(`sink:${SINK}`, JSON.stringify({ type: SINK }))
  await env.SUBS.put(OPERATIONS_CONFIG_KEY, JSON.stringify({
    sinks: [SINK], staleDeliveryMinutes: 15, alertCooldownMinutes: 60,
  }))

  const queue = recordingQueue()
  const runtime = { ...env, [SECRET_NAME]: secret, DELIVERY_QUEUE: queue.binding }
  const failed = vi.spyOn(console, 'error').mockImplementation(() => {})
  let now = Date.now()
  vi.spyOn(Date, 'now').mockImplementation(() => now)
  const outage = {
    ...runtime,
    EVENTS_RAW: {
      async put() {
        // Simulate an R2 timeout that exhausts the inline retry window
        now += 9_000
        throw Object.assign(new Error('private-provider-details'), { status: 500 })
      },
    },
  } as unknown as Env

  const requests = await Promise.all(EVENTS.map(async (type, index) => {
    const [kind, action] = type.split('.')
    const raw = JSON.stringify({
      action, repository: { full_name: 'example/project' },
      ...(kind === 'pull_request'
        ? { pull_request: { number: 1, title: 'Review example' }, label: { name: `label-${index}` } }
        : { workflow_run: { name: 'CI', conclusion: action === 'completed' ? 'success' : null } }),
    })
    const signature = await hmacSha256Hex(secret, new TextEncoder().encode(raw))
    const id = crypto.randomUUID()
    const request = () => new Request(`https://hooks.example.com/hook/github/${route}`, {
      method: 'POST', body: raw,
      headers: {
        'content-type': 'application/json', 'x-github-event': kind!, 'x-github-delivery': id,
        'x-hub-signature-256': `sha256=${signature}`,
      },
    })
    return { request, raw, id: `github:${id}`, type }
  }))

  for (const { request } of requests) {
    const response = await worker.fetch(request(), outage, createExecutionContext())
    expect(response.status).toBe(500)
    expect(await response.text()).toBe('internal error')
  }
  const open = () => db.prepare('SELECT count(*) FROM operational_signals WHERE resolved_at IS NULL').first('count(*)')
  expect(failed).toHaveBeenCalledTimes(EVENTS.length)
  expect(JSON.stringify(failed.mock.calls)).not.toContain('private-provider-details')
  expect(await open()).toBe(EVENTS.length)
  expect(queue.messages).toHaveLength(0)
  expect(send).not.toHaveBeenCalled()

  await env.SUBS.put(subscriptionKey, JSON.stringify({ ...subscription, filter: undefined }))
  now += 5 * 60_000
  await worker.scheduled({} as ScheduledController, runtime)
  expect(await open()).toBe(0)
  expect(send).not.toHaveBeenCalled()
  expect(await db.prepare('SELECT bytes FROM ingress_capacity').first('bytes')).toBe(0)
  expect(queue.messages).toHaveLength(EXPECTED.length)
  for (const { raw, id, type } of requests) {
    const key = await db.prepare('SELECT r2_key FROM events WHERE id = ?').bind(id).first<string>('r2_key')
    expect(await (await env.EVENTS_RAW.get(key!))!.text()).toBe(raw)
    expect(await (await env.EVENTS_RAW.get(normalizedR2Key(key!)))!.json()).toMatchObject({ type })
  }
  const batch = () => createMessageBatch(DELIVERY_QUEUE_NAME, queue.messages.map(body => ({
    id: crypto.randomUUID(), timestamp: new Date(), attempts: 1, body,
  })))
  await worker.queue(batch(), runtime)
  await worker.queue(batch(), runtime)
  const replay = await worker.fetch(requests[0]!.request(), runtime, createExecutionContext())
  expect(await replay.json()).toMatchObject({ ok: true, duplicate: true })
  await worker.scheduled({} as ScheduledController, runtime)
  expect(send.mock.calls.map(([event]) => event.type).sort()).toEqual(EXPECTED)
  expect(queue.messages).toHaveLength(EXPECTED.length)
  const states = await db.prepare('SELECT status, count(*) AS total FROM deliveries GROUP BY status ORDER BY status').all()
  expect(states.results).toEqual([
    { status: 'delivered', total: EXPECTED.length },
    { status: 'filtered', total: EVENTS.length - EXPECTED.length },
  ])
})
