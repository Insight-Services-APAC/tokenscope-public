// @vitest-environment happy-dom
import { describe, it, expect } from 'vitest'
import { mount } from '@vue/test-utils'
import FinanceBillCheck from '../../../app/components/reporting/finance/FinanceBillCheck.vue'
import FinanceBillCompare from '../../../app/components/reporting/finance/FinanceBillCompare.vue'
import FinanceCouTable from '../../../app/components/reporting/finance/FinanceCouTable.vue'
import FinanceExemptGap from '../../../app/components/reporting/finance/FinanceExemptGap.vue'
import FinanceChangedSinceRecorded from '../../../app/components/reporting/finance/FinanceChangedSinceRecorded.vue'
import { dayList, noBillLines } from '../../../app/components/reporting/finance/openai-words'
import type { FinanceBillCheck as Check, FinanceCouRow, FinanceOpenAiBill } from '../../../app/components/reporting/finance-report-types'
import type { FinanceOpenAiPanel, FinanceOpenAiRead } from '../../../shared/reports/finance-openai'

const ANTHROPIC = 14820.4
const COPILOT = 4310
const bill = (over: Partial<FinanceOpenAiBill> = {}): FinanceOpenAiBill => ({
  readUsd: 2940.6, readComplete: true, chargedUsd: 2940.6, chargedComplete: true, ...over,
})
const check = (openai?: FinanceOpenAiBill): Check => ({
  chargebackUsd: ANTHROPIC + COPILOT, billUsd: ANTHROPIC + COPILOT, deltaUsd: 0, matched: true, unsettled: false,
  copilotChargebackUsd: COPILOT, copilotLanes: [], anthropicLanes: [],
  providers: [
    { provider: 'anthropic', billUsd: ANTHROPIC, unsettled: false },
    { provider: 'github', billUsd: COPILOT, unsettled: false },
  ],
  ...(openai ? { openai } : {}),
})
const line = (label: string, usd: number | null, complete = true) => ({ product: label, label, usd, complete })
const panel = (over: Partial<FinanceOpenAiRead> = {}): FinanceOpenAiRead => ({
  state: 'read',
  lines: [line('Codex', 2310.2), line('ChatGPT and Work', 520.4), line('Product not given', 110)],
  unmatched: line('Not matched to a person', 86.4),
  chargedFrom: '2026-10-01', chargedLater: false, provisionalUntil: '2026-11', unknownDays: [],
  chargeableUsd: 22071, chargeableComplete: true, ...over,
})
const checkCard = (openaiBill: FinanceOpenAiBill | undefined, openai: FinanceOpenAiPanel | undefined) =>
  mount(FinanceBillCheck, { props: { check: check(openaiBill), copilotPending: false, openai } })

