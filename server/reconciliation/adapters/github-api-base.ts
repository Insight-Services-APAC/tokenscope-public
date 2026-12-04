import { classifyDeployEnv, isDemoCapableEnv } from '../../../shared/env/deploy-env'

export const GITHUB_API_BASE = 'https://api.github.com'

export class GithubApiBaseRefused extends Error {
  constructor(reason: string) {
    super(`NUXT_GITHUB_API_BASE refused: ${reason}`)
    this.name = 'GithubApiBaseRefused'
  }
}

export function githubApiBase(env: NodeJS.ProcessEnv = process.env): string {
  const raw = (env.NUXT_GITHUB_API_BASE ?? '').trim()
  if (!raw) return GITHUB_API_BASE
  const deployEnv = classifyDeployEnv({ deployEnv: env.NUXT_DEPLOY_ENV, nodeEnv: env.NODE_ENV })
  if (!isDemoCapableEnv(deployEnv)) {
    throw new GithubApiBaseRefused(`only a local or sandbox deployment may set it (this one is ${deployEnv})`)
  }
  let url: URL
  try {
    url = new URL(raw)
  } catch {
    throw new GithubApiBaseRefused('not a URL')
  }
  if (url.protocol !== 'https:' && url.protocol !== 'http:') throw new GithubApiBaseRefused('not http or https')
  if (url.username || url.password || url.search || url.hash) {
    throw new GithubApiBaseRefused('an origin and optional path only')
  }
  return url.toString().replace(/\/+$/, '')
}
