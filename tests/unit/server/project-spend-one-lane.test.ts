// @vitest-environment node
import { readFileSync } from 'node:fs'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, it, expect } from 'vitest'

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..', '..')
const read = (p: string) => readFileSync(join(ROOT, p), 'utf8')

function stripComments(src: string): string {
  return src.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:])\/\/.*$/gm, '$1')
}

const SEAM = 'server/usage/complete-spend.ts'

const SANCTIONED = [
  'completeProjectSpend',
  'completeOneProjectSpend',
  'completeProjectSpendByMember',
  'completeProjectSpendByActivity',
  'completeProjectAxisSpend',
  'completeProjectAxisPopulation',
  'completeCostCentreProjectResiduals',
  'completeCostCentreProjectResidual',
]

const PRODUCERS: {
  file: string
  what: string
  attributionRecord: number
  attributionAggregate: number
  completeUsage: number
  usageRollup?: number
  via?: string
  why?: string
}[] = [
  {
    file: 'server/api/v1/me/projects/[code]/index.get.ts',
    what: 'the project page headline, team table and activity donut',
    attributionRecord: 0,
    attributionAggregate: 0,
    completeUsage: 0,
  },
  {
    file: 'server/usage/my-project-cards.ts',
    what: 'the /projects cards',
    attributionRecord: 0,
    attributionAggregate: 0,
    completeUsage: 0,
  },
  {
    file: 'server/api/v1/me/cost-centres.get.ts',
    what: "the P&L owner's per-project burn and the CC reconciliation",
    attributionRecord: 0,
    attributionAggregate: 0,
    completeUsage: 0,
  },
  {
    file: 'server/api/v1/projects/[id]/consumption.get.ts',
    what: 'the budget editor consumption card ("Manage budget →")',
    attributionRecord: 0,
    attributionAggregate: 0,
    completeUsage: 0,
  },
  {
    file: 'server/workers/budget-alert.ts',
    what: 'the over-budget alert that pages a PM',
    attributionRecord: 0,
    attributionAggregate: 0,
    completeUsage: 0,
  },
  {
    file: 'server/reporting/cost-centres.ts',
    what: "the cost-centre drill's PROJECT axis",
    attributionRecord: 0,
    attributionAggregate: 0,
    completeUsage: 2,
    usageRollup: 9,
    why: "the cost centre's own burn, clamped on the usage row, not on a project",
  },
  {
    file: 'server/reporting/regional.ts',
    what: "the regional drill's PROJECT axis",
    via: 'server/reporting/engine/drivers.ts',
    attributionRecord: 0,
    attributionAggregate: 0,
    completeUsage: 0,
    usageRollup: 5,
    why: 'region-scoped usage figures on other axes, not project spend',
  },
  {
    file: 'server/reporting/across-regions.ts',
    what: "the whole-company drill's PROJECT axis",
    via: 'server/reporting/engine/drivers.ts',
    attributionRecord: 0,
    attributionAggregate: 0,
    completeUsage: 0,
    usageRollup: 9,
    why: 'whole-company usage figures on other axes, not project spend',
  },
  {
    file: 'server/reporting/engine/drivers.ts',
    what: "BOTH reporting scopes' PROJECT axis, scope-parameterised",
    via: 'server/reporting/engine/budget-axis.ts',
    attributionRecord: 0,
    attributionAggregate: 0,
    completeUsage: 0,
    usageRollup: 7,
    why: 'the other five driver axes, each a scope-grain ranking (the teammate axis as three reads: page, page-row breakdown, export)',
  },
  {
    file: 'server/reporting/engine/budget-axis.ts',
    what: 'the BUDGET axis — the shipped attribution, in BOTH lanes',
    attributionRecord: 0,
    attributionAggregate: 0,
    completeUsage: 0,
    why: 'the budget answer is the seam’s alone — no inline lane read at all',
  },
]

const count = (src: string, table: string) =>
  (src.match(new RegExp(`\\b${table}\\b`, 'g')) ?? []).length

describe('project spend has ONE source, at every call site', () => {
  it('the seam itself reads the §A lane and nothing else', () => {
    const code = stripComments(read(SEAM))
    expect(code).toMatch(/\bv_resolved_usage\b/)
    expect(code, 'the seam must not read the unresolved base lane').not.toMatch(
      /\bv_complete_usage(_current)?\b/,
    )
    expect(code, 'the seam must not read the ledger').not.toMatch(/\battribution_record\b/)
    expect(code, 'the seam must not read the OTel-only rollup').not.toMatch(
      /\battribution_aggregate\b/,
    )
  })

  it.each(PRODUCERS)('$file obtains project spend from the seam ($what)', ({ file, via }) => {
    const code = stripComments(read(file))
    if (via) {
      const seen = new Set<string>()
      let current: string = file
      let delegate: string | undefined = via
      while (delegate) {
        expect(seen.has(current), `${file}: delegation cycle at ${current}`).toBe(false)
        seen.add(current)
        const moduleName = delegate.split('/').pop()!.replace(/\.ts$/, '')
        expect(
          stripComments(read(current)),
          `${current} must import its delegate ${delegate}`,
        ).toMatch(new RegExp(`from ['"][^'"]*/${moduleName}['"]`))
        const next: (typeof PRODUCERS)[number] | undefined = PRODUCERS.find(
          (p) => p.file === delegate,
        )
        expect(next, `${delegate} must itself be a listed producer`).toBeDefined()
        current = delegate
        delegate = next!.via
      }
      expect(PRODUCERS.some((p) => p.file === current && !p.via)).toBe(true)
      return
    }
    expect(code, `${file} must import from the project-spend seam`).toMatch(
      /from ['"][^'"]*usage\/complete-spend['"]/,
    )
    const called = SANCTIONED.filter((fn) => code.includes(`${fn}(`))
    expect(
      called.length,
      `${file} imports the seam but calls none of ${SANCTIONED.join(', ')} — ` +
        'a project figure computed some other way is exactly the regression this pins',
    ).toBeGreaterThan(0)
  })

  it.each(PRODUCERS)(
    '$file has no second spend source it could read instead',
    ({ file, attributionRecord, attributionAggregate, completeUsage, usageRollup, why }) => {
      const code = stripComments(read(file))
      const note = why ? ` (allowed: ${why})` : ''
      expect(count(code, 'attribution_record'), `${file}: attribution_record reads${note}`).toBe(
        attributionRecord,
      )
      expect(
        count(code, 'attribution_aggregate'),
        `${file}: attribution_aggregate is the OTel-only, cron-lagged rollup — ` +
          'the source every one of these surfaces was moved OFF',
      ).toBe(attributionAggregate)
      expect(
        count(code, 'v_complete_usage') +
          count(code, 'v_complete_usage_current') +
          count(code, 'v_resolved_usage') +
          count(code, 'v_resolved_usage_current'),
        `${file}: inline lane reads${note} — a project total belongs to the seam, ` +
          'so that one definition can be changed in one place',
      ).toBe(completeUsage)
      expect(
        count(code, 'usage_rollup_daily') + count(code, 'v_usage_rollup_current') + (code.match(/\$\{rollupLive\}/g) ?? []).length,
        `${file}: inline §A rollup reads${note} — the rollup carries project_id ` +
          '(usage-rollup-lane.md R2), so an unpinned read is where a second ' +
          'definition of project spend would land quietly',
      ).toBe(usageRollup ?? 0)
    },
  )

  it('pins the producer list itself — a new project-spend surface must be added here', () => {
    expect(PRODUCERS.length).toBe(10)
    for (const p of PRODUCERS) expect(() => read(p.file)).not.toThrow()
  })
})