describe('Finance: the OpenAI line under the bill check', () => {
  it('while charged, names the two providers the check covers and the total with OpenAI', () => {
    const w = checkCard(bill(), panel())
    expect(w.text()).toContain('Anthropic and GitHub Copilot: chargeback = bill')
    expect(w.get('[data-testid="finance-bill-openai"]').text()).toBe(
      'OpenAI: $2,940.60 read, not compared with an invoice.' +
        'Charged from 1 October 2026. Provisional until the end of November. Chargeable with OpenAI: $22,071.00.',
    )
    expect(w.find('[data-testid="finance-bill-check-matched"]').exists()).toBe(true)
  })

  it('while not charged, keeps the title and says nobody is charged', () => {
    const w = checkCard(bill({ chargedUsd: 0 }), panel({ chargedFrom: null, chargeableUsd: 19130.4 }))
    expect(w.text()).toContain('Chargeback total = bill')
    expect(w.get('[data-testid="finance-bill-openai"]').text()).toContain('Not charged to anyone. An Admin can turn charging on.')
    expect(w.text()).not.toContain('Chargeable with OpenAI')
  })

  it('names the days with no cost and says "at least" for the read amount and the total', () => {
    const w = checkCard(
      bill({ readUsd: 2610.3, readComplete: false, chargedUsd: 2610.3, chargedComplete: false }),
      panel({ unknownDays: ['2026-10-12', '2026-10-13', '2026-10-19'], chargeableUsd: 21740.7, chargeableComplete: false }),
    )
    const text = w.get('[data-testid="finance-bill-openai"]').text()
    expect(text).toContain('OpenAI: at least $2,610.30 read')
    expect(text).toContain('Chargeable with OpenAI: at least $21,740.70.')
    expect(text).toContain('OpenAI gave no cost for 3 days (12, 13 and 19 Oct). Those days are unknown, not $0. They are read again until the end of the next month.')
  })

  it('names the days never read, and does not blame a missing price for them', () => {
    const w = checkCard(bill({ readUsd: 4, readComplete: false, chargedUsd: 0, unreadDays: ['2026-10-12', '2026-10-13'] }), panel({ chargedFrom: null }))
    const text = w.get('[data-testid="finance-bill-openai"]').text()
    expect(text).toContain('OpenAI: at least $4.00 read')
    expect(text).toContain("OpenAI's bill was not read in full for 2 days (12 and 13 Oct). What is missing is unknown, not $0.")
    expect(text).not.toContain('gave no price')
  })

  it.each([
    [{ readUsd: 3000, chargedUsd: 1000 }, '$2,000.00 of what was read is not charged.'],
    [{ readUsd: 3000, readComplete: false, chargedUsd: 1000 }, 'Part of what was read is not charged.'],
    [{ readUsd: 3000, chargedUsd: 3000 }, null],
    [{ readUsd: 3000, chargedUsd: 0 }, null],
  ])('read and charged %j says %s', (over, said) => {
    const text = checkCard(bill(over), panel()).get('[data-testid="finance-bill-openai"]').text()
    if (said) expect(text).toContain(said)
    else expect(text).not.toContain('of what was read is not charged')
  })

  it('a bill with no price at all is Unknown, never $0.00', () => {
    const w = checkCard(bill({ readUsd: null, readComplete: false, chargedUsd: null, chargedComplete: false }), panel({ chargeableUsd: 19130.4, chargeableComplete: false }))
    const text = w.get('[data-testid="finance-bill-openai"]').text()
    expect(text).toContain('OpenAI: Unknown. A bill was read, but it has no prices yet.')
    expect(text).not.toContain('$0.00')
  })

  it('with Codex usage and no bill, says so and keeps the estimate out of the total', () => {
    const w = checkCard(undefined, { state: 'no-bill', plan: 'none', codexUsd: 2310, codexUnpriced: false })
    expect(w.get('[data-testid="finance-bill-openai"]').text()).toBe(
      "OpenAI: Unknown. No bill connected.Codex usage is estimated at $2,310.00. It isn't a bill, so it isn't in the total.",
    )
  })

  it('on the credits plan, says credits never become a charge', () => {
    const w = checkCard(undefined, { state: 'no-bill', plan: 'credits', codexUsd: 5, codexUnpriced: false })
    expect(w.text()).toContain('On this plan OpenAI reports credits, not dollars.')
  })

  it('an install without OpenAI has no OpenAI line', () => {
    expect(checkCard(undefined, undefined).find('[data-testid="finance-bill-openai"]').exists()).toBe(false)
  })

  it('lists days across months, and shortens a long list', () => {
    expect(dayList(['2026-10-31', '2026-11-01', '2026-11-02'])).toBe('31 Oct, 1 and 2 Nov')
    expect(dayList(['2026-10-12'])).toBe('12 Oct')
    const month = Array.from({ length: 31 }, (_, i) => `2026-10-${String(i + 1).padStart(2, '0')}`)
    expect(dayList(month)).toMatch(/ and 21 more$/)
  })
})

describe('Finance: bill vs chargeback', () => {
  const compare = (b: FinanceOpenAiBill, p: FinanceOpenAiRead) =>
    mount(FinanceBillCompare, { props: { check: check(b), copilotPending: false, openai: p } })

  it('OpenAI has a chargeback bar, no bill bar, and never says matched', () => {
    const row = compare(bill(), panel()).get('[data-testid="finance-compare-openai"]')
    expect(row.text()).toContain('This is priced usage, not an invoice.')
    expect(row.text()).toContain('Codex $2,310.20 · ChatGPT and Work $520.40 · Product not given $110.00')
    expect(row.text()).toContain('$86.40 of it is not matched to a person')
    expect(row.text().replace('not matched to a person', '')).not.toContain('matched')
    expect(row.text()).not.toMatch(/\bBill\b/)
  })

  it('an unknown charge has no bar', () => {
    const w = compare(bill({ chargedUsd: null, chargedComplete: false }), panel({ lines: [line('Codex', null, false)], unmatched: null }))
    expect(w.find('[data-testid="finance-compare-openai-bar"]').exists()).toBe(false)
    expect(w.get('[data-testid="finance-compare-openai"]').text()).toContain('Unknown')
  })

  it('has no OpenAI row while nothing is charged', () => {
    const w = compare(bill({ chargedUsd: 0 }), panel({ chargedFrom: null }))
    expect(w.find('[data-testid="finance-compare-openai"]').exists()).toBe(false)
  })
})

