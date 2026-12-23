import { describe, it, expect } from 'vitest'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import {
  costCentreScope,
  summariseCostCentres,
  foldTeammateTierMix,
  NO_PROJECT_ROW_KEY,
  NO_PROJECT_ROW_LABEL,
  type CostCentreCard,
  type VisibleCostCentre,
} from '../../../server/reporting/cost-centres'
import { costCentreBudgetState, MODEL_TIER_BANDS } from '../../../shared/reports/types'
import type { CatalogEntry } from '../../../server/usage/insights'
import { stripComments as stripCommentsShared } from '../../helpers/strip-comments'

const ROOT = join(import.meta.dirname, '../../..')
const read = (p: string) => readFileSync(join(ROOT, p), 'utf8')
const stripComments = (src: string) => stripCommentsShared(src)

function cc(over: Partial<VisibleCostCentre> = {}): VisibleCostCentre {
  return {
    id: 'id-1',
    code: 'c1',
    displayName: 'AI Apps & Data',
    regionId: 'r1',
    regionCode: 'apac',
    owned: false,
    ...over,
  }
}

function card(burnUsd: number, allocationUsd: number): CostCentreCard {
  return {
    id: 'x', code: 'x', displayName: 'X', regionCode: 'apac',
    burnUsd, chargeUsd: 0, allocationUsd,
    utilisation: allocationUsd > 0 ? burnUsd / allocationUsd : null,
    exhaustionDate: null, forecast: null, asOfDate: null,
  }
}

describe('T22 — the ranked ladder is company → regions → cost centres → projects', () => {
  it('the whole-company view ranks REGIONS, and says that is the only place it answers "which region"', () => {
    const across = read('app/components/reporting/ScopeAcrossRegionsView.vue')
    expect(across).toContain('RegionRankCard')
    expect(read('app/components/reporting/across/RegionRankCard.vue')).toContain(
      'data-testid="across-region-rank"',
    )
    expect(across.match(/<RegionRankCard\b/g) ?? [], 'one Regions table on the page').toHaveLength(1)
  })

  it('the COST-CENTRE page no longer ranks cost centres', () => {
    const view = read('app/components/reporting/ScopeCostCentreView.vue')
    expect(view).not.toContain('cc-top-burners')
    expect(view).not.toContain('burnerRows')
    expect(view).not.toContain('Top burners')
    expect(view).not.toContain('ChartRankedBar')
  })

  it('neither cost-centre hero renders a second, TRUNCATED ranking above its table', () => {
    const drill = stripComments(read('app/components/reporting/cost-centre/CcDrill.vue'))
    expect(drill).not.toContain('ChartRankedBar')
    expect(drill).not.toContain('top-n')
  })

  it('NO parent-cost-centre rung exists anywhere in app/, server/ or shared/', () => {
    for (const p of [
      'app/components/reporting/ScopeCostCentreView.vue',
      'app/components/reporting/ScopeCostCentre.vue',
      'app/components/reporting/cost-centre-report-types.ts',
      'server/reporting/cost-centres.ts',
      'server/api/v1/reports/cost-centres/index.get.ts',
      'server/api/v1/reports/cost-centres/[ccId].get.ts',
      'shared/reports/types.ts',
    ]) {
      const src = read(p)
      expect(src, p).not.toContain('parentCostCentreId')
      expect(src, p).not.toContain('hasChildCostCentres')
      expect(src, p).not.toContain('visibleChildCount')
    }
  })
})

describe('T23 — the scope block lands the reader and knows when a selector is one', () => {
  it('ONE visible centre: it is the landing, it is the label, and the list is one long', () => {
    const scope = costCentreScope([cc()])
    expect(scope.defaultCcId).toBe('id-1')
    expect(scope.scopeLabel).toBe('AI Apps & Data')
    expect(scope.options).toHaveLength(1)
  })

  it('several visible centres: the reader lands on the one they OWN, not the one that sorts first', () => {
    const scope = costCentreScope([
      cc({ id: 'a', displayName: 'A Centre' }),
      cc({ id: 'b', displayName: 'B Centre', owned: true }),
      cc({ id: 'c', displayName: 'C Centre' }),
    ])
    expect(scope.defaultCcId).toBe('b')
    expect(scope.scopeLabel).toBe('B Centre')
    expect(scope.options.map((o) => o.id)).toEqual(['a', 'b', 'c'])
  })

  it('a reader who owns none lands on the first VISIBLE centre — never nowhere', () => {
    const scope = costCentreScope([cc({ id: 'a' }), cc({ id: 'b' })])
    expect(scope.defaultCcId).toBe('a')
  })

  it('a region admin, who sees every region, lands on a centre in their own region unless they own one elsewhere', () => {
    const abroad = cc({ id: 'a', regionId: 'r-other' })
    const home = cc({ id: 'b', regionId: 'r-home' })
    expect(costCentreScope([abroad, home], 'r-home').defaultCcId).toBe('b')
    expect(costCentreScope([{ ...abroad, owned: true }, home], 'r-home').defaultCcId).toBe('a')
    expect(costCentreScope([abroad], 'r-home').defaultCcId).toBe('a')
    expect(costCentreScope([abroad, home], null).defaultCcId).toBe('a')
  })

  it('no visible centre at all: null landing, null label, and nothing else on the block', () => {
    const scope = costCentreScope([])
    expect(scope).toEqual({ options: [], defaultCcId: null, scopeLabel: null })
  })
})

