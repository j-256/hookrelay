import type { z } from 'zod'
import type { Env } from '../index'
import type { Subscription } from '../types'
import { configurationQuery, readConfigurationState, ConfigurationError, type ConfigurationEntry } from '../configuration/authority'
import { readSubscriptionPolicy } from '../configuration/policy'
import { GitHubAuthError } from '../lib/github-app-contract'
import { HANDOFF_PROFILES, HANDOFF_PROFILE_NAMES, handoffSubscriptionName } from '../lib/github-handoff'
import { SUBSCRIPTION_SLUG_RE, subscriptionKvKeyForSlug } from '../lib/subscription'
import type { ManagementPrincipal } from './access'
import type { managementInputs } from './contract'
import { createRuntimeGitHubAuthentication } from './github-auth'
import { readAuditHooks } from './lifecycle-github'

type Input = z.infer<typeof managementInputs.github_repository_audit>
const ROUTE_LIMIT = 100
const unavailable = () => new GitHubAuthError('unavailable')
const sameEvents = (a: readonly string[], b: readonly string[]) =>
  a.length === b.length && b.every(event => a.includes(event))

async function receiver(origin: URL, value: string) {
  const url = new URL(value)
  if (url.origin !== origin.origin) return null
  const match = /^\/hook\/github\/([^/]+)\/?$/.exec(url.pathname)
  if (!match || !SUBSCRIPTION_SLUG_RE.test(match[1]!) || url.username || url.password || url.search || url.hash) return false
  return subscriptionKvKeyForSlug(match[1]!)
}

export async function auditRepository(env: Env, principal: ManagementPrincipal, input: Input) {
  const query = configurationQuery(env.EVENTS_DB)
  const state = await readConfigurationState(query)
  if (state.mode !== 'active') throw new ConfigurationError('inactive', 'Online routing is required for receiver matching')
  const origin = new URL(env.HOOK_SETUP_ORIGIN ?? '')
  if (origin.protocol !== 'https:' || origin.pathname !== '/' || origin.username || origin.password || origin.search || origin.hash) throw unavailable()
  const auth = await createRuntimeGitHubAuthentication(env, principal, input, input.repository, false)
  const { repositoryId, nodeId, hooks, complete } = await readAuditHooks(auth, input.repository).catch(error => {
    if (error instanceof GitHubAuthError) throw error
    throw unavailable()
  })
  const keys = await Promise.all(hooks.map(hook => receiver(origin, hook.config.url)))
  const selected = JSON.stringify(keys.filter(key => typeof key === 'string'))
  const aliases = await query<{ key: string; resourceId: string }>({
    sql: `SELECT alias_key AS key, resource_id AS resourceId FROM configuration_aliases
      WHERE namespace='SUBS' AND alias_key IN (SELECT value FROM json_each(?))`,
    params: [selected],
  })
  const profileName = (profile: keyof typeof HANDOFF_PROFILES) => handoffSubscriptionName(input.repository, profile)
  const names = [...input.linked, ...HANDOFF_PROFILE_NAMES.map(profileName)]
  const entries = await query<ConfigurationEntry>({
    sql: `SELECT namespace, entry_key AS key, resource_id AS resourceId, retired, value FROM configuration_entries
      WHERE namespace='SUBS' AND entry_key LIKE 'sub:sha256:%' AND (
        entry_key IN (SELECT value FROM json_each(?)) OR resource_id IN (SELECT value FROM json_each(?))
        OR json_extract(value,'$.name') COLLATE NOCASE IN (SELECT value FROM json_each(?))
        OR json_extract(value,'$.githubSetup.repository') = ? COLLATE NOCASE
        OR json_extract(value,'$.githubHandoff.repository') = ? COLLATE NOCASE)
      ORDER BY resource_id LIMIT ?`,
    params: [selected, JSON.stringify(aliases.map(alias => alias.resourceId)), JSON.stringify(names),
      input.repository, input.repository, ROUTE_LIMIT + 1],
  })
  if (entries.length > ROUTE_LIMIT || aliases.some(alias => !entries.some(entry => entry.resourceId === alias.resourceId))) throw unavailable()
  const routes = entries.map(entry => {
    const { name, resourceId, source, policy } = readSubscriptionPolicy(entry)
    const sub = JSON.parse(entry.value) as Subscription
    const owner = sub.githubSetup?.repository ?? sub.githubHandoff?.repository
    const profile = HANDOFF_PROFILE_NAMES.find(key => profileName(key).toLowerCase() === name.toLowerCase()) ?? null
    return {
      name, resourceId, profile, retired: Boolean(entry.retired),
      compatible: source === 'github' && sub.auth?.scheme === 'github-sha256' &&
        (!owner || owner.toLowerCase() === input.repository.toLowerCase()) &&
        (!name.toLowerCase().startsWith('github:') || profile !== null || !!owner ||
          (!/^github:[^/:]+\/[^:]+(?::stars|:alerts)?$/i.test(name) && input.linked.includes(name))),
      configured: policy.enabled && policy.sinks.length > 0,
      automatic: Boolean(sub.githubSetup),
      destinations: policy.sinks.length,
    }
  })
  const items = hooks.flatMap(({ id, active, events, config }, i) => {
    const key = keys[i]
    if (key === null) return []
    const alias = aliases.find(item => item.key === key)
    const index = entries.findIndex(entry => alias ? entry.resourceId === alias.resourceId : entry.key === key)
    const route = routes[index]
    const target = !key ? 'invalid' : !route ? 'orphan' : route.retired ? 'retired' : alias ? 'alias' : 'matched'
    const expected = route?.profile ? HANDOFF_PROFILES[route.profile].events :
      route ? (JSON.parse(entries[index]!.value) as Subscription).githubSetup?.events : undefined
    return [{ id, active, events, target, resourceId: route?.resourceId ?? null,
      valid: config.content_type === 'json' && String(config.insecure_ssl) === '0' && (!expected || sameEvents(events, expected)) }]
  })
  const after = await readConfigurationState(query)
  if (state.mode !== after.mode || state.revision !== after.revision || state.authorityId !== after.authorityId)
    throw new ConfigurationError('conflict', 'Routing changed during inspection')
  await auth.assert()
  return { ...state, repository: input.repository, repositoryId, nodeId, complete, items, routes, observedAt: new Date().toISOString() }
}

export async function checkProfileSetup(env: Env, principal: ManagementPrincipal, input: z.infer<typeof managementInputs.github_setup_plan>) {
  if (!input.audit) return
  const { profile, repositoryId } = input.audit
  const result = await auditRepository(env, principal, { ...input, linked: [] })
  const matches = result.routes.filter(route => route.profile === profile)
  if (!result.complete || result.repositoryId !== repositoryId || result.nodeId !== input.audit.nodeId || result.revision !== input.revision ||
      result.authorityId !== input.authorityId || input.name !== handoffSubscriptionName(input.repository, profile) ||
      !sameEvents(input.events, HANDOFF_PROFILES[profile].events) ||
      (input.resourceId ? matches.length !== 1 || matches[0]?.resourceId !== input.resourceId ||
        matches[0].retired || !matches[0].compatible : matches.length !== 0) ||
      result.items.some(item => !item.resourceId || item.resourceId === input.resourceId))
    throw new ConfigurationError('conflict', 'Inspect repository receivers again before installing this profile')
}
