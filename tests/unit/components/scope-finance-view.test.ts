// @vitest-environment happy-dom
import { describe, it, expect } from 'vitest'
import { mount } from '@vue/test-utils'
import { defineComponent, h, nextTick, type Ref } from 'vue'
import { providePrintFacts, type ReportPrintFacts } from '../../../app/components/reporting/print-facts'
import ScopeFinanceView from '../../../app/components/reporting/ScopeFinanceView.vue'
import type { FinanceReport, FinanceDrill } from '../../../app/components/reporting/finance-report-types'

const meta = {
  month: '2026-05',
  monthFloor: '2026-05',
  asOfDate: '2026-05-31',
  providerStates: [
    { vendor: 'anthropic' as const, state: 'settling' as const, settlesAt: '2026-06-30', closeRun: false as const },
    { vendor: 'github' as const, state: 'settling' as const, settlesAt: '2026-06-07', invoiceReconciled: false, closeRun: false as const },
  ],
  scope: 'finance' as const,
}

const HOMING = 'Chargeback rows are homed to the current org structure.'

function makeReport(over: Partial<FinanceReport> = {}): FinanceReport {
  return {
    meta,
    billCheck: {
      chargebackUsd: 360,
      billUsd: 360,
      deltaUsd: 0,
      matched: true,
      unsettled: false,
      copilotChargebackUsd: 300,
      copilotLanes: [
        { lane: 'copilot-license', label: 'Copilot License', usd: 200 },
        { lane: 'copilot-usage', label: 'Copilot Usage', usd: 100 },
        { lane: 'copilot-unclassified', label: 'Copilot (unclassified)', usd: 0 },
      ],
      anthropicLanes: [
        { lane: 'claude', label: 'Claude Code', usd: 40 },
        { lane: 'claude-ai', label: 'Claude Chat', usd: 20 },
      ],
      providers: [
        { provider: 'anthropic', billUsd: 60, unsettled: false },
        { provider: 'github', billUsd: 300, unsettled: false },
      ],
    },
    cous: [
      {
        couId: 'a', code: 'a', displayName: 'Practice A', regionCode: 'ra', anthropicUsd: 50, copilotUsd: 300, copilotPending: false, chargeableUsd: 350,
        lanes: [
          { lane: 'claude', label: 'Claude Code', usd: 30 },
          { lane: 'claude-ai', label: 'Claude Chat', usd: 20 },
          { lane: 'copilot', label: 'Copilot', usd: 300 },
        ],
      },
      {
        couId: null, code: null, displayName: 'Unallocated', regionCode: null, anthropicUsd: 0, copilotUsd: 20, copilotPending: false, chargeableUsd: 20,
        lanes: [{ lane: 'copilot', label: 'Copilot', usd: 20 }],
      },
    ],
    copilot: { mode: 'chargeback', pending: false },
    exemptGap: { indicativeUsageUsd: 90, chargebackUsd: 360, gapUsd: -270, copilotChargebackUsd: 300 },
    region: null,
    regionName: null,
    homingNote: HOMING,
    ...over,
  }
}

function makeDrill(over: Partial<FinanceDrill> = {}): FinanceDrill {
  return {
    meta,
    cou: { id: 'a', code: 'a', displayName: 'Practice A', regionCode: 'ra' },
    anthropicCharges: [
      {
        teammateId: 'al',
        label: 'alice',
        chargeUsd: 30,
        lanes: [
          { lane: 'claude', label: 'Claude Code', usd: 25 },
          { lane: 'claude-ai', label: 'Claude Chat', usd: 5 },
        ],
      },
      {
        teammateId: 'bo',
        label: 'bob',
        chargeUsd: 20,
        lanes: [{ lane: 'claude', label: 'Claude Code', usd: 20 }],
      },
    ],
    anthropicChargeableUsd: 50,
    copilot: {
      mode: 'chargeback',
      pending: false,
      pooledLines: [{ orgId: 'o1', label: 'Octo Org', licenseUsd: 200, overageUsd: 100, netUsd: 300, unsettled: false }],
      poolUtilisation: null,
      chargeableUsd: 300,
      licenseNetUsd: 200,
      overageNetUsd: 100,
      unsettled: false,
    },
    chargeableUsd: 350,
    projectOverlay: [
      { key: 'p1', label: 'Project X', usd: 30, sharePct: 0.6, spendClass: 'indicative' },
      { key: '__untagged', label: 'Untagged', usd: 20, sharePct: 0.4, spendClass: 'indicative' },
    ],
    projectHeadlineUsd: 50,
    overageDrivers: {
      overageNetUsd: 100,
      perSeatShareUsd: 100,
      rows: [
        { key: 'al', label: 'alice', usd: 75, sharePct: 0.75, spendClass: 'indicative' },
        { key: 'bo', label: 'bob', usd: 25, sharePct: 0.25, spendClass: 'indicative' },
      ],
    },
    homingNote: HOMING,
    ...over,
  }
}

