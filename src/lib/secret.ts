import type { Env } from '../index'

export const RECOVERY_SECRET = 'INGRESS_RECOVERY_KEYS'

export const WATCHDOG_SECRET = 'HOOKRELAY_STATUS_TOKEN'

export function isPrivateWorkerSecret(name: string): boolean {
  return name === RECOVERY_SECRET || name === WATCHDOG_SECRET
}

export function readOptionalSecret(env: Env, name: string): string | undefined {
  if (isPrivateWorkerSecret(name)) return undefined
  const value = (env as unknown as Record<string, unknown>)[name]
  return typeof value === 'string' && value.length > 0 ? value : undefined
}

export function readSecret(env: Env, name: string): string {
  const value = readOptionalSecret(env, name)
  if (value === undefined) throw new Error(`secret not set: ${name}`)
  return value
}