const unit = (code: string | null, anthropicUsd: number, copilotUsd: number, openaiUsd?: number | null, complete = true): FinanceCouRow => ({
  couId: code, code, displayName: code ?? 'Unallocated', regionCode: code ? 'apac' : null,
  anthropicUsd, copilotUsd, copilotPending: false,
  chargeableUsd: openaiUsd === null && anthropicUsd + copilotUsd === 0 ? null : anthropicUsd + copilotUsd + (openaiUsd ?? 0),
  lanes: [],
  ...(openaiUsd === undefined ? {} : { openaiUsd, openaiComplete: complete }),
})
const ROWS = [
  unit('cloud', 1610.2, 73.6, 412.3), unit('data', 6940, 2100, 1420.5),
  unit('workplace', 3820.2, 1236.4, 610.9), unit('security', 2450, 900, 410.5), unit(null, 0, 0, 86.4),
]
const table = (cous: FinanceCouRow[], over: Record<string, unknown> = {}) =>
  mount(FinanceCouTable, {
    props: { cous, copilotPending: false, canFixHoming: true, ...over },
    global: { stubs: { ChartRankedBar: true, NuxtLink: { template: '<a><slot /></a>' } } },
  })

describe('Finance: the Business Unit table', () => {
  it('has an OpenAI column and totals only while OpenAI is charged', () => {
    const w = table(ROWS)
    expect(w.find('[data-testid="finance-cou-openai-head"]').exists()).toBe(true)
    expect(w.get('[data-testid="finance-cou-total"]').findAll('td').map((c) => c.text())).toEqual(['', '$14,820.40', '$4,310.00', '$2,940.60', '$22,071.00'])
    const without = table([unit('cloud', 1610.2, 73.6)])
    expect(without.find('[data-testid="finance-cou-openai-head"]').exists()).toBe(false)
    expect(without.get('[data-testid="finance-cou-total"]').text()).toContain('$1,683.80')
  })

  it('the "No Business Unit" row says how much OpenAI usage has no person, with both links', () => {
    const w = table(ROWS, { openaiUnmatched: line('Not matched to a person', 86.4) })
    const row = w.get('[data-testid="finance-cou-row-unallocated"]')
    expect(row.text()).toContain('No Business Unit')
    expect(row.text()).toContain('Includes $86.40 of OpenAI usage not matched to a person')
    expect(row.find('[data-testid="unmatched-openai-link"]').exists()).toBe(true)
    expect(row.find('[data-testid="unallocated-remediation-link"]').exists()).toBe(true)
  })

  it('says "at least" for the unit, its Chargeable and both totals', () => {
    const w = table([unit('cloud', 1610.2, 73.6, 300, false), unit('data', 100, 0, 50)])
    const cells = w.get('[data-testid="finance-cou-row-cloud"]').findAll('td').map((c) => c.text())
    expect(cells.slice(-2)).toEqual(['at least $300.00', 'at least $1,983.80'])
    expect(w.get('[data-testid="finance-cou-row-data"]').text()).not.toContain('at least')
    expect(w.get('[data-testid="finance-cou-total"]').findAll('td').slice(-2).map((c) => c.text())).toEqual(['at least $350.00', 'at least $2,133.80'])
  })

  it('an unknown amount is Unknown in the row and left out of the chart, by name', () => {
    const w = table([unit('cloud', 0, 0, null, false), unit('data', 100, 0, 50)])
    expect(w.get('[data-testid="finance-cou-row-cloud"]').findAll('td').slice(-2).map((c) => c.text())).toEqual(['Unknown', 'Unknown'])
    expect(w.get('[data-testid="finance-cou-not-ranked"]').text()).toContain('cloud')
  })

  it('on a phone each unit is a block with the same amounts', () => {
    const block = table(ROWS).get('[data-testid="finance-cou-block-cloud"]')
    expect(block.text()).toContain('$2,096.10')
    expect(block.text()).toContain('OpenAI $412.30')
  })
})

