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

export const INGRESS_LOG = Object.freeze({
  REJECTED: 'ingress.persistence.rejected',
  RETRIED: 'ingress.r2.recovered',
  SWEEP: 'ingress.sweep',
})

export const INLINE_ATTEMPTS = 6
export const RECOVERY_BATCH = 20
export const LEGACY_BATCH = 10