const baseProps = {
  month: '2026-05',
  floor: '2026-01',
  ceiling: '2026-06',
  exportParams: { scope: 'finance', report: 'ledger', month: '2026-05' },
  exportFilename: 'tokenscope-finance-ledger-2026-05.csv',
  drillPending: false,
}

const indexSeen = (w: ReturnType<typeof mount>) => ({
  skeleton: w.find('[data-testid="report-skeleton"]').exists(),
  error: w.find('[data-testid="fetch-error-banner"]').exists(),
  empty: w.find('[data-testid="report-empty"]').exists(),
  data: w.find('[data-testid="finance-index-data"]').exists(),
})

describe('ScopeFinanceView — the index four exclusive states', () => {
  it('SKELETON while pending with no data', () => {
    const w = mount(ScopeFinanceView, { props: { ...baseProps, report: null, drill: null, isDrill: false, pending: true } })
    expect(indexSeen(w)).toEqual({ skeleton: true, error: false, empty: false, data: false })
  })

  it('ERROR when the index fetch failed', () => {
    const w = mount(ScopeFinanceView, { props: { ...baseProps, report: null, drill: null, isDrill: false, pending: false, error: new Error('boom') } })
    const s = indexSeen(w)
    expect(s.error).toBe(true)
    expect([s.skeleton, s.empty, s.data]).toEqual([false, false, false])
  })

  it('EMPTY when the month has no finance data at all', () => {
    const empty = makeReport({
      cous: [],
      billCheck: { chargebackUsd: 0, billUsd: 0, deltaUsd: 0, matched: true, unsettled: false, copilotChargebackUsd: 0, providers: [] },
      exemptGap: { indicativeUsageUsd: 0, chargebackUsd: 0, gapUsd: 0, copilotChargebackUsd: 0 },
    })
    const w = mount(ScopeFinanceView, { props: { ...baseProps, report: empty, drill: null, isDrill: false, pending: false } })
    expect(indexSeen(w)).toEqual({ skeleton: false, error: false, empty: true, data: false })
  })

  it('the "next update is late" line: on the empty state and above the pack when late, absent otherwise (#671)', async () => {
    const lateMeta = {
      ...meta,
      usageFreshness: { countedThrough: '2026-06-15T01:45:00.000Z', now: '2026-06-15T02:40:00.000Z', late: true },
    }
    const empty = makeReport({
      meta: lateMeta,
      cous: [],
      billCheck: { chargebackUsd: 0, billUsd: 0, deltaUsd: 0, matched: true, unsettled: false, copilotChargebackUsd: 0, providers: [] },
      exemptGap: { indicativeUsageUsd: 0, chargebackUsd: 0, gapUsd: 0, copilotChargebackUsd: 0 },
    })
    const we = mount(ScopeFinanceView, { props: { ...baseProps, report: empty, drill: null, isDrill: false, pending: false } })
    await nextTick()
    expect(indexSeen(we).empty).toBe(true)
    expect(we.get('[data-testid="usage-late-line"]').text()).toContain('The next update is late.')

    const wd = mount(ScopeFinanceView, {
      props: { ...baseProps, report: makeReport({ meta: lateMeta }), drill: null, isDrill: false, pending: false },
    })
    await nextTick()
    const data = wd.get('[data-testid="finance-index-data"]')
    expect(data.element.firstElementChild?.getAttribute('data-testid')).toBe('usage-late-line')

    const fresh = { ...lateMeta, usageFreshness: { ...lateMeta.usageFreshness, late: false } }
    const wf = mount(ScopeFinanceView, {
      props: { ...baseProps, report: makeReport({ meta: fresh }), drill: null, isDrill: false, pending: false },
    })
    await nextTick()
    expect(wf.find('[data-testid="usage-late-line"]').exists()).toBe(false)
  })

  it('DATA renders the Σ=bill row, exempt-gap card, per-CoU table + homing disclosure + export', () => {
    const w = mount(ScopeFinanceView, { props: { ...baseProps, report: makeReport(), drill: null, isDrill: false, pending: false } })
    expect(indexSeen(w)).toEqual({ skeleton: false, error: false, empty: false, data: true })
    expect(w.find('[data-testid="finance-bill-check"]').exists()).toBe(true)
    expect(w.find('[data-testid="finance-exempt-gap"]').exists()).toBe(true)
    expect(w.find('[data-testid="finance-cou-table"]').exists()).toBe(true)
    expect(w.find('[data-testid="finance-cou-row-a"]').exists()).toBe(true)
    expect(w.find('[data-testid="finance-homing"]').text().toLowerCase()).toContain('current org structure')
    expect(w.find('[data-testid="export-csv-button"]').exists()).toBe(true)
  })

  it('hides the (month-grained) ledger export in a multi-month range, showing a note instead', () => {
    const w = mount(ScopeFinanceView, {
      props: { ...baseProps, report: makeReport(), drill: null, isDrill: false, pending: false, ledgerMonthOnly: true },
    })
    expect(w.find('[data-testid="export-csv-button"]').exists()).toBe(false)
    expect(w.find('[data-testid="finance-ledger-month-only"]').text().toLowerCase()).toContain('month-grained')
  })
})

