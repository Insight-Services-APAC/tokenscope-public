export type DeployEnv = 'local' | 'sandbox' | 'dev' | 'staging' | 'production' | 'unknown'

const DEMO_CAPABLE_ENVS: ReadonlySet<DeployEnv> = new Set<DeployEnv>(['local', 'sandbox'])

const NAMED_ENVS: ReadonlySet<string> = new Set(['local', 'sandbox', 'dev', 'staging', 'production'])

export interface ClassifyInput {
  deployEnv?: string | null
  nodeEnv?: string | null
}

// why(security): only local and sandbox may be demo-capable; an empty or unrecognised deploy env in a production container classifies unknown and refuses.
export function classifyDeployEnv({ deployEnv, nodeEnv }: ClassifyInput): DeployEnv {
  let raw = (deployEnv ?? '').trim().toLowerCase()
  if (raw === 'prod') raw = 'production'

  if (raw) {
    return NAMED_ENVS.has(raw) ? (raw as DeployEnv) : 'unknown'
  }

  const node = (nodeEnv ?? '').trim().toLowerCase()
  return node !== 'production' ? 'local' : 'unknown'
}

export function isDemoCapableEnv(env: DeployEnv): boolean {
  return DEMO_CAPABLE_ENVS.has(env)
}

export function currentServerDeployEnv(): DeployEnv {
  return classifyDeployEnv({
    deployEnv: process.env.NUXT_DEPLOY_ENV,
    nodeEnv: process.env.NODE_ENV,
  })
}

export function areStaticBearerAllowed(): boolean {
  return isDemoCapableEnv(currentServerDeployEnv())
}
