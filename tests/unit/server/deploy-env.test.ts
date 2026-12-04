import { describe, it, expect } from 'vitest'
import {
  classifyDeployEnv,
  isDemoCapableEnv,
  type DeployEnv,
} from '../../../shared/env/deploy-env'

describe('classifyDeployEnv', () => {
  const cases: Array<[string, Parameters<typeof classifyDeployEnv>[0], DeployEnv, boolean]> = [
    ['local', { deployEnv: 'local' }, 'local', true],
    ['sandbox', { deployEnv: 'sandbox' }, 'sandbox', true],
    ['dev', { deployEnv: 'dev' }, 'dev', false],
    ['staging', { deployEnv: 'staging' }, 'staging', false],
    ['production', { deployEnv: 'production' }, 'production', false],
    ['prod alias → production', { deployEnv: 'prod' }, 'production', false],
    ['case + whitespace tolerant', { deployEnv: '  DEV  ' }, 'dev', false],
    ['SANDBOX uppercase', { deployEnv: 'SANDBOX' }, 'sandbox', true],

    ['garbage → unknown', { deployEnv: 'garbage' }, 'unknown', false],
    ['typo "sandboxx" → unknown', { deployEnv: 'sandboxx' }, 'unknown', false],

    ['empty + NODE_ENV=production → unknown (DROPPED ENV FAILS CLOSED)', { deployEnv: '', nodeEnv: 'production' }, 'unknown', false],
    ['unset + NODE_ENV=production → unknown', { nodeEnv: 'production' }, 'unknown', false],
    ['empty + NODE_ENV=test → local', { deployEnv: '', nodeEnv: 'test' }, 'local', true],
    ['empty + NODE_ENV=development → local', { deployEnv: '', nodeEnv: 'development' }, 'local', true],
    ['empty + no nodeEnv → local (developer box)', {}, 'local', true],
    ['explicit local even on NODE_ENV=production → local', { deployEnv: 'local', nodeEnv: 'production' }, 'local', true],
  ]

  for (const [label, input, expected, demo] of cases) {
    it(`${label} → ${expected} (demo-capable=${demo})`, () => {
      const got = classifyDeployEnv(input)
      expect(got).toBe(expected)
      expect(isDemoCapableEnv(got)).toBe(demo)
    })
  }
})

describe('isDemoCapableEnv — only {local, sandbox}', () => {
  it('allows exactly local and sandbox', () => {
    expect(isDemoCapableEnv('local')).toBe(true)
    expect(isDemoCapableEnv('sandbox')).toBe(true)
  })
  it('refuses dev, staging, production, unknown', () => {
    for (const e of ['dev', 'staging', 'production', 'unknown'] as DeployEnv[]) {
      expect(isDemoCapableEnv(e)).toBe(false)
    }
  })
})
