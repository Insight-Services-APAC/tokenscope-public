import { describe, it, expect } from 'vitest'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { stripComments as stripCommentsShared } from '../../helpers/strip-comments'

const ROOT = resolve(__dirname, '../../..')

const WINDOWING_PATHS = [
  'shared/reports/clock.ts',
  'shared/reports/day-axis.ts',
  'app/composables/useChartScale.ts',
  'app/components/charts/TrendArea.vue',
  'app/components/charts/StackedBars.vue',
  'app/components/reporting/DateRangeControl.vue',
  'app/components/reporting/period-presets.ts',
  'app/components/reporting/FinancePeriodControl.vue',
  'app/components/reporting/ScopeFinance.vue',
  'app/components/reporting/trend-window.ts',
  'app/components/reporting/ScopeRegional.vue',
  'app/components/reporting/ScopeAcrossRegions.vue',
  'app/pages/projects/index.vue',
  'app/composables/useProjectFormOptions.ts',
  'app/pages/projects/new.vue',
  'app/pages/projects/request.vue',
  'server/reporting/engine/usage-series.ts',
  'server/reporting/engine/chargeback-series.ts',
  'server/api/v1/admin/diagnostics/costing.get.ts',
  'app/components/reporting/drill-contract.ts',
  'app/composables/useDrillContract.ts',
] as const

const BARE_CLOCK = /\bnew\s+Date\s*\(\s*\)|\bDate\s*\.\s*now\s*\(\s*\)/g
const SQL_CLOCK = /\bCURRENT_DATE\b|\bCURRENT_TIMESTAMP\b|\bNOW\s*\(\s*\)/gi

const stripComments = (src: string) => stripCommentsShared(src)

function scanSource(src: string, re: RegExp): string[] {
  const flags = re.flags.includes('g') ? re.flags : `${re.flags}g`
  return stripComments(src).match(new RegExp(re.source, flags)) ?? []
}

function scan(rel: string, re: RegExp): string[] {
  const src = stripComments(readFileSync(resolve(ROOT, rel), 'utf8'))
  const flags = re.flags.includes('g') ? re.flags : `${re.flags}g`
  return src.match(new RegExp(re.source, flags)) ?? []
}

describe('T5 — the windowing and labelling paths hold no clock', () => {
  it.each(WINDOWING_PATHS)('%s has no bare `new Date()` / `Date.now()`', (rel) => {
    expect({ file: rel, hits: scan(rel, BARE_CLOCK) }).toEqual({ file: rel, hits: [] })
  })

  it.each(WINDOWING_PATHS)('%s has no SQL clock (CURRENT_DATE / NOW())', (rel) => {
    expect({ file: rel, hits: scan(rel, SQL_CLOCK) }).toEqual({ file: rel, hits: [] })
  })

  it('the gate itself is honest — it DOES catch a clock read', () => {
    expect(stripComments('const x = new Date()').match(BARE_CLOCK)).toHaveLength(1)
    expect(stripComments('const x = Date.now()').match(BARE_CLOCK)).toHaveLength(1)
    expect(stripComments('GREATEST(CURRENT_DATE, x)').match(SQL_CLOCK)).toHaveLength(1)
    expect(stripComments("date_trunc('week', NOW())").match(SQL_CLOCK)).toHaveLength(1)
    expect(stripComments("ts_event >= now() - interval '7 days'").match(SQL_CLOCK)).toHaveLength(1)
    expect(stripComments('GREATEST(current_date, x)').match(SQL_CLOCK)).toHaveLength(1)
    expect(scanSource("ts_event >= now() - interval '1 day'", SQL_CLOCK)).toHaveLength(1)
    expect(stripComments('new Date(Date.parse(day))').match(BARE_CLOCK)).toBeNull()
    expect(stripComments('new Date(ms)').match(BARE_CLOCK)).toBeNull()
  })

  it('the ONE allowed clock read is the request boundary, and it is singular', () => {
    const src = stripComments(readFileSync(resolve(ROOT, 'server/utils/request-clock.ts'), 'utf8'))
    expect(src.match(BARE_CLOCK)).toHaveLength(1)
  })
})
