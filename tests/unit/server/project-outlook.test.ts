import { describe, it, expect } from 'vitest'
import { buildOutlook, projectToolLabel, resolveOutlookFrame, type OutlookReads } from '../../../server/projects/outlook'
import type { BudgetRequestRow } from '../../../shared/schemas/project-budget'

const PROJECT = { id: '9a1e0000-0000-4000-8000-000000000001', code: 'ATLAS', display_name: 'Atlas migration' }

const request = (n: number, amount: string): BudgetRequestRow => ({
  id: `9a1e0000-0000-4000-8000-0000000001${n}0`,
  project_id: PROJECT.id,
  requester_teammate_id: `9a1e0000-0000-4000-8000-0000000002${n}0`,
  requester_display_name: `Person ${n}`,
  requester_email: `p${n}@x.test`,
  amount_usd: amount,
  reason: 'Cutover',
  status: 'pending',
  approved_amount_usd: null,
  decided_by_display_name: null,
  decided_at: null,
  decision_note: null,
  created_at: '2026-08-01T00:00:00Z',
})

function reads(over: Partial<OutlookReads> & { daily?: Record<string, number>; budget?: number; denseFrom?: string } = {}): OutlookReads {
  return {
    daily: new Map(Object.entries(over.daily ?? {})),
    budgetUsd: over.budget ?? 0,
    ...(over.denseFrom ? { denseFrom: over.denseFrom } : {}),
    kinds: over.kinds ?? [],
    tools: over.tools ?? [],
    dollarsIncomplete: over.dollarsIncomplete ?? null,
  }
}

const TIMED = { createdDay: '2026-07-01', endDay: '2026-07-31', firstSpendDay: null, ended: false }

describe('resolveOutlookFrame', () => {
  it('starts at the earlier of the creation day and the first spend day', () => {
    expect(resolveOutlookFrame({ ...TIMED, endDay: '2026-09-30', firstSpendDay: '2026-06-15' }, '2026-07-10').from).toBe('2026-06-15')
    expect(resolveOutlookFrame({ ...TIMED, endDay: '2026-09-30', firstSpendDay: '2026-07-20' }, '2026-07-25').from).toBe('2026-07-01')
  })

  it('lists every month a project with an end date touches, and frames the current month without one', () => {
    expect(resolveOutlookFrame({ ...TIMED, endDay: '2026-09-30' }, '2026-07-10').months).toEqual(['2026-07', '2026-08', '2026-09'])
    expect(resolveOutlookFrame({ ...TIMED, endDay: null }, '2026-08-10')).toMatchObject({ kind: 'month', from: '2026-08-01', to: '2026-08-31', months: ['2026-08'] })
  })

  it('stops at the end date once it has passed', () => {
    expect(resolveOutlookFrame({ ...TIMED, endDay: '2026-07-20', ended: true }, '2026-08-10').through).toBe('2026-07-20')
  })
})

