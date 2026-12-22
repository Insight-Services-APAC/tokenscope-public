// @vitest-environment node
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, it, expect } from 'vitest'

const ROOT = join(__dirname, '../../..')
const read = (p: string) => readFileSync(join(ROOT, p), 'utf8')
const norm = (s: string) => s.replace(/\s+/g, ' ').toLowerCase()
const stripComments = (s: string) =>
  s.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:])\/\/.*$/gm, '$1')

const DASHBOARD_HANDLERS = [
  'server/api/v1/me/usage.get.ts',
  'server/api/v1/me/projects/summary.get.ts',
  'server/usage/my-project-cards.ts',
  'server/api/v1/me/projects/[code]/index.get.ts',
  'server/api/v1/me/insights/[id]/ack.post.ts',
]

describe('consumption perf gate', () => {
  it('dashboard handlers contain NO SQL against attribution_record', () => {
    for (const f of DASHBOARD_HANDLERS) {
      expect(norm(read(f)), `${f} must not read attribution_record`).not.toContain(
        'from attribution_record',
      )
    }
  })

  it('the aggregate read-models (consumption, insights) never touch the ledger', () => {
    expect(norm(read('server/usage/consumption.ts'))).not.toContain('from attribution_record')
    expect(norm(read('server/usage/insights.ts'))).not.toContain('from attribution_record')
  })

  it('project-detail.ts ledger reads stay within the sanctioned exception set', () => {
    const src = norm(read('server/usage/project-detail.ts'))
    const matches = src.match(/from attribution_record/g) ?? []
    expect(matches.length).toBe(1)
    expect(src).toContain('ar.ts_event >= ${')
    expect(src).toContain('ar.ts_event < ${')
    expect(
      norm(stripComments(read('server/usage/project-detail.ts'))),
      'must take the window from the caller, not compute its own',
    ).not.toContain("date_trunc('month', now()")
  })

  it('session-economics.ts ledger reads stay within sanctioned exception #2 (W0c D10)', () => {
    expect(norm(read('server/usage/session-economics.ts'))).not.toContain('from attribution_record')
    const src = norm(read('server/usage/session-rows.ts'))
    const matches = src.match(/from attribution_record/g) ?? []
    expect(matches.length).toBe(1)
    expect(src).toContain('ar.teammate_id = (select ${')
    expect(src).toContain('ar.ts_event >= ${')
    expect(src).toContain('ar.ts_event < ${')
    expect(
      norm(stripComments(read('server/usage/session-economics.ts'))),
      'must take the window from the caller, not compute its own',
    ).not.toContain("date_trunc('month', now()")
  })

  it('the disowned-session ledger read is bounded by the person and the window in each arm', () => {
    const src = read('server/usage/corroborated-otel.ts')
    const body = src.slice(src.indexOf('export function disownedLedgerCellsSql'))
    const arms = body.split('UNION ALL')
    expect(arms).toHaveLength(2)
    for (const arm of arms) {
      expect(arm).toContain('JOIN attribution_record ar')
      expect(arm).toContain('ar.teammate_id = ${teammateId}::uuid')
      expect(arm).toContain('ar.ts_event >= ${window.startIso}::timestamptz')
      expect(arm).toContain('ar.ts_event <  ${window.endIso}::timestamptz')
    }
  })

  it('the project-spend seam never reads the ledger or the OTel-only rollup', () => {
    const src = norm(stripComments(read('server/usage/complete-spend.ts')))
    expect(src).not.toContain('from attribution_record')
    expect(src).not.toContain('from attribution_aggregate')
    expect(src, 'the lane the seam reads is the resolved §A view').toContain("const lane = liveof('v_resolved_usage')")
  })

  it('the project page model axis reads the §A lane, not the OTel-only aggregate (07 D7)', () => {
    const src = norm(stripComments(read('server/api/v1/me/projects/[code]/index.get.ts')))
    expect(src, 'the money by model is the mix the seam read gives').toContain('seriespair.then((s) => tomodelrows(s.mix.rows))')
    expect(src).toContain('spendmodelserieswithtaggeddays(')
    expect(src).toContain('by_model: modelmix')
    expect(src, 'the aggregate model series must not be wired back in').not.toContain(
      'fetchmodelseries(',
    )
  })

  it('no project surface computes MTD spend from the aggregate', () => {
    for (const f of [
      'server/usage/consumption.ts',
      'server/api/v1/me/projects/summary.get.ts',
      'server/api/v1/me/projects/[code]/index.get.ts',
      'server/api/v1/me/cost-centres.get.ts',
    ]) {
      expect(norm(read(f)), `${f} must not use fetchMtdSpend`).not.toContain('fetchmtdspend(')
    }
  })
})