describe('ScopeFinanceView — the Σ=bill check row states', () => {
  it('a MATCHED month renders GREEN "reconciles to bill" with the amounts', () => {
    const w = mount(ScopeFinanceView, { props: { ...baseProps, report: makeReport(), drill: null, isDrill: false, pending: false } })
    const check = w.find('[data-testid="finance-bill-check"]')
    expect(check.attributes('data-matched')).toBe('true')
    expect(w.find('[data-testid="finance-bill-check-matched"]').exists()).toBe(true)
    expect(w.find('[data-testid="finance-bill-check-unsettled"]').exists()).toBe(false)
    expect(check.text()).toContain('$360')
  })

  it('an UNSETTLED month renders RED "unsettled" with the amounts (never a silent pass)', () => {
    const report = makeReport({
      billCheck: {
        chargebackUsd: 50, billUsd: 50, deltaUsd: 0, matched: false, unsettled: true, copilotChargebackUsd: 50,
        providers: [{ provider: 'github', billUsd: 50, unsettled: true }],
      },
    })
    const w = mount(ScopeFinanceView, { props: { ...baseProps, report, drill: null, isDrill: false, pending: false } })
    const check = w.find('[data-testid="finance-bill-check"]')
    expect(check.attributes('data-matched')).toBe('false')
    const chip = w.find('[data-testid="finance-bill-check-unsettled"]')
    expect(chip.exists()).toBe(true)
    expect(chip.text()).toContain('unsettled')
    expect(check.text()).toContain('$50')
  })
})

describe('ScopeFinanceView — the Copilot chargeback chip (index)', () => {
  it('shows the "pending" chip in pool-utilisation mode', () => {
    const report = makeReport({
      copilot: { mode: 'pool-utilisation', pending: true },
      cous: [{ couId: 'a', code: 'a', displayName: 'Practice A', regionCode: 'ra', anthropicUsd: 50, copilotUsd: 300, copilotPending: true, chargeableUsd: 50 }],
    })
    const w = mount(ScopeFinanceView, { props: { ...baseProps, report, drill: null, isDrill: false, pending: false } })
    expect(w.find('[data-testid="finance-copilot-pending-chip"]').exists()).toBe(true)
    expect(w.find('[data-testid="finance-copilot-chargeback-chip"]').exists()).toBe(false)
    expect(w.find('[data-testid="finance-cou-row-a"]').text().toLowerCase()).toContain('pending')
  })

  it('shows the "included" chip once chargeback mode is validated', () => {
    const w = mount(ScopeFinanceView, { props: { ...baseProps, report: makeReport(), drill: null, isDrill: false, pending: false } })
    expect(w.find('[data-testid="finance-copilot-pending-chip"]').exists()).toBe(false)
    expect(w.find('[data-testid="finance-copilot-chargeback-chip"]').exists()).toBe(true)
  })
})