describe('T26 — a zero with an allocation is `not-started`, not `ok`', () => {
  it('classifies zero utilisation as not-started while every other band is unmoved', () => {
    expect(costCentreBudgetState(0)).toBe('not-started')
    expect(costCentreBudgetState(null)).toBe('none')
    expect(costCentreBudgetState(0.0001)).toBe('ok')
    expect(costCentreBudgetState(0.5)).toBe('ok')
    expect(costCentreBudgetState(0.8)).toBe('warn')
    expect(costCentreBudgetState(1)).toBe('over')
    expect(costCentreBudgetState(1.4)).toBe('over')
  })

  it('the word is `not-started`, never `idle`', () => {
    const src = read('shared/reports/types.ts')
    expect(src).toContain("'not-started'")
    expect(src).not.toContain('countIdle')
    expect(read('app/composables/useRagState.ts')).toContain(
      "if (pace === 'not-started') return 'Not started'",
    )
  })

  it('the rollup counts it separately, and the five counts still partition the cards', () => {
    const cards = [card(120, 100), card(90, 100), card(10, 100), card(0, 500), card(50, 0)]
    const s = summariseCostCentres(cards, null)
    expect(s.countNotStarted).toBe(1)
    expect(s.countOnTrack).toBe(1)
    expect(
      s.countOverBudget + s.countNearBudget + s.countOnTrack + s.countNotStarted +
        s.countNoAllocation,
    ).toBe(cards.length)
  })
})

const CATALOG: CatalogEntry[] = [
  { model_pattern: 'gpt-5-mini', tier: 'lightweight', sort_order: 50 },
  { model_pattern: 'gpt-5', tier: 'frontier', sort_order: 70 },
  { model_pattern: 'claude-opus', tier: 'frontier', sort_order: 10 },
  { model_pattern: 'claude-sonnet', tier: 'workhorse', sort_order: 20 },
  { model_pattern: 'claude-haiku', tier: 'lightweight', sort_order: 30 },
]
const row = (teammate_id: string | null, model: string | null, value: string) => ({
  teammate_id, model, value,
})

describe('T30 — the drill bands models by the catalogue, and an unknown model is its own band', () => {
  it('an UNMATCHED model lands in `unclassified`, never in the cheapest band', () => {
    const mix = foldTeammateTierMix(
      [row('t1', 'claude-opus-5', '60'), row('t1', 'some-new-model-nobody-catalogued', '40')],
      CATALOG,
    )
    const bands = mix.get('t1')!
    expect(bands.map((b) => b.band)).toEqual(['frontier', 'unclassified'])
    expect(bands.find((b) => b.band === 'unclassified')!.usd).toBe(40)
    expect(bands.find((b) => b.band === 'lightweight')).toBeUndefined()
  })

  it('resolves a model matching TWO patterns by the lowest sort_order, and never twice', () => {
    const bands = foldTeammateTierMix([row('t1', 'gpt-5-mini', '100')], CATALOG).get('t1')!
    expect(bands).toEqual([{ band: 'lightweight', label: 'Economy', usd: 100 }])
    expect(bands.reduce((a, b) => a + b.usd, 0)).toBe(100)
  })

  it('emits bands in the shared hottest-to-coolest order, not the order the scan returned', () => {
    const bands = foldTeammateTierMix(
      [
        row('t1', 'unknown-thing', '1'),
        row('t1', 'claude-haiku-4-5', '2'),
        row('t1', 'claude-sonnet-5', '3'),
        row('t1', 'claude-opus-5', '4'),
      ],
      CATALOG,
    ).get('t1')!
    const order = bands.map((b) => b.band)
    expect(order).toEqual([...MODEL_TIER_BANDS].filter((b) => order.includes(b)))
    expect(order).toEqual(['frontier', 'workhorse', 'lightweight', 'unclassified'])
  })

  it('a NULL model is OMITTED, never banded — it is a different fact from "unclassified"', () => {
    const mix = foldTeammateTierMix(
      [row('t1', null, '999'), row('t1', 'claude-opus-5', '10')],
      CATALOG,
    )
    expect(mix.get('t1')).toEqual([{ band: 'frontier', label: 'Frontier', usd: 10 }])
  })

  it('a teammate with no banded spend gets NO entry — absence is "not available", not "no frontier usage"', () => {
    expect(foldTeammateTierMix([row('t1', null, '50')], CATALOG).get('t1')).toBeUndefined()
    expect(foldTeammateTierMix([row(null, 'claude-opus-5', '50')], CATALOG).size).toBe(0)
  })
})

describe('T30 — the "Not on a project" row is named once, and is not the untagged-axis key', () => {
  it('has its own key and its own words', () => {
    expect(NO_PROJECT_ROW_LABEL).toBe('Not on a project')
    expect(NO_PROJECT_ROW_KEY).toBe('__no_project')
    expect(NO_PROJECT_ROW_KEY).not.toContain('null')
  })

  it('the project axis clamp admits it — a `p`-only clamp structurally cannot', () => {
    const src = read('server/reporting/cost-centres.ts')
    expect(src).toContain('u.project_id IS NULL AND u.cost_owning_unit_id')
  })
})
