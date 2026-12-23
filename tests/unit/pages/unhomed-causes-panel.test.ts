import { describe, it, expect } from 'vitest'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'

const ROOT = resolve(__dirname, '../../..')
const SRC = readFileSync(resolve(ROOT, 'app/pages/admin/diagnostics.vue'), 'utf8')

const TEMPLATE = SRC.slice(SRC.indexOf('<template>'))

const PANEL_START = TEMPLATE.indexOf('data-testid="admin-diag-unhomed-causes"')
const PANEL = TEMPLATE.slice(PANEL_START, TEMPLATE.indexOf('</UiCard>', PANEL_START))

function says(haystack: string, phrase: string): boolean {
  return new RegExp(phrase.split(/\s+/).map((w) => w.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('\\s+')).test(haystack)
}

function dataStateTokens(src: string): Set<string> {
  const out = new Set<string>()
  for (const m of src.matchAll(/:?data-state="([^"]*)"/g)) {
    const v = m[1]!
    if (/^[a-z-]+$/.test(v)) out.add(v)
    for (const q of v.matchAll(/'([a-z-]+)'/g)) out.add(q[1]!)
  }
  return out
}

describe('unhomed cause-split panel', () => {
  it('renders the unhomed figure from ONE source, and sees every place it appears', () => {
    const abUsdArgs = [...TEMPLATE.matchAll(/abUsd\(([^)]*)\)/g)].map((m) => m[1]!.trim())
    const unhomedRenders = abUsdArgs.filter((a) => /unhomedChargeUsd|\.unhomedUsd/.test(a))
    expect(unhomedRenders).toEqual([
      'abData.diagnostics.unhomedChargeUsd, unhomedIncomplete',
      'h.unhomedUsd, h.unhomedIncomplete',
    ])
    expect(PANEL).not.toContain('unhomedProbe.unhomedUsd')
    expect(says(PANEL, 'in a separate query')).toBe(true)
    expect(says(PANEL, 'the residual will not show it')).toBe(true)
  })

  it('suppresses the breakdown when the residual is non-zero', () => {
    const guard = PANEL.indexOf('v-if="!unhomedReconciles"')
    expect(guard).toBeGreaterThan(-1)

    const buckets = PANEL.indexOf('admin-diag-unhomed-cause-')
    const worklist = PANEL.indexOf('admin-diag-unhomed-worklist-')
    const residualRow = PANEL.indexOf('admin-diag-unhomed-residual')
    expect(buckets).toBeGreaterThan(guard)
    expect(worklist).toBeGreaterThan(guard)
    expect(residualRow).toBeGreaterThan(guard)
    expect(PANEL.slice(guard, buckets)).toContain('<template v-else>')

    expect(says(PANEL, 'must not be used to size any bucket')).toBe(true)
  })

  it('says what a ZERO residual proves — and what it does not', () => {
    expect(says(PANEL, 'the causes SUM to the figure above, and nothing more than that')).toBe(true)

    expect(says(PANEL, 'dropped from one cause and a dollar double-counted in another')).toBe(true)
    expect(says(PANEL, 'does <strong>not</strong> mean')).toBe(true)
    expect(says(PANEL, 'every dollar is in the right cause')).toBe(true)

    expect(says(PANEL, 'no dollar is missing from the split and none is counted twice')).toBe(false)
  })

  it('calls a month empty by COUNTING rows, never by two sums netting to zero', () => {
    const guard = SRC.slice(
      SRC.indexOf('const unhomedNothingToSplit'),
      SRC.indexOf('const unhomedVisibleWorklists'),
    )
    expect(guard).toContain('sourceRows === 0')
    expect(guard).not.toContain('chargeableUsd')
    expect(guard).not.toContain('unhomedUsd')

    expect(PANEL).toContain('v-else-if="unhomedNothingToSplit"')
    expect(says(PANEL, 'No billed rows reached this month at all')).toBe(true)
    expect(says(PANEL, 'and no unhomed spend either')).toBe(false)
  })

  it('states no share for a month whose chargeable nets to zero', () => {
    const start = PANEL.indexOf('data-testid="admin-diag-unhomed-history"')
    const hist = PANEL.slice(start, PANEL.indexOf('admin-diag-unhomed-period-note', start))

    const guard = hist.indexOf('v-if="h.sharePct !== null"')
    expect(guard).toBeGreaterThan(-1)
    const pct = hist.indexOf('sharePct.toFixed')
    expect(pct).toBeGreaterThan(guard)
    expect(hist.slice(guard, pct)).not.toContain('</template>')
    expect(says(hist, 'share undefined: this month’s chargeable nets to $0.00')).toBe(true)

    expect(says(hist, 'No chargeable spend in this month, and none unhomed either')).toBe(true)
  })

  it('distinguishes every kind of zero in the DOM', () => {
    const states = dataStateTokens(PANEL)
    for (const state of ['no-reading', 'not-applicable', 'unknown', 'zero', 'measured']) {
      expect([...states], `missing data-state ${state}`).toContain(state)
    }
    expect(
      [...PANEL.matchAll(/:data-state="causeIsZero\(c\) \? 'zero' : 'measured'"/g)],
    ).toHaveLength(2)
    expect(PANEL).toContain(':data-state="h.state"')

    expect(says(PANEL, 'No reading.')).toBe(true)
    expect(says(PANEL, 'Coverage unknown.')).toBe(true)
    expect(says(PANEL, 'No chargeable spend in this month')).toBe(true)
    expect(says(PANEL, 'Not measured')).toBe(true)
  })

  it('discloses the worklist cap and the money it is showing', () => {
    const start = PANEL.indexOf('admin-diag-unhomed-worklist-')
    const block = PANEL.slice(start, PANEL.indexOf('</div>', start))
    expect(says(block, 'top {{ w.shown }} of {{ w.total }}')).toBe(true)
    expect([...block.matchAll(/abUsd\(w\.shownUsd, w\.chargeIncomplete\)[\s\S]{0,40}abUsd\(w\.bucketUsd, w\.chargeIncomplete\)/g)]).toHaveLength(2)
  })

  it('never prints a dollar figure for an unreadable probe', () => {
    const start = PANEL.indexOf('data-state="no-reading"')
    const noReadingBlock = PANEL.slice(start, PANEL.indexOf('</p>', start))
    expect(noReadingBlock).not.toMatch(/abUsd\(/)
    expect(noReadingBlock).toContain('unhomedError')
  })

  it('renders each month’s RECORDED state from that month’s own data', () => {
    const start = PANEL.indexOf('data-testid="admin-diag-unhomed-history"')
    const hist = PANEL.slice(start, PANEL.indexOf('admin-diag-unhomed-period-note', start))

    expect(hist).toContain('SNAPSHOT_WORD[snapshotKey(h.recorded)]')
    expect(hist).toContain(':data-period-state="snapshotKey(h.recorded)"')
    expect(SRC).toMatch(/recorded:\s*'Recorded'/)
    expect(SRC).toMatch(/'not-recorded':\s*'Not recorded'/)
    expect(SRC).toMatch(/unknown:\s*'Unknown'/)
    expect(hist).not.toMatch(/\{\{[^}]*'(Recorded|Not recorded)'[^}]*\}\}/)

    expect(says(SRC, 'Unknown — the snapshot read for this month failed')).toBe(true)
    expect(says(SRC, 'This is not “not recorded”')).toBe(true)
    expect(PANEL).toContain('snapshotConsequence.unknown')
    expect(PANEL).toContain('snapshotConsequence.recorded')
    expect(PANEL).toContain("snapshotConsequence['not-recorded']")
  })

  it('reuses the existing report-visibility vocabulary instead of inventing one', () => {
    for (const scope of [
      'Across regions',
      'Regional (own region)',
      'Regional (all regions)',
      'Business Units (owned)',
      'Business Units (all)',
      'Finance (whole company)',
    ]) {
      expect(PANEL, `scope name hard-coded in the template: ${scope}`).not.toContain(scope)
    }
    expect(PANEL).toContain('p.scopes')
    expect(PANEL).not.toContain('abData.visibility.label')
    expect(PANEL).not.toContain('abData.visibility.mode')
    expect(PANEL).not.toContain('abData.visibility.description')
    expect(PANEL).not.toContain('visibility.isDefault')
    expect(PANEL).not.toContain('visibility.modes')
    expect(says(PANEL, 'teammates hold elevated grants')).toBe(true)
    expect(PANEL).toContain('abData.visibility.elevated.teammates')
    expect(PANEL).toContain('abData.visibility.elevated.operational')
    expect(PANEL).toContain('abData.visibility.elevated.finance')
    expect(PANEL).toContain('/admin/policies/report-access')
    expect(PANEL).not.toContain('/admin/policies/report-visibility')
  })

  it('says who owns each fix: Admin, the one admin role, who reads this page', () => {
    expect(SRC).toContain('UNHOMED_ACTIONS')
    expect(PANEL).toContain('Owner:')
    expect(PANEL).not.toContain('data-testid="admin-diag-unhomed-handover"')
    expect(SRC).not.toContain('REGION_ADMIN_LABEL')
  })

  it('names the ROLES from the shared persona list, not as free text', () => {
    expect(SRC).toContain("import { REPORT_VISIBILITY_PERSONAS } from '#shared/auth/report-visibility'")
    expect(SRC).toContain('const PERSONA_LABEL')

    const actions = SRC.slice(SRC.indexOf('const UNHOMED_ACTIONS'), SRC.indexOf('const UNHOMED_COUNT_NOUNS'))
    for (const label of ['Region admin', 'Global finance']) {
      expect(actions, `role label re-typed in UNHOMED_ACTIONS: ${label}`).not.toContain(label)
    }
    expect(actions).toContain('ORG_WIDE_LABEL')
    expect(actions).not.toMatch(/owner: '/)
  })

  it('states what is NOT in the figure', () => {
    expect(says(PANEL, 'covers CHARGEABLE spend only')).toBe(true)
    expect(says(PANEL, 'chargeback-exempt spend can also carry no Business Unit')).toBe(true)
  })

  it('admits the history is half live and half snapshot, not uniformly recomputed', () => {
    expect(says(PANEL, 'half live, half snapshot')).toBe(true)
    expect(says(PANEL, 'closed months included')).toBe(true)
    expect(says(PANEL, 'until that month is re-pulled')).toBe(true)

    expect(says(PANEL, 'Every month is recomputed from today’s homing rules')).toBe(false)
  })

  it('passes the no-price flag with every amount that can lack one, and never calls such a cause zero', () => {
    for (const arg of ['c.usd', 'row.usd', 'w.shownUsd', 'w.bucketUsd', 'h.unhomedUsd', 'h.chargeableUsd', 'abData.sectionB', 'abData.delta']) {
      expect(TEMPLATE, arg).not.toContain(`abUsd(${arg})`)
    }
    expect(SRC).toContain('!c.chargeIncomplete && c.usd !== null && Number(c.usd) === 0')
    expect(PANEL).not.toContain('Number(c.usd) === 0')
    expect(says(PANEL, 'share unknown: OpenAI gave no price for some of it')).toBe(true)
  })
})
