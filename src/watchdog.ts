import type { Env } from './index'
import { hasRecoveryKey } from './ingress-crypto'
import { timingSafeEqualString } from './lib/hmac'
import { loadOperationsConfig } from './operations'

const TOKEN = /^[A-Za-z0-9_-]{32,128}$/
const MINUTE_MS = 60_000
// Allow a five-minute dispatch or retry tick plus scheduler jitter
const MAX_ALERT_WAIT_MS = 7 * MINUTE_MS
const HEADERS = { 'Cache-Control': 'private, no-store', 'X-Content-Type-Options': 'nosniff' }

export async function completeSweep(db: D1Database, scheduledTime: number): Promise<void> {
  const scheduledAt = new Date(scheduledTime).toISOString()
  const completedAt = new Date().toISOString()
  await db.prepare(
    `UPDATE watchdog_state SET scheduled_at = ?, completed_at = ?
     WHERE singleton = 1 AND (scheduled_at IS NULL OR scheduled_at < ?)`,
  ).bind(scheduledAt, completedAt, scheduledAt).run()
}

// Lower values win when multiple routes cover the same signal
const OUTCOME = { covered: 0, pending: 1, overdue: 2, retryFailed: 3, permanent: 4, selfExcluded: 5 } as const

// Take the best available route for each signal. A successful or cooling route covers
// the episode even if a second destination failed. A lease alone never proves delivery
const ALERTS = `
  WITH coverage AS (
    SELECT s.fingerprint, min(CASE
      WHEN s.sink_name = target.value THEN ${OUTCOME.selfExcluded}
      WHEN a.alerted_occurrences >= s.occurrences THEN ${OUTCOME.covered}
      WHEN a.alerted_occurrences >= s.episode_occurrence AND a.last_error IS NULL
        AND a.next_attempt_at > ?1 THEN ${OUTCOME.covered}
      WHEN a.attempted_occurrences >= s.episode_occurrence AND a.permanent_failure = 1 THEN ${OUTCOME.permanent}
      WHEN a.attempted_occurrences >= s.episode_occurrence AND a.failure_count >= 2 THEN ${OUTCOME.retryFailed}
      WHEN a.attempted_occurrences >= s.episode_occurrence AND a.failure_since IS NOT NULL
        THEN CASE WHEN a.failure_since <= ?2 THEN ${OUTCOME.overdue} ELSE ${OUTCOME.pending} END
      WHEN a.alerted_occurrences > 0 AND a.next_attempt_at > ?2
        AND a.attempted_occurrences = a.alerted_occurrences THEN ${OUTCOME.pending}
      WHEN coalesce(s.episode_started_at, s.first_seen_at) <= ?2 THEN ${OUTCOME.overdue}
      ELSE ${OUTCOME.pending} END) AS outcome
    FROM operational_signals s CROSS JOIN json_each(?3) target
    LEFT JOIN operational_alert_deliveries a
      ON a.fingerprint = s.fingerprint AND a.sink_name = target.value
    WHERE s.resolved_at IS NULL
    GROUP BY s.fingerprint
  )
  SELECT count(*) FILTER (WHERE outcome = ${OUTCOME.selfExcluded}) AS selfExcluded,
         count(*) FILTER (WHERE outcome = ${OUTCOME.permanent}) AS permanent,
         count(*) FILTER (WHERE outcome = ${OUTCOME.retryFailed}) AS retryFailed,
         count(*) FILTER (WHERE outcome = ${OUTCOME.overdue}) AS overdue,
         count(*) FILTER (WHERE outcome = ${OUTCOME.pending}) AS pending
  FROM coverage`

interface Receipt {
  scheduledAt: string | null
  completedAt: string | null
  unreportedRecoveries: number
}

export async function handleWatchdog(request: Request, env: Env): Promise<Response> {
  const token = env.HOOKRELAY_STATUS_TOKEN
  if (!token || !TOKEN.test(token)) return new Response(null, { status: 404, headers: HEADERS })
  if (!timingSafeEqualString(`Bearer ${token}`, request.headers.get('Authorization') ?? '')) {
    return new Response(null, { status: 401, headers: HEADERS })
  }
  if (request.method !== 'GET') {
    return new Response(null, { status: 405, headers: { ...HEADERS, Allow: 'GET' } })
  }
  const started = Date.now()
  try {
    const operations = await loadOperationsConfig(env)
    const db = env.EVENTS_DB
    const [state, counts] = await db.batch([
      db.prepare(
        `SELECT scheduled_at AS scheduledAt, completed_at AS completedAt,
                unreported_recoveries AS unreportedRecoveries
         FROM watchdog_state WHERE singleton = 1`,
      ),
      db.prepare(ALERTS).bind(new Date(started).toISOString(),
        new Date(started - MAX_ALERT_WAIT_MS).toISOString(), JSON.stringify(operations?.sinks ?? [])),
    ])
    const receipt = state?.results[0] as Receipt | undefined
    const alerts = counts?.results[0]
    if (!receipt || !alerts) throw new Error('watchdog evidence unavailable')
    const { scheduledAt, completedAt, unreportedRecoveries } = receipt
    return Response.json({
      version: 1,
      readAt: new Date().toISOString(),
      intakeReady: hasRecoveryKey(env),
      alertsEnabled: operations !== null,
      sweep: scheduledAt === null ? null : { scheduledAt, completedAt },
      alerts,
      unreportedRecoveries,
    }, { headers: HEADERS })
  } catch {
    console.error(JSON.stringify({
      level: 'error', msg: 'watchdog.status.unavailable', elapsedMs: Date.now() - started,
      requestId: request.headers.get('cf-ray')?.match(/^[0-9a-f]{16,32}-[A-Z]{3}$/i)?.[0] ?? crypto.randomUUID(),
    }))
    return new Response(null, { status: 503, headers: HEADERS })
  }
}
