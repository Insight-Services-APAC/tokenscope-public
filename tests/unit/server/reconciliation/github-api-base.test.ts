import { describe, expect, it } from 'vitest'
import { GITHUB_API_BASE, GithubApiBaseRefused, githubApiBase } from '../../../../server/reconciliation/adapters/github-api-base'

const deployed = (deployEnv: string | undefined, base: string | undefined) =>
  ({ NODE_ENV: 'production', NUXT_DEPLOY_ENV: deployEnv, NUXT_GITHUB_API_BASE: base }) as NodeJS.ProcessEnv

describe('githubApiBase', () => {
  it('is GitHub itself when the setting is absent or empty, in every environment', () => {
    for (const env of ['production', 'staging', 'dev', 'sandbox', undefined]) {
      expect(githubApiBase(deployed(env, undefined))).toBe(GITHUB_API_BASE)
      expect(githubApiBase(deployed(env, '  '))).toBe(GITHUB_API_BASE)
    }
  })

  it('is refused on production, staging and dev, and on a deployment that lost NUXT_DEPLOY_ENV', () => {
    for (const env of ['production', 'prod', 'staging', 'dev', undefined, 'something-else']) {
      expect(() => githubApiBase(deployed(env, 'https://stub.example.test'))).toThrow(GithubApiBaseRefused)
    }
  })

  it('is honoured on a sandbox deployment and on a local stack', () => {
    expect(githubApiBase(deployed('sandbox', 'https://stub.example.test/'))).toBe('https://stub.example.test')
    expect(
      githubApiBase({ NODE_ENV: 'development', NUXT_GITHUB_API_BASE: 'http://localhost:8091' } as NodeJS.ProcessEnv),
    ).toBe('http://localhost:8091')
  })

  it('takes an origin and an optional path only', () => {
    for (const bad of ['not a url', 'ftp://stub.example.test', 'https://u:p@stub.example.test', 'https://stub.example.test/?x=1', 'https://stub.example.test/#a']) {
      expect(() => githubApiBase(deployed('sandbox', bad))).toThrow(GithubApiBaseRefused)
    }
    expect(githubApiBase(deployed('sandbox', 'https://stub.example.test/github'))).toBe('https://stub.example.test/github')
  })
})