const drillSeen = (w: ReturnType<typeof mount>) => ({
  skeleton: w.find('[data-testid="report-skeleton"]').exists(),
  error: w.find('[data-testid="fetch-error-banner"]').exists(),
  empty: w.find('[data-testid="report-empty"]').exists(),
  data: w.find('[data-testid="finance-drill-data"]').exists(),
})

describe('ScopeFinanceView — the drill four exclusive states', () => {
  it('SKELETON while the drill is pending with no drill data', () => {
    const w = mount(ScopeFinanceView, { props: { ...baseProps, report: makeReport(), drill: null, isDrill: true, pending: false, drillPending: true } })
    expect(drillSeen(w)).toEqual({ skeleton: true, error: false, empty: false, data: false })
  })

  it('ERROR when the drill fetch failed (e.g. a 404)', () => {
    const w = mount(ScopeFinanceView, { props: { ...baseProps, report: makeReport(), drill: null, isDrill: true, pending: false, drillError: new Error('404') } })
    expect(drillSeen(w).error).toBe(true)
  })

  it('DATA renders the Anthropic charges, Copilot pooled lines, project overlay, Overage Drivers', () => {
    const w = mount(ScopeFinanceView, { props: { ...baseProps, report: makeReport(), drill: makeDrill(), isDrill: true, pending: false } })
    expect(drillSeen(w)).toEqual({ skeleton: false, error: false, empty: false, data: true })
    expect(w.find('[data-testid="finance-anthropic-charges"]').exists()).toBe(true)
    expect(w.find('[data-testid="finance-copilot-pooled-lines"]').exists()).toBe(true)
    expect(w.find('[data-testid="finance-copilot-pool-card"]').exists()).toBe(false)
    expect(w.find('[data-testid="finance-project-overlay"]').exists()).toBe(true)
    expect(w.find('[data-testid="finance-overage-drivers"]').exists()).toBe(true)
  })

  it('pool-utilisation mode renders the pool card, NOT the pooled lines, and hides Overage Drivers', () => {
    const drill = makeDrill({
      copilot: { mode: 'pool-utilisation', pending: true, pooledLines: null, poolUtilisation: { usageGrossUsd: 500, poolUsd: 400, utilisation: 1.25 }, chargeableUsd: null, licenseNetUsd: 200, overageNetUsd: 100, unsettled: false },
      chargeableUsd: 50,
      overageDrivers: null,
    })
    const w = mount(ScopeFinanceView, { props: { ...baseProps, report: makeReport(), drill, isDrill: true, pending: false } })
    expect(w.find('[data-testid="finance-copilot-pool-card"]').exists()).toBe(true)
    expect(w.find('[data-testid="finance-copilot-pooled-lines"]').exists()).toBe(false)
    expect(w.find('[data-testid="finance-copilot-pending-note"]').text().toLowerCase()).toContain(
      'held back until validated',
    )
    expect(w.find('[data-testid="finance-overage-drivers"]').exists()).toBe(false)
    expect(w.find('[data-testid="finance-copilot-pending-chip"]').exists()).toBe(true)
  })
})

describe('ScopeFinanceView — the Overage Drivers panel is INFORMATIONAL', () => {
  it('labels the shares informational — not a charge — and reconciles to the paid overage', () => {
    const w = mount(ScopeFinanceView, { props: { ...baseProps, report: makeReport(), drill: makeDrill(), isDrill: true, pending: false } })
    const panel = w.find('[data-testid="finance-overage-drivers"]')
    expect(panel.exists()).toBe(true)
    expect(panel.find('[data-testid="finance-overage-note"]').text().toLowerCase()).toContain('never a charge')
    const sumback = panel.find('[data-testid="drivers-sumback"]')
    expect(sumback.attributes('data-mismatch')).toBe('false')
  })
})

