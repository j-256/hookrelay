import { env } from 'cloudflare:test'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { writePayloads } from '../../src/ingress-storage'

const payload = {
  keys: { raw: 'unit/incident.raw', json: 'unit/incident.json' },
  raw: new Uint8Array([0, 127, 255]),
  json: '{"id":"fixture"}',
  contentType: 'application/octet-stream',
}

afterEach(() => {
  vi.restoreAllMocks()
  vi.useRealTimers()
})

describe('ingress storage', () => {
  it('only retries the failed object with jitter long enough for a short outage', async () => {
    vi.useFakeTimers()
    const start = Date.now()
    const put = vi.fn(async (key: string) => {
      if (key === payload.keys.raw && Date.now() - start < 6_000) throw new Error('internal error (10001)')
      return {} as R2Object
    })
    const writes = writePayloads({ put } as unknown as R2Bucket, payload)
    await vi.runAllTimersAsync()
    await expect(writes).resolves.toBe(6)
    expect(put.mock.calls.filter(([key]) => key === payload.keys.json)).toHaveLength(1)
    expect(Date.now() - start).toBeGreaterThanOrEqual(6_000)
    expect(Date.now() - start).toBeLessThan(8_000)
  })

  it('keeps a final retry inside the window when slow failures consume the backoff budget', async () => {
    vi.useFakeTimers()
    vi.spyOn(Math, 'random').mockReturnValue(0)
    const start = Date.now()
    const attempts: number[] = []
    const put = vi.fn(async (key: string) => {
      if (key === payload.keys.raw) {
        attempts.push(Date.now() - start)
        if (Date.now() - start < 6_043) {
          await new Promise(resolve => setTimeout(resolve, 200))
          throw Object.assign(new Error('slow write'), { status: 500 })
        }
      }
      return {} as R2Object
    })
    const writes = writePayloads({ put } as unknown as R2Bucket, payload).catch(error => error)
    await vi.runAllTimersAsync()
    expect(await writes).toBe(6)
    expect(attempts.at(-1)).toBeGreaterThanOrEqual(6_043)
    expect(attempts.at(-1)).toBeLessThan(8_000)
  })

  it('stops retrying a persistent failure and discards provider exception text', async () => {
    vi.useFakeTimers()
    const put = vi.fn(async () => { throw new Error('private-data') })
    const log = vi.spyOn(console, 'log')
    const error = writePayloads({ put } as unknown as R2Bucket, payload).catch((value) => value)
    await vi.runAllTimersAsync()
    expect(await error).toMatchObject({ stage: 'r2', attempts: 6 })
    expect(put).toHaveBeenCalledTimes(12)
    expect(String(await error) + JSON.stringify(log.mock.calls)).not.toContain('private-data')
  })

  it('avoids retrying permanent errors or starting a second inline retry loop in maintenance', async () => {
    const put = vi.fn(async () => { throw Object.assign(new Error('denied'), { status: 403 }) })
    await expect(writePayloads({ put } as unknown as R2Bucket, payload)).rejects.toMatchObject({ attempts: 1 })
    expect(put).toHaveBeenCalledTimes(2)
    put.mockRejectedValue(new Error('transient'))
    await expect(writePayloads({ put } as unknown as R2Bucket, payload, false)).rejects.toMatchObject({ attempts: 1 })
    expect(put).toHaveBeenCalledTimes(4)
  })

  it('preserves an existing object on an overlapping or ambiguously successful write', async () => {
    await env.EVENTS_RAW.put(payload.keys.raw, 'original')
    await writePayloads(env.EVENTS_RAW, payload)
    expect(await (await env.EVENTS_RAW.get(payload.keys.raw))!.text()).toBe('original')
    expect(await (await env.EVENTS_RAW.get(payload.keys.json))!.text()).toBe(payload.json)
  })
})