describe('buildOutlook', () => {
  const build = (r: OutlookReads, today: string, pending: BudgetRequestRow[] | null = null, facts = TIMED) =>
    buildOutlook({
      project: PROJECT,
      facts,
      frame: resolveOutlookFrame(facts, today),
      today,
      settledThrough: today,
      reads: r,
      pending,
    })

  it('gives no pace and no forecast before one full day has settled', () => {
    const o = build(reads({ daily: { '2026-07-01': 20 }, budget: 1000 }), '2026-07-01')
    expect(o.forecast_end_usd).toBeNull()
    expect(o.chart.forecast).toBeNull()
    expect(o.sentence).toBe('Atlas migration has used 2% of its AI budget with 3% of its time gone.')
  })

  it('says how far over budget the pace ends', () => {
    const o = build(reads({ daily: { '2026-07-01': 100, '2026-07-02': 100 }, budget: 1000 }), '2026-07-03')
    expect(o.forecast_end_usd).toBe('3000.00')
    expect(o.sentence).toContain('At this pace it ends at $3,000, $2,000 over the $1,000 budget.')
  })

  it('prefills the request with the overshoot rounded up to the next 50 and the sentence figures', () => {
    const o = build(reads({ daily: { '2026-07-01': 100, '2026-07-02': 100 }, budget: 1000 }), '2026-07-03')
    expect(o.budget_request_prefill?.amount_usd).toBe('2000')
    expect(o.budget_request_prefill?.reason).toBe('Spent $200 of the $1,000 budget by day 3 of 31. At this pace the project ends at $3,000, $2,000 over.')
    const odd = build(reads({ daily: { '2026-07-01': 100, '2026-07-02': 100 }, budget: 2930 }), '2026-07-03')
    expect(odd.budget_request_prefill?.amount_usd).toBe('100')
    const boundary = build(reads({ daily: { '2026-07-01': 100, '2026-07-02': 100 }, budget: 2950.02 }), '2026-07-03')
    expect(boundary.budget_request_prefill?.amount_usd).toBe('50')
    const shown = build(reads({ daily: { '2026-07-01': 100, '2026-07-02': 100 }, budget: 2950.005 }), '2026-07-03')
    expect(shown.budget_request_prefill?.amount_usd).toBe('50')
  })

  it('offers no prefill without an overshoot, without a forecast, or while the total is incomplete', () => {
    expect(build(reads({ daily: { '2026-07-01': 1, '2026-07-02': 1 }, budget: 1000 }), '2026-07-03').budget_request_prefill).toBeNull()
    expect(build(reads({ daily: { '2026-07-01': 20 }, budget: 100 }), '2026-07-01').budget_request_prefill).toBeNull()
    const gap = reads({ daily: { '2026-07-01': 100, '2026-07-02': 100 }, budget: 1000, dollarsIncomplete: 'dollars incomplete: no credit price for 2026-07' })
    expect(build(gap, '2026-07-03').budget_request_prefill).toBeNull()
    expect(build(reads({ daily: { '2026-07-01': 100, '2026-07-02': 100 } }), '2026-07-03').budget_request_prefill).toBeNull()
  })

  it('leaves the request clause out for a manager with none waiting and for a viewer who cannot decide', () => {
    const r = reads({ daily: { '2026-07-01': 10 }, budget: 1000 })
    expect(build(r, '2026-07-03', []).sentence).not.toContain('wait')
    expect(build(r, '2026-07-03', null).sentence).not.toContain('wait')
    expect(build(r, '2026-07-03', null).requests).toBeNull()
  })

  it('counts requests in the sentence and says what approving all leaves, even when still over budget', () => {
    const r = reads({ daily: { '2026-07-01': 900, '2026-07-02': 500 }, budget: 1000 })
    const one = build(r, '2026-07-03', [request(1, '100.00')])
    expect(one.sentence.endsWith('1 request waits for you.')).toBe(true)
    const two = build(r, '2026-07-03', [request(1, '100.00'), request(2, '50.00')])
    expect(two.sentence.endsWith('2 requests wait for you.')).toBe(true)
    expect(two.requests?.leaves_usd).toBe('-250.00')
    expect(two.requests?.leaves_line).toBe('Approving all requests as asked adds $150, and the project is still $250 over budget.')
  })

  it('has no leaves line when there is no budget to add to', () => {
    const o = build(reads({ daily: { '2026-07-01': 10 } }), '2026-07-03', [request(1, '100.00')])
    expect(o.requests?.leaves_usd).toBeNull()
    expect(o.requests?.leaves_line).toBeNull()
  })

  it('marks today as partial, keeps it out of the pace, and reads the last 14 settled days', () => {
    const daily: Record<string, number> = {}
    for (let d = 1; d <= 20; d++) daily[`2026-07-${String(d).padStart(2, '0')}`] = d <= 6 ? 1000 : 10
    daily['2026-07-21'] = 5000
    const o = build(reads({ daily, budget: 100000 }), '2026-07-21')
    expect(o.chart.actual.at(-1)).toMatchObject({ x: 21, partial: true })
    expect(o.chart.actual.at(-2)?.partial).toBe(false)
    expect(Number(o.forecast_end_usd)).toBeCloseTo(6000 + 140 + 5000 + 100, 2)
  })

  it('keeps spend with no kind of work as its own row and never drops a tool', () => {
    const o = build(
      reads({
        kinds: [
          { activity: 'Feature work', costUsd: 10 },
          { activity: null, costUsd: 30 },
        ],
        tools: [
          { tool: 'claude-code', basis: 'own-tag', costUsd: 5 },
          { tool: 'claude-code', basis: 'assigned', costUsd: 5 },
          { tool: 'm365-copilot', basis: 'assigned', costUsd: 30 },
        ],
      }),
      '2026-07-03',
    )
    expect(o.by_kind.map((k) => [k.label, k.cost_usd])).toEqual([
      ['Kind of work not given', '30.00'],
      ['Feature work', '10.00'],
    ])
    expect(o.by_tool.map((t) => [t.label, t.total_usd])).toEqual([
      ['Microsoft 365 Copilot', '30.00'],
      ['Claude Code', '10.00'],
    ])
    expect(o.by_tool[1]!.bases.map((b) => b.basis)).toEqual(['tagged', 'assignment'])
  })

  it('counts a budget that spans several months once and keeps only month ends before the dense window', () => {
    const facts = { ...TIMED, createdDay: '2025-01-01', endDay: '2026-12-31' }
    const o = build(reads({ daily: { '2025-01-01': 100, '2026-08-02': 50 }, budget: 1000, denseFrom: '2026-08-01' }), '2026-08-20', null, facts)
    expect(o.budget_usd).toBe('1000.00')
    expect(o.chart.actual.length).toBeLessThan(80)
    expect(o.chart.actual.some((p) => p.x === 31 && p.usd === 100)).toBe(true)
    expect(o.chart.actual.at(-1)).toMatchObject({ usd: 150, partial: true })
  })

  it('writes the month frame in the sentence and the table in weeks', () => {
    const facts = { ...TIMED, endDay: null }
    const o = build(reads({ daily: { '2026-08-02': 100 }, budget: 1000 }), '2026-08-20', null, facts)
    expect(o.sentence.startsWith("Atlas migration has used 10% of this month's AI budget with 65% of the month gone.")).toBe(true)
    expect(o.chart.table.map((r) => r.label)).toEqual(['Aug 7, 2026', 'Aug 14, 2026', 'Aug 20, 2026'])
  })
})

describe('projectToolLabel', () => {
  it('names the Microsoft lane as Microsoft 365 Copilot and GitHub tools as GitHub Copilot', () => {
    expect(projectToolLabel('m365-copilot')).toBe('Microsoft 365 Copilot')
    expect(projectToolLabel('copilot-cli')).toBe('GitHub Copilot')
    expect(projectToolLabel('claude-code')).toBe('Claude Code')
  })
})

describe('buildOutlook: the last day with spend inside the frame', () => {
  const facts = { createdDay: '2026-06-22', endDay: '2026-08-01', firstSpendDay: null, ended: true }
  const build = (r: OutlookReads) =>
    buildOutlook({ project: PROJECT, facts, frame: resolveOutlookFrame(facts, '2026-12-03'), today: '2026-12-03', settledThrough: '2026-12-02', reads: r, pending: null })

  it('is the last day people or agents spent on, so the month view can open on it', () => {
    expect(build(reads({ daily: { '2026-06-25': 4, '2026-07-28': 2 } })).frame.last_spend_day).toBe('2026-07-28')
  })

  it('is null when nothing was spent', () => {
    expect(build(reads()).frame.last_spend_day).toBeNull()
  })
})