describe('ScopeFinanceView — pool-utilisation reconciling captions (M1)', () => {
  const poolUtilReport = () =>
    makeReport({
      copilot: { mode: 'pool-utilisation', pending: true },
      cous: [{ couId: 'a', code: 'a', displayName: 'Practice A', regionCode: 'ra', anthropicUsd: 60, copilotUsd: 300, copilotPending: true, chargeableUsd: 60 }],
    })

  it('pool-utilisation mode: the Σ=bill row carries the held-back Copilot caption with the exact amount', () => {
    const w = mount(ScopeFinanceView, { props: { ...baseProps, report: poolUtilReport(), drill: null, isDrill: false, pending: false } })
    const cap = w.find('[data-testid="finance-bill-copilot-caption"]')
    expect(cap.exists()).toBe(true)
    expect(cap.text().toLowerCase()).toContain('pending cutover')
    expect(cap.text()).toContain('$300')
  })

  it('pool-utilisation mode: the exempt-gap card carries the same held-back caption', () => {
    const w = mount(ScopeFinanceView, { props: { ...baseProps, report: poolUtilReport(), drill: null, isDrill: false, pending: false } })
    const cap = w.find('[data-testid="finance-exempt-gap-copilot-caption"]')
    expect(cap.exists()).toBe(true)
    expect(cap.text()).toContain('$300')
  })

  it('chargeback mode: NO reconciling captions (the Σ=bill row and the Chargeable column foot)', () => {
    const w = mount(ScopeFinanceView, { props: { ...baseProps, report: makeReport(), drill: null, isDrill: false, pending: false } })
    expect(w.find('[data-testid="finance-bill-copilot-caption"]').exists()).toBe(false)
    expect(w.find('[data-testid="finance-exempt-gap-copilot-caption"]').exists()).toBe(false)
  })
})

describe('ScopeFinanceView — unsettled CoU-month drill (M2)', () => {
  const unsettledDrill = () =>
    makeDrill({
      copilot: {
        mode: 'chargeback',
        pending: false,
        pooledLines: [{ orgId: 'o1', label: 'Octo Org', licenseUsd: 0, overageUsd: 50, netUsd: 50, unsettled: true }],
        poolUtilisation: null,
        chargeableUsd: 50,
        licenseNetUsd: 0,
        overageNetUsd: 50,
        unsettled: true,
      },
      chargeableUsd: 50,
      overageDrivers: null,
    })

  it('renders the amber unsettled chip + Chargeable caveat, NOT the green "included" chip', () => {
    const w = mount(ScopeFinanceView, { props: { ...baseProps, report: makeReport(), drill: unsettledDrill(), isDrill: true, pending: false } })
    expect(w.find('[data-testid="finance-copilot-unsettled-chip"]').exists()).toBe(true)
    expect(w.find('[data-testid="finance-copilot-chargeback-chip"]').exists()).toBe(false)
    const caveat = w.find('[data-testid="finance-drill-chargeable-caveat"]')
    expect(caveat.exists()).toBe(true)
    expect(caveat.text().toLowerCase()).toContain('excludes unread license')
  })

  it('a settled drill still shows the green "included" chip and no caveat', () => {
    const w = mount(ScopeFinanceView, { props: { ...baseProps, report: makeReport(), drill: makeDrill(), isDrill: true, pending: false } })
    expect(w.find('[data-testid="finance-copilot-chargeback-chip"]').exists()).toBe(true)
    expect(w.find('[data-testid="finance-copilot-unsettled-chip"]').exists()).toBe(false)
    expect(w.find('[data-testid="finance-drill-chargeable-caveat"]').exists()).toBe(false)
  })
})

