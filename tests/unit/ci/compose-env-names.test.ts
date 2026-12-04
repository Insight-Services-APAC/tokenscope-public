import { spawnSync } from 'node:child_process'
import { mkdtempSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'

function compose(rg: string | undefined) {
  const dir = mkdtempSync(join(tmpdir(), 'compose-env-'))
  const envFile = join(dir, 'env')
  const env: Record<string, string> = {
    PATH: process.env.PATH ?? '',
    ENVIRONMENT: 'dev',
    GITHUB_ENV: envFile,
  }
  if (rg !== undefined) env.RG_OVERRIDE = rg
  const r = spawnSync('bash', ['scripts/ci/compose-env-names.sh'], { env, encoding: 'utf8' })
  let written: string
  try { written = readFileSync(envFile, 'utf8') } catch { written = '' }
  return { status: r.status, stdout: r.stdout, written }
}

describe('compose-env-names.sh resource group override', () => {
  it('accepts a valid resource group name', () => {
    const r = compose('rg-my_app.test-01')
    expect(r.status).toBe(0)
    expect(r.written).toContain('AZURE_RESOURCE_GROUP=rg-my_app.test-01')
  })

  it.each(['a b', 'x.', 'a\nINJECTED=1', 'a=b;rm', 'x'.repeat(91)])(
    'refuses %j and writes nothing',
    (bad) => {
      const r = compose(bad)
      expect(r.status).toBe(1)
      expect(r.stdout).toContain('not a valid resource group name')
      expect(r.written).toBe('')
    },
  )
})
