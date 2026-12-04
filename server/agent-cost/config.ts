export interface AgentCostConfig {
  containerUrl: string
  path: string
}

export type AgentCostConfigState =
  | { state: 'off' }
  | { state: 'invalid'; problem: string }
  | { state: 'on'; config: AgentCostConfig }

const LOCAL_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]'])

export function agentCostConfigState(env: NodeJS.ProcessEnv = process.env): AgentCostConfigState {
  const raw = (env.NUXT_AGENT_COST_EXPORT_CONTAINER_URL ?? '').trim()
  if (raw === '') return { state: 'off' }
  let url: URL
  try {
    url = new URL(raw)
  } catch {
    return { state: 'invalid', problem: 'NUXT_AGENT_COST_EXPORT_CONTAINER_URL is not a URL' }
  }
  const local = LOCAL_HOSTS.has(url.hostname)
  if (url.protocol !== 'https:' && !(url.protocol === 'http:' && local)) {
    return { state: 'invalid', problem: 'NUXT_AGENT_COST_EXPORT_CONTAINER_URL must be https (http only for localhost)' }
  }
  if (url.username || url.password || url.search || url.hash) {
    return { state: 'invalid', problem: 'NUXT_AGENT_COST_EXPORT_CONTAINER_URL must carry no credentials, query or fragment; access is by managed identity' }
  }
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