describe('ScopeFinanceView — bill-compare per-lane structure (lane-visuals V3)', () => {
  it('renders the Anthropic surface-lane chips AND the Copilot §B lane chips (zero lanes elided)', () => {
    const w = mount(ScopeFinanceView, { props: { ...baseProps, report: makeReport(), drill: null, isDrill: false, pending: false } })
    const anthropic = w.find('[data-testid="finance-compare-anthropic-lanes"]')
    expect(anthropic.exists()).toBe(true)
    expect(anthropic.text()).toContain('Claude Code')
    expect(anthropic.text()).toContain('Claude Chat')
    const copilot = w.find('[data-testid="finance-compare-copilot-lanes"]')
    expect(copilot.exists()).toBe(true)
    expect(copilot.text()).toContain('Copilot License')
    expect(w.find('[data-testid="finance-compare-lane-copilot-unclassified"]').exists()).toBe(false)
  })

  it('FOLDS the Anthropic group past 5 lanes into ONE "Other surfaces" remainder (r1-F3)', () => {
    const report = makeReport({
      billCheck: {
        ...makeReport().billCheck,
        anthropicLanes: [
          { lane: 'claude', label: 'Claude Code', usd: 30 },
          { lane: 'claude-ai', label: 'Claude Chat', usd: 12 },
          { lane: 'claude-cowork', label: 'Claude Cowork', usd: 8 },
          { lane: 'claude-office', label: 'Claude Office Agents', usd: 5 },
          { lane: 'claude-chrome', label: 'Claude in Chrome', usd: 3 },
          { lane: 'claude-slack', label: 'Claude in Slack', usd: 1.5 },
          { lane: 'claude-other', label: 'Claude (other)', usd: 0.5 },
        ],
      },
    })
    const w = mount(ScopeFinanceView, { props: { ...baseProps, report, drill: null, isDrill: false, pending: false } })
    const anthropic = w.find('[data-testid="finance-compare-anthropic-lanes"]')
    expect(anthropic.findAll('[data-testid^="finance-compare-lane-"]').length).toBe(5)
    const remainder = w.find('[data-testid="finance-compare-lane-other-lanes"]')
    expect(remainder.exists()).toBe(true)
    expect(remainder.text()).toContain('Other surfaces')
    expect(remainder.text()).toContain('$5.00')
    expect(remainder.attributes('title')).toContain('Claude in Chrome')
    expect(remainder.attributes('title')).toContain('Claude in Slack')
    expect(remainder.attributes('title')).toContain('Claude (other)')
    expect(w.find('[data-testid="finance-compare-lane-claude-slack"]').exists()).toBe(false)
  })
})

describe('ScopeFinanceView — drill dominant-lane badge (lane-visuals V3, r1-F7/r2-5)', () => {
  it('each teammate row badges its DOMINANT lane with the share %, not a mini-stack', () => {
    const w = mount(ScopeFinanceView, { props: { ...baseProps, report: makeReport(), drill: makeDrill(), isDrill: true, pending: false } })
    const badges = w.findAll('[data-testid="finance-drill-lane-badge"]')
    expect(badges.length).toBe(2)
    expect(badges[0]!.attributes('data-lane')).toBe('claude')
    expect(badges[0]!.text()).toContain('Claude Code')
    expect(badges[0]!.text()).toContain('83%')
    const others = badges[0]!.find('[data-testid="finance-drill-lane-others"]')
    expect(others.exists()).toBe(true)
    expect(others.text()).toContain('+1 surface')
    expect(others.attributes('title')).toContain('Claude Chat')
    expect(others.attributes('title')).toContain('$5.00')
    expect(badges[1]!.text()).toContain('100%')
    expect(badges[1]!.find('[data-testid="finance-drill-lane-others"]').exists()).toBe(false)
  })

  it('MIXED-sign row (credit lane): the badge SUPPRESSES the share — lane + $ without a % (r3-5)', () => {
    const drill = makeDrill({
      anthropicCharges: [
        {
          teammateId: 'cr',
          label: 'carol',
          chargeUsd: 70,
          lanes: [
            { lane: 'claude', label: 'Claude Code', usd: 100 },
            { lane: 'claude-ai', label: 'Claude Chat', usd: -30 },
          ],
        },
      ],
      anthropicChargeableUsd: 70,
    })
    const w = mount(ScopeFinanceView, { props: { ...baseProps, report: makeReport(), drill, isDrill: true, pending: false } })
    const badge = w.find('[data-testid="finance-drill-lane-badge"]')
    expect(badge.exists()).toBe(true)
    expect(badge.attributes('data-lane')).toBe('claude')
    expect(badge.text()).toContain('Claude Code')
    expect(badge.text()).toContain('$100.00')
    expect(badge.text()).not.toContain('%')
    const others = badge.find('[data-testid="finance-drill-lane-others"]')
    expect(others.exists()).toBe(true)
    expect(others.attributes('title')).toContain('Claude Chat')
  })
})

