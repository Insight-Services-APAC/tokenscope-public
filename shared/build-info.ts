import type { DeployEnv } from './env/deploy-env'

export interface BuildInfo {
  environment: DeployEnv
  version: string
  commit: string | null
}

export function shortCommit(sha: string | null | undefined): string | null {
  if (!sha || sha === 'unknown') return null
  return sha.slice(0, 7)
}

export function formatBuildStamp(info: BuildInfo): string {
  const parts: string[] = []
  if (info.environment !== 'production') parts.push(info.environment)
  if (info.version) parts.push(`v${info.version}`)
  if (info.commit) parts.push(info.commit)
  return parts.join(' · ')
}
