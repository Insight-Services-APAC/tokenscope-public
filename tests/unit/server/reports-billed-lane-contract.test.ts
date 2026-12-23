// @vitest-environment node
import { describe, it, expect } from 'vitest'
import { readdirSync, readFileSync, statSync } from 'node:fs'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..', '..')
const BILLED_AXIS = join(ROOT, 'server', 'reporting', 'engine', 'billed-axis.ts')

function walk(dir: string): string[] {
  const out: string[] = []
  for (const name of readdirSync(dir)) {
    const full = join(dir, name)
    if (statSync(full).isDirectory()) out.push(...walk(full))
    else if (/\.(ts|vue)$/.test(full)) out.push(full)
  }
  return out
}

function stripComments(src: string): string {
  return src.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:])\/\/.*$/gm, '$1')
}

const SOURCE_DIRS = ['server', 'shared', 'app'].map((d) => join(ROOT, d))

describe('the billed axis reads ONE relation', () => {
  const code = stripComments(readFileSync(BILLED_AXIS, 'utf8'))

  it('reads `provider_usage_fact` (sanity — the assertions below are about real SQL)', () => {
    expect(code).toMatch(/\bprovider_usage_fact\b/)
  })

  it('never reads the ATTRIBUTED lane — a billed figure has no attributed operand', () => {
    expect(code).not.toMatch(/\bv_complete_usage\b/)
    expect(code).not.toMatch(/\bunaccounted_usage\b/)
    expect(code).not.toMatch(/\battribution_record\b/)
    expect(code).not.toMatch(/\battribution_aggregate\b/)
  })

  it('never reads a §B bill view — the billed lane is the fact table, not the ledger', () => {
    expect(code).not.toMatch(/\bv_finance_/)
    expect(code).not.toMatch(/\b(v_bill_line|billRowsSql|spendBilled)\b/)
    expect(code).not.toMatch(/\bcopilot_pool_bill\b/)
    expect(code).not.toMatch(/\bactual_spend\b/)
  })
})

describe('`outsideBilledLane` is gone', () => {
  const files = SOURCE_DIRS.flatMap(walk)

  it('scans the source tree (sanity — files are present)', () => {
    expect(files.length).toBeGreaterThan(100)
  })

  it('appears in no source file, in any casing form', () => {
    for (const f of files) {
      const src = readFileSync(f, 'utf8')
      expect(src, `${f} still references outsideBilledLane`).not.toMatch(/outsideBilledLane/i)
      expect(src, `${f} still references outside_billed_lane`).not.toMatch(/outside_billed_lane/i)
    }
  })

  it('the state that REPLACED it is still declared', async () => {
    const types = readFileSync(join(ROOT, 'shared', 'reports', 'types.ts'), 'utf8')
    for (const state of ['no-data-yet', 'none-in-scope', 'present']) {
      expect(types).toContain(`'${state}'`)
    }
  })
})

describe('the provider-measure authority is the only place the split is written', () => {
  it('agrees with `fetchTierExposure` about which provider meters consumption', async () => {
    const { providerMeasure } = await import('../../../shared/reports/provider-measure')
    const tier = stripComments(
      readFileSync(join(ROOT, 'server', 'reporting', 'engine', 'tier-exposure.ts'), 'utf8'),
    )
    const { exposureKind } = await import('../../../shared/usage/provider-capabilities')
    expect(providerMeasure('github')).toBe('consumption')
    expect(tier).not.toMatch(/provider === 'github'/)
    expect(exposureKind('github', false)).toBe('mix-only')
    expect(exposureKind('github', true)).toBe('cost-and-tokens')
    expect(exposureKind('anthropic', false)).toBe('cost-and-tokens')

    expect(providerMeasure('anthropic')).toBe('billed')
    expect(providerMeasure('some-future-provider')).toBe('billed')
  })
})