describe('ScopeFinanceView — the four states are EXHAUSTIVE (never a blank body)', () => {
  it('INDEX: renders the skeleton when there is no report, nothing in flight and no error', () => {
    const w = mount(ScopeFinanceView, {
      props: { ...baseProps, report: null, drill: null, isDrill: false, pending: false },
    })
    expect(indexSeen(w)).toEqual({ skeleton: true, error: false, empty: false, data: false })
    expect(w.find('[data-testid="scope-finance"]').element.children.length).toBeGreaterThan(0)
  })

  it('DRILL: renders the skeleton when there is no drill, nothing in flight and no error', () => {
    const w = mount(ScopeFinanceView, {
      props: { ...baseProps, report: makeReport(), drill: null, isDrill: true, pending: false, drillPending: false },
    })
    expect(drillSeen(w)).toEqual({ skeleton: true, error: false, empty: false, data: false })
    expect(w.find('[data-testid="scope-finance"]').element.children.length).toBeGreaterThan(0)
  })

  it('INDEX: every (report × pending × error) combination renders exactly one state', () => {
    for (const report of [null, makeReport()]) {
      for (const pending of [true, false]) {
        for (const error of [undefined, new Error('boom')]) {
          const w = mount(ScopeFinanceView, {
            props: { ...baseProps, report, drill: null, isDrill: false, pending, error },
          })
          const lit = Object.entries(indexSeen(w)).filter(([, on]) => on).map(([k]) => k)
          expect(lit, `report=${report ? 'set' : 'null'} pending=${pending} error=${Boolean(error)}`).toHaveLength(1)
        }
      }
    }
  })

  it('DRILL: every (drill × drillPending × drillError) combination renders exactly one state', () => {
    for (const drill of [null, makeDrill()]) {
      for (const drillPending of [true, false]) {
        for (const drillError of [undefined, new Error('404')]) {
          const w = mount(ScopeFinanceView, {
            props: { ...baseProps, report: makeReport(), drill, isDrill: true, pending: false, drillPending, drillError },
          })
          const lit = Object.entries(drillSeen(w)).filter(([, on]) => on).map(([k]) => k)
          expect(lit, `drill=${drill ? 'set' : 'null'} pending=${drillPending} error=${Boolean(drillError)}`).toHaveLength(1)
        }
      }
    }
  })
})

describe('FinanceBillCompare — a pending provider is shown, not dropped', () => {
  const pendingOnly = () =>
    makeReport({
      billCheck: {
        chargebackUsd: 0, billUsd: 0, deltaUsd: 0, matched: true, unsettled: false,
        copilotChargebackUsd: 0, copilotLanes: [], anthropicLanes: [], providers: [],
      },
      copilot: { mode: 'pool-utilisation', pending: true, unclassifiedWarning: false },
    })

  it('keeps the band, with the pending provider at $0.00, when Copilot chargeback is held back', () => {
    const w = mount(ScopeFinanceView, {
      props: { ...baseProps, report: pendingOnly(), drill: null, isDrill: false, pending: false },
    })
    const card = w.find('[data-testid="finance-bill-compare"]')
    expect(card.exists()).toBe(true)
    const row = w.find('[data-testid="finance-compare-row"][data-provider="copilot"]')
    expect(row.exists()).toBe(true)
    expect(row.text()).toContain('pending cutover')
  })

  it('makes NO reconciliation claim on a row with no money on either bar', () => {
    const w = mount(ScopeFinanceView, {
      props: { ...baseProps, report: pendingOnly(), drill: null, isDrill: false, pending: false },
    })
    const row = w.find('[data-testid="finance-compare-row"][data-provider="copilot"]')
    expect(row.text()).not.toContain('matched')
  })
})

