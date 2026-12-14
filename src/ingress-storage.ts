export const INGRESS_FAILURES = {
  'd1-capacity': 'D1 ingress recovery storage reached its capacity limit',
  'd1-event': 'D1 could not persist an authenticated event',
  r2: 'R2 could not store the event payloads',
  'd1-deliveries': 'D1 could not prepare the event for delivery',
  'recovery-key': 'The ingress recovery key is unavailable or invalid',
  'recovery-payload': 'The encrypted ingress payload could not be prepared or verified',
  'recovery-sweep': 'The scheduled ingress recovery pass could not finish',
  'legacy-incomplete': 'An older event has no delivery decisions and is missing stored payloads',
  'event-conflict': 'An existing event belongs to a different subscription',
} as const

export type IngressStage = keyof typeof INGRESS_FAILURES

export class IngressFailure extends Error {
  constructor(readonly stage: IngressStage, readonly attempts = 1) {
    super(INGRESS_FAILURES[stage])
  }
}

export interface Payloads {
  keys: { raw: string; json: string }
  raw: Uint8Array
  json: string
  contentType: string
}

const INLINE_ATTEMPTS = 6
const BASE_DELAY_MS = 250
const JITTER = 0.2
const RETRY_WINDOW_MS = 8_000
const RETRY_SCHEDULING_MARGIN_MS = 100

function retryable(error: unknown): boolean {
  const status = (error as { status?: unknown } | null)?.status
  return typeof status !== 'number' || status === 408 || status === 429 || status >= 500
}

// Never replace an object accepted by a concurrent attempt or a write whose response was lost
export async function writePayloads(bucket: R2Bucket, payload: Payloads, inline = true): Promise<number> {
  const started = Date.now()
  const options = (contentType: string) => ({
    onlyIf: new Headers({ 'If-None-Match': '*' }),
    httpMetadata: { contentType },
  })
  let pending = [
    () => bucket.put(payload.keys.raw, payload.raw, options(payload.contentType)),
    () => bucket.put(payload.keys.json, payload.json, options('application/json')),
  ]
  for (let attempt = 1; ; attempt++) {
    const results = await Promise.allSettled(pending.map(async write => write()))
    pending = pending.filter((_, index) => results[index]!.status === 'rejected')
    if (pending.length === 0) return attempt
    const remaining = RETRY_WINDOW_MS - (Date.now() - started) - RETRY_SCHEDULING_MARGIN_MS
    if (!inline || attempt >= INLINE_ATTEMPTS || remaining <= 0 ||
        results.some(result => result.status === 'rejected' && !retryable(result.reason))) {
      throw new IngressFailure('r2', attempt)
    }
    const jittered = Math.floor(BASE_DELAY_MS * 2 ** (attempt - 1) * (1 - JITTER * Math.random()))
    await new Promise(resolve => setTimeout(resolve, Math.min(remaining, jittered)))
    if (Date.now() - started >= RETRY_WINDOW_MS) throw new IngressFailure('r2', attempt)
  }
}
