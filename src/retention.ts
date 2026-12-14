import type { Env } from './index'
import { readRuntimeConfiguration } from './configuration/authority'
import { parseRetentionConfig, RETENTION_CONFIG_KEY } from './lib/runtime-config'
import { recordOperationalSignal, resolveOperationalSignal } from './operations'

export const D1_RETENTION_BATCH_SIZE = 100
export const RETENTION_LAST_RUN_KEY = 'retention:last-run'
export const RETENTION_LAST_SUCCESS_KEY = 'retention:last-success'

const DAY_MILLISECONDS = 24 * 60 * 60 * 1000

export type RetentionMaintenanceResult =
  | { status: 'disabled' | 'skipped'; deleted: 0 }
  | { status: 'succeeded'; deleted: number }
  | { status: 'failed'; deleted: 0 }

async function loadRetentionConfig(env: Env): Promise<ReturnType<typeof parseRetentionConfig>> {
  return parseRetentionConfig(await readRuntimeConfiguration(env, 'SUBS', RETENTION_CONFIG_KEY))
}

export async function runD1Retention(
  env: Env,
  now = new Date(),
): Promise<RetentionMaintenanceResult> {
  let retention: ReturnType<typeof parseRetentionConfig>
  try {
    retention = await loadRetentionConfig(env)
  } catch {
    await recordOperationalSignal(env, { code: 'retention-prune-rejected' })
    return { status: 'failed', deleted: 0 }
  }
  if (!retention?.d1Days) return { status: 'disabled', deleted: 0 }

  const timestamp = now.toISOString()
  const dueBefore = new Date(now.getTime() - DAY_MILLISECONDS).toISOString()
  try {
    const claim = await env.EVENTS_DB.prepare(
      `INSERT INTO maintenance_state (key, value, updated_at)
       VALUES (?, 'running', ?)
       ON CONFLICT(key) DO UPDATE SET value = 'running', updated_at = excluded.updated_at
       WHERE maintenance_state.updated_at <= ?`,
    )
      .bind(RETENTION_LAST_RUN_KEY, timestamp, dueBefore)
      .run()
    if (claim.meta.changes === 0) return { status: 'skipped', deleted: 0 }

    const cutoff = new Date(now.getTime() - retention.d1Days * DAY_MILLISECONDS).toISOString()
    const prune = await env.EVENTS_DB.prepare(
      `DELETE FROM events WHERE id IN (
         SELECT id FROM events WHERE received_at < ? AND ingress_due_at IS NULL
           AND NOT EXISTS (SELECT 1 FROM deliveries WHERE event_id = events.id
             AND status IN ('pending', 'queued', 'processing', 'retrying'))
           ORDER BY received_at ASC LIMIT ?
       ) RETURNING 1 AS removed`,
    ).bind(cutoff, D1_RETENTION_BATCH_SIZE).all()
    // D1 meta.changes also counts cascaded delivery deletes
    const deleted = prune.results.length
    await env.EVENTS_DB.prepare(
      `INSERT INTO maintenance_state (key, value, updated_at)
       VALUES (?, ?, ?)
       ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`,
    )
      .bind(
        RETENTION_LAST_SUCCESS_KEY,
        JSON.stringify({ cutoff, deleted }),
        timestamp,
      )
      .run()
    await resolveOperationalSignal(env, { code: 'retention-prune-rejected' })
    return { status: 'succeeded', deleted }
  } catch {
    await recordOperationalSignal(env, { code: 'retention-prune-rejected' })
    return { status: 'failed', deleted: 0 }
  }
}
