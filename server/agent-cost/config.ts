import { parseOutboundUrl, type OutboundUrlProblem } from '../utils/outbound-url'

const URL_PROBLEMS: Record<OutboundUrlProblem, string> = {
  'not-a-url': 'is not a URL',
  'not-https': 'must be https (http only for localhost)',
  'has-extras': 'must carry no credentials, query or fragment; access is by managed identity',
}

export interface AgentCostConfig {
  containerUrl: string
  path: string
}

export type AgentCostConfigState =
  | { state: 'off' }
  | { state: 'invalid'; problem: string }
  | { state: 'on'; config: AgentCostConfig }

export function agentCostConfigState(env: NodeJS.ProcessEnv = process.env): AgentCostConfigState {
  const raw = (env.NUXT_AGENT_COST_EXPORT_CONTAINER_URL ?? '').trim()
  if (raw === '') return { state: 'off' }
  const target = parseOutboundUrl(raw)
  if ('problem' in target) return { state: 'invalid', problem: `NUXT_AGENT_COST_EXPORT_CONTAINER_URL ${URL_PROBLEMS[target.problem]}` }
  const { url } = target
  const path = (env.NUXT_AGENT_COST_EXPORT_PATH ?? '').trim().replace(/^\/+|\/+$/g, '')
  return { state: 'on', config: { containerUrl: `${url.origin}${url.pathname.replace(/\/+$/, '')}`, path } }
}

// why(invariant): a set but unusable URL reads as off, so no caller ever reaches the network or a route with a bad target.
export function agentCostConfig(env: NodeJS.ProcessEnv = process.env): AgentCostConfig | null {
  const s = agentCostConfigState(env)
  return s.state === 'on' ? s.config : null
}

export function agentCostOn(env: NodeJS.ProcessEnv = process.env): boolean {
  return agentCostConfig(env) !== null
}
