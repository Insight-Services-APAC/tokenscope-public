import { resilientFetch } from '../utils/resilient-fetch'
import { classifyDeployEnv, isDemoCapableEnv } from '../../shared/env/deploy-env'

export class AnthropicHttpError extends Error {
  constructor(what: string, readonly status: number) {
    super(`${what} HTTP ${status}`)
  }
}

// why(security): the admin key rides every request, so the endpoint must be https (http only for local and sandbox) and a redirect is an error, never followed.
export async function keyedFetch(
  url: string,
  headers: Record<string, string> | undefined,
  hasKey: boolean,
): Promise<Response> {
  const target = new URL(url)
  if (hasKey && target.protocol !== 'https:') {
    const env = classifyDeployEnv({ deployEnv: process.env.NUXT_DEPLOY_ENV, nodeEnv: process.env.NODE_ENV })
    if (!isDemoCapableEnv(env) || target.protocol !== 'http:') {
      throw new Error(`Anthropic endpoint ${target.host} refused: the admin key is only sent over https`)
    }
  }
  const res = await resilientFetch(url, { headers, redirect: 'manual' })
  if (res.type === 'opaqueredirect' || (res.status >= 300 && res.status < 400)) {
    throw new Error(`Anthropic endpoint ${target.host} answered with a redirect; refusing to follow it`)
  }
  return res
}