describe('Finance: the other cards with an amount OpenAI gave no price for', () => {
  it('the gap is at most the difference, or Unknown', () => {
    const gap = (over: object) =>
      mount(FinanceExemptGap, { props: { gap: { indicativeUsageUsd: 90, chargebackUsd: 60, gapUsd: 30, copilotChargebackUsd: 0, ...over }, copilotPending: false } }).text()
    expect(gap({ chargeIncomplete: true })).toContain('at least $60.00')
    expect(gap({ chargeIncomplete: true })).toContain('at most $30.00')
    expect(gap({ chargebackUsd: null, gapUsd: null, chargeIncomplete: true })).toContain('Unknown')
    expect(gap({})).toContain('$30.00')
  })

  it('a change with an unknown side is Unknown, never $0.00', () => {
    const w = mount(FinanceChangedSinceRecorded, {
      props: {
        changed: {
          recordedAt: '2026-11-03T00:00:00.000Z', lastLandedAt: null, totalDiffUsd: null,
          units: [{ couId: 'a', code: 'a', displayName: 'Cloud Platforms', regionCode: null, thenUsd: null, nowUsd: 40, diffUsd: null, chargeIncomplete: true, lanes: [] }],
        },
      },
    })
    const row = w.get('[data-testid="finance-changed-row"]').text()
    expect(row).toContain('Unknown')
    expect(row).toContain('OpenAI gave no price for part of this')
    expect(w.text()).not.toContain('$0.00')
  })
})

describe('Finance: no OpenAI cost', () => {
  it('says $0 only when the bill was read and holds nothing', () => {
    const panel = { state: 'no-bill', plan: 'dollars', codexUsd: 3, codexUnpriced: false } as const
    expect(noBillLines(panel)[0]).toBe('OpenAI: Unknown. No bill was read for this period.')
    expect(noBillLines({ ...panel, readEmpty: true })[0]).toBe('OpenAI: $0.00. The bill was read and has no cost for this period.')
  })
})

describe('Finance: a known workspace total split between a person with no price and the remainder', () => {
  const cou = (over: Partial<FinanceCouRow>): FinanceCouRow => ({
    couId: null, code: null, displayName: 'Unallocated', regionCode: null, anthropicUsd: 0, copilotUsd: 0, copilotPending: false, chargeableUsd: 0, lanes: [], ...over,
  })
  const table = (openaiTotalComplete: boolean | null) =>
    mount(FinanceCouTable, {
      props: {
        copilotPending: false, openaiTotalComplete,
        openaiUnmatched: { ...line('Not matched to a person', 6, false), mayFall: true },
        cous: [
          cou({ couId: 'a', code: 'a', displayName: 'Cloud Platforms', chargeableUsd: 4, openaiUsd: 4, openaiComplete: false }),
          cou({ chargeableUsd: 6, openaiUsd: 6, openaiComplete: false, openaiMayFall: true }),
        ],
      },
      global: { stubs: { ClientOnly: { template: '<div><slot /></div>' }, ChartRankedBar: true, NuxtLink: true } },
    })

  it('says at least for the unit, incomplete for the remainder, and a plain total', () => {
    const w = table(true)
    expect(w.get('[data-testid="finance-cou-row-a"]').text()).toContain('at least $4.00')
    const none = w.get('[data-testid="finance-cou-row-unallocated"]').text()
    expect(none).toContain('$6.00 (incomplete)')
    expect(none).not.toContain('at least')
    const total = w.get('[data-testid="finance-cou-total"]').text()
    expect(total).toContain('$10.00')
    expect(total).not.toContain('at least')
    expect(w.get('[data-testid="finance-cou-openai-partial"]').text()).toContain('it can go up or down')
  })

  it.each([false, null])('says at least for a total the server calls not whole, or says nothing about (%s)', (complete) => {
    expect(table(complete).get('[data-testid="finance-cou-total"]').text()).toContain('at least $10.00')
  })

  it('says at least for the total alone when every row has its price and a day was never read', async () => {
    const w = table(false)
    await w.setProps({ openaiUnmatched: null, cous: [cou({ couId: 'a', code: 'a', displayName: 'Cloud Platforms', chargeableUsd: 4, openaiUsd: 4 })] })
    expect(w.get('[data-testid="finance-cou-row-a"]').text()).not.toContain('at least')
    expect(w.get('[data-testid="finance-cou-total"]').text()).toContain('at least $4.00')
  })
})
