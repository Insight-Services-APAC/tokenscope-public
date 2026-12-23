// @vitest-environment node
import { describe, it, expect } from 'vitest'
import { readdirSync, readFileSync, statSync } from 'node:fs'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..', '..')
const SCAN_DIRS = [join(ROOT, 'server', 'api', 'v1', 'reports'), join(ROOT, 'server', 'reporting')]

function walk(dir: string): string[] {
  const out: string[] = []
  for (const name of readdirSync(dir)) {
    const full = join(dir, name)
    if (statSync(full).isDirectory()) out.push(...walk(full))
    else if (full.endsWith('.ts')) out.push(full)
  }
  return out
}

function stripComments(src: string): string {
  return src.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:])\/\/.*$/gm, '$1')
}

const files = SCAN_DIRS.flatMap(walk)

describe('reporting lane firewall', () => {
  it('scans the actual reporting read path (sanity — files are present)', () => {
    expect(files.length).toBeGreaterThanOrEqual(6)
    expect(files.some((f) => f.endsWith('regional.ts'))).toBe(true)
    expect(files.some((f) => f.endsWith('meta.get.ts'))).toBe(true)
  })

  it('the allowed §A rollup source is actually read (usage-rollup-lane.md R5/R7)', () => {
    const readsRollup = files.some((f) =>
      /\busage_rollup_daily\b/.test(stripComments(readFileSync(f, 'utf8'))),
    )
    expect(readsRollup, 'server/reporting/** should read usage_rollup_daily (design R5)').toBe(
      true,
    )
  })

  it('no reporting read path references `attribution_record` (usage lane = v_complete_usage)', () => {
    for (const f of files) {
      const code = stripComments(readFileSync(f, 'utf8'))
      expect(code, `${f} must not read attribution_record`).not.toMatch(/\battribution_record\b/)
    }
  })

  it('no reporting read path names the bill view (bill lane = server/usage/spend)', () => {
    for (const f of files) {
      const code = stripComments(readFileSync(f, 'utf8'))
      expect(code, `${f} must read the bill through the spend module`).not.toMatch(/\bv_bill_line\b/)
    }
  })

  it('no reporting read path references raw `actual_spend` (bill lane = server/usage/spend)', () => {
    for (const f of files) {
      const code = stripComments(readFileSync(f, 'utf8'))
      expect(code, `${f} must not read raw actual_spend`).not.toMatch(/\bactual_spend\b/)
    }
  })

  it('no reporting read path references `attribution_aggregate` (the OTel-only rollup)', () => {
    for (const f of files) {
      const code = stripComments(readFileSync(f, 'utf8'))
      expect(code, `${f} must not read attribution_aggregate`).not.toMatch(
        /\battribution_aggregate\b/,
      )
    }
  })

  it('the ban on the aggregate is a SEPARATE rule, not a side-effect of the record ban', () => {
    expect(/\battribution_record\b/.test('FROM attribution_aggregate a')).toBe(false)
    expect(/\battribution_aggregate\b/.test('FROM attribution_aggregate a')).toBe(true)
  })
})
