import { handleLifecycleInput, pruneLifecycleHistory } from './management/lifecycle'
import { LIFECYCLE_INPUT_PATH } from './management/lifecycle-contract'
import { handleGitHubAppKeyVerification, GITHUB_APP_KEY_VERIFICATION_PATH } from './management/github-app-key-verification'
import { pruneGitHubAuthHistory } from './configuration/github-auth'
import { configurationQuery } from './configuration/authority'
import { pruneGitHubSetupReviews } from './management/github-setup'
import { handleHandoffPrivate } from './management/github-handoff-private'
import { pruneHandoffHistory } from './management/github-handoff'
import { HANDOFF_PRIVATE_PATH } from './lib/github-handoff'
import './registry'
import { handleAdminEvents, handleAdminRaw, handleAdminRetry } from './admin/events'
import { handleAdminBulkRetry } from './admin/bulk-retry'
import { handleAdminHealth } from './admin/health'
import {
  enqueuePendingDeliveries,
  handleQueueBatch,
} from './delivery'
import { handleEmail, type IncomingEmailMessage } from './email'
import { recoverIngress } from './ingress-recovery'
import { handleHook } from './router'
import { runOperationalMaintenance } from './operations'
import { completeSweep, handleWatchdog } from './watchdog'
import { WATCHDOG_PATH } from './lib/runtime-config'
import { runD1Retention } from './retention'
import { handleManagement } from './management'
import { MANAGEMENT_PATH } from './management/contract'
import { pruneManagementReceipts } from './management/retry'
import { pruneConfigurationReviews } from './management/configuration'
import type { DeliveryMessage } from './types'

const ADMIN_ROOT_PATH = '/admin'
const ADMIN_EVENTS_PATH = '/admin/events'
const ADMIN_HEALTH_PATH = '/admin/health'
const ADMIN_BULK_RETRY_PATH = '/admin/events/retry'

export interface Env {
  SUBS: KVNamespace
  SINKS: KVNamespace
  EVENTS_DB: D1Database
  EVENTS_RAW: R2Bucket
  INGRESS_RECOVERY_KEYS: string
  HOOKRELAY_STATUS_TOKEN?: string
  DELIVERY_QUEUE: Queue<DeliveryMessage>
  DELIVERY_QUEUE_NAME?: string
  DELIVERY_DLQ_NAME?: string
  HOOK_SOURCE_RATE_LIMITER: RateLimit
  HOOK_SUBSCRIPTION_RATE_LIMITER: RateLimit
  HOOK_RATE_LIMIT_SIGNAL: RateLimit
  CF_ACCESS_TEAM_DOMAIN: string
  CF_ACCESS_AUD: string
  MANAGEMENT_CREDENTIALS?: string
  MANAGEMENT_CREDENTIALS_ADDITIONAL?: string
  HOOK_SETUP_KEY?: string
  CF_VERSION_METADATA?: { id: string; tag: string; timestamp: string }
  GITHUB_AUTH_MODE?: string
  GITHUB_AUTH_DESCRIPTOR?: string
  HOOK_SETUP_GITHUB_TOKEN?: string
  HOOK_SETUP_ORIGIN?: string
  HOOK_HANDOFF_KEYS?: string
  /** JSON binding injected by tests via cloudflareTest() miniflare.bindings */
  TEST_MIGRATIONS?: { name: string; queries: string[] }[]
  /** Set to '1' in test env to bypass CF Access JWT verification; never set in production */
  TEST_BYPASS_ACCESS?: string
}

export default {
  async fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    const url = new URL(request.url)
    if (url.pathname === WATCHDOG_PATH) return handleWatchdog(request, env)
    if (url.pathname === GITHUB_APP_KEY_VERIFICATION_PATH) return handleGitHubAppKeyVerification(request, env)
    if (url.pathname === HANDOFF_PRIVATE_PATH) return handleHandoffPrivate(request, env)
    if (url.pathname.startsWith(LIFECYCLE_INPUT_PATH)) return handleLifecycleInput(request, env)
    if (url.pathname === MANAGEMENT_PATH) {
      return handleManagement(request, env)
    }
    if (url.pathname.startsWith('/hook/')) {
      return handleHook(request, env, ctx)
    }
    if (url.pathname === ADMIN_ROOT_PATH) {
      url.pathname = ADMIN_EVENTS_PATH
      return Response.redirect(url.toString())
    }
    if (url.pathname === ADMIN_EVENTS_PATH) {
      return handleAdminEvents(request, env)
    }
    if (url.pathname === ADMIN_HEALTH_PATH) {
      return handleAdminHealth(request, env)
    }
    if (url.pathname === ADMIN_BULK_RETRY_PATH) {
      return handleAdminBulkRetry(request, env)
    }
    const rawMatch = /^\/admin\/events\/([^/]+)\/raw$/.exec(url.pathname)
    if (rawMatch) {
      let eventId: string
      try {
        eventId = decodeURIComponent(rawMatch[1]!)
      } catch {
        return new Response('not found', { status: 404 })
      }
      return handleAdminRaw(request, env, eventId)
    }
    const retryMatch = /^\/admin\/events\/([^/]+)\/deliveries\/([^/]+)\/retry$/.exec(url.pathname)
    if (retryMatch) {
      let eventId: string
      let sinkName: string
      try {
        eventId = decodeURIComponent(retryMatch[1]!)
        sinkName = decodeURIComponent(retryMatch[2]!)
      } catch {
        return new Response('not found', { status: 404 })
      }
      return handleAdminRetry(request, env, eventId, sinkName)
    }
    return new Response('not found', { status: 404 })
  },

  async queue(batch: MessageBatch<unknown>, env: Env): Promise<void> {
    await handleQueueBatch(batch, env)
  },

  async email(message: IncomingEmailMessage, env: Env, ctx: ExecutionContext): Promise<void> {
    await handleEmail(message, env, ctx)
  },

  async scheduled(controller: ScheduledController, env: Env): Promise<void> {
    const scheduledTime = controller.scheduledTime ?? Date.now()
    await recoverIngress(env)
    const result = await enqueuePendingDeliveries(env)
    if (result.queued > 0 || result.deferred > 0) {
      console.log(JSON.stringify({
        level: result.deferred > 0 ? 'warn' : 'info',
        msg: 'delivery.outbox.swept',
        queued: result.queued,
        deferred: result.deferred,
      }))
    }
    const retention = await runD1Retention(env)
    if (retention.status === 'succeeded' && retention.deleted > 0) {
      console.log(JSON.stringify({
        level: 'info',
        msg: 'retention.events.pruned',
        deleted: retention.deleted,
      }))
    }
    const operations = await runOperationalMaintenance(env, scheduledTime)
    if (
      operations.imported > 0 ||
      operations.stale > 0 ||
      operations.delivered > 0 ||
      operations.failed > 0
    ) {
      console.log(JSON.stringify({
        level: operations.failed > 0 ? 'warn' : 'info',
        msg: 'operations.maintenance.completed',
        ...operations,
      }))
    }
    try {
      await pruneManagementReceipts(env)
      await pruneGitHubSetupReviews(env)
      await pruneGitHubAuthHistory(configurationQuery(env.EVENTS_DB))
      await pruneHandoffHistory(env)
      await pruneLifecycleHistory(env)
      await pruneConfigurationReviews(env)
    } catch {
      console.log(JSON.stringify({ level: 'warn', msg: 'management.receipts.prune_deferred' }))
    }
    await completeSweep(env.EVENTS_DB, scheduledTime)
  },
} satisfies ExportedHandler<Env>