describe('ScopeFinanceView: the printed scope names the filtered region (#583)', () => {
  async function printedScope(report: FinanceReport) {
    let holder: Ref<ReportPrintFacts | null> | null = null
    const Page = defineComponent({
      setup() {
        holder = providePrintFacts()
        return () => h(ScopeFinanceView, { ...baseProps, report, drill: null, isDrill: false, pending: false })
      },
    })
    mount(Page)
    await nextTick()
    return holder!.value?.scope
  }

  it('whole company, a named region, and a region the server could not name', async () => {
    expect(await printedScope(makeReport())).toBe('Finance, all Business Units')
    expect(await printedScope(makeReport({ region: '9a1e0000-0000-4000-8000-000000000001', regionName: 'APAC' }))).toBe(
      'Finance, Business Units in APAC (the bill check is whole-company)',
    )
    expect(await printedScope(makeReport({ region: '9a1e0000-0000-4000-8000-000000000001', regionName: null }))).toBe(
      'Finance, Business Units in the selected region (the bill check is whole-company)',
    )
  })
})

describe('ScopeFinanceView — the Anthropic charges are a paged list', () => {
  const paged = (total: number, restUsd: number | null, nextCursor: string | null) =>
    makeDrill({
      anthropicChargeableUsd: 50 + (restUsd ?? 0),
      anthropicPeople: { total, totalUsd: 50 + (restUsd ?? 0), matched: total, restUsd, nextCursor },
    })
  const mountDrill = (drill: FinanceDrill) =>
    mount(ScopeFinanceView, { props: { ...baseProps, report: makeReport(), drill, isDrill: true, pending: false } })

  it('two of 40 on screen: the count, the more-people row, and the footer is everyone', () => {
    const w = mountDrill(paged(40, 1_200, 'c2'))
    expect(w.find('[data-testid="finance-charges-count"]').text()).toBe('Top 2 of 40 people')
    expect(w.find('[data-testid="finance-charges-more-row"]').text().replace(/\s+/g, ' ')).toContain('38 more people')
    expect(w.find('[data-testid="finance-charges-more-row"]').text()).toContain('$1,200.00')
    expect(w.find('[data-testid="finance-charges-total"]').text()).toBe('$1,250.00')
    expect(w.find('[data-testid="finance-charges-total-label"]').text()).toBe('Total Anthropic chargeable')
    expect(w.find('[data-testid="finance-charges-search"]').exists()).toBe(false)
    expect(w.find('[data-testid="finance-charges-more"]').exists()).toBe(false)
  })

  it('a list that fits on a page has no search, no more row and says "2 people"', () => {
    const w = mountDrill(paged(2, 0, null))
    expect(w.find('[data-testid="finance-charges-count"]').text()).toBe('2 people')
    expect(w.find('[data-testid="finance-charges-search"]').exists()).toBe(false)
    expect(w.find('[data-testid="finance-charges-more-row"]').exists()).toBe(false)
  })
})

describe('ScopeFinanceView — a searched charges table', () => {
  it('says its total is everyone\'s, not the matches\'', () => {
    const drill = makeDrill({
      anthropicChargeableUsd: 1_250,
      anthropicPeople: { total: 40, totalUsd: 1_250, matched: 2, restUsd: null, nextCursor: null },
    })
    const w = mount(ScopeFinanceView, { props: { ...baseProps, report: makeReport(), drill, isDrill: true, pending: false } })
    expect(w.find('[data-testid="finance-charges-more-row"]').exists()).toBe(false)
    expect(w.find('[data-testid="finance-charges-total-label"]').text()).toContain('everyone (not only the matches)')
  })
})

describe('ScopeFinanceView — changed since recorded', () => {
  const props = { ...baseProps, drill: null, isDrill: false, pending: false }

  it('is absent when nothing moved and present when the report carries a change', () => {
    const none = mount(ScopeFinanceView, { props: { ...props, report: makeReport({ changedSinceRecorded: null }) } })
    expect(none.find('[data-testid="finance-changed-since-recorded"]').exists()).toBe(false)

    const moved = mount(ScopeFinanceView, {
      props: {
        ...props,
        report: makeReport({
          changedSinceRecorded: {
            recordedAt: '2026-06-02T01:00:00Z',
            lastLandedAt: null,
            totalDiffUsd: 5,
            units: [{ couId: 'a', code: 'a', displayName: 'Practice A', regionCode: 'ra', thenUsd: 345, nowUsd: 350, diffUsd: 5, lanes: [] }],
          },
        }),
      },
    })
    expect(moved.find('[data-testid="finance-changed-since-recorded"]').exists()).toBe(true)
  })
})
