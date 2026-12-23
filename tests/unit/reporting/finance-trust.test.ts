import { describe, it, expect } from 'vitest'
import {
  buildFinanceTrust,
  trustDayLabel,
  trustUsd,
  type FinanceTrustExtras,
  type FinanceTrustInput,
} from '../../../server/reporting/finance-trust'
import type { FinanceBillCheck } from '../../../server/reporting/finance'
import type { BilledSettled } from '../../../server/billed/billed-settled'

const ENT = '9a1e0000-0000-4000-8000-0000000000e1'

const settled = (anthropic: string | null, github: string | null): BilledSettled => ({
  anthropic: { settledThrough: anthropic, completeDays: [], settledDays: [] },
  github: { settledThrough: github, completeDays: [], settledDays: [] },
})

const bill = (over: Partial<FinanceBillCheck> = {}): FinanceBillCheck => ({
  chargebackUsd: 1000,
  billUsd: 1000,
  deltaUsd: 0,
  matched: true,
  unsettled: false,
  copilotChargebackUsd: 400,
  copilotLanes: [],
  anthropicLanes: [{ lane: 'claude', label: 'Claude Code', usd: 600 }],
  providers: [
    { provider: 'anthropic', billUsd: 600, unsettled: false },
    { provider: 'github', billUsd: 400, unsettled: false },
  ],
  ...over,
})

const extras = (over: Partial<FinanceTrustExtras> = {}): FinanceTrustExtras => ({
  m365On: false,
  m365Through: null,
  m365ProvisionalDays: 0,
  notIngestedPeople: 0,
  seatReadDay: null,
  licencesRead: false,
  seats: 0,
  seatsNotInTokenScope: 0,
  github: [],
  anthropicUnallocatedUsd: 0,
  copilotUnallocatedUsd: 0,
  copilotUnclassifiedUsd: 0,
  ...over,
})

const input = (over: Partial<FinanceTrustInput> = {}): FinanceTrustInput => ({
  windowLabel: 'November 2026',
  today: '2026-12-02',
  bill: bill(),
  settled: settled('2026-11-30', '2026-11-30'),
  extras: extras(),
  role: 'platform-admin',
  ...over,
})

describe('buildFinanceTrust', () => {
  it('says nothing is missing when every source is explained', () => {
    const t = buildFinanceTrust(input())
    expect(t.explainedPct).toBe(100)
    expect(t.nothingMissing).toBe(true)
    expect(t.headline).toBe('TokenScope explains 100% of what the providers billed in November 2026. Nothing is missing.')
    expect(t.rows.map((r) => r.missing)).toEqual([null, null])
  })

  it('never calls the picture complete while people use Codex and no OpenAI bill is read', () => {
    const t = buildFinanceTrust(input({ openaiUnread: true }))
    expect(t.nothingMissing).toBe(false)
    expect(t.headline).toBe("TokenScope explains 100% of the bills it can read in November 2026. It can't read OpenAI's.")
  })

  it('says a read OpenAI bill is outside the check', () => {
    const t = buildFinanceTrust(input({ bill: bill({ openai: { readUsd: 90, readComplete: true, chargedUsd: 0, chargedComplete: true } }) }))
    expect(t.explainedPct).toBe(100)
    expect(t.headline).toContain("OpenAI's priced usage is not in this check")
    expect(t.nothingMissing).toBe(true)
  })

  it('is not complete when OpenAI was not read on some days', () => {
    const t = buildFinanceTrust(input({ bill: bill({ openai: { readUsd: 90, readComplete: false, chargedUsd: 0, chargedComplete: true, unreadDays: ['2026-11-10', '2026-11-11'] } }) }))
    expect(t.nothingMissing).toBe(false)
    expect(t.headline).toContain('It was not read in full for 2 days.')
  })

  it('never says nothing is missing for a month whose Copilot account detail is past the archive floor', () => {
    const t = buildFinanceTrust(input({ extras: extras({ githubRetired: true }) }))
    expect(t.nothingMissing).toBe(false)
    expect(t.headline).toBe(
      'TokenScope explains 100% of what the providers billed in November 2026. Copilot usage by account for this month is past the archive floor, so accounts with no person cannot be listed.',
    )
  })

  it('names the gap and links admins to the unresolved dialog for Copilot accounts with no person', () => {
    const t = buildFinanceTrust(
      input({
        bill: bill({ copilotChargebackUsd: 300, chargebackUsd: 900, deltaUsd: -100, matched: false }),
        extras: extras({ github: [{ enterpriseId: ENT, accounts: 9, usd: 100 }] }),
      }),
    )
    expect(t.explainedPct).toBe(90)
    expect(t.headline).toBe(
      'TokenScope explains 90% of what the providers billed in November 2026. The gap is GitHub Copilot: $100 not charged to a Business Unit.',
    )
    const gh = t.rows.find((r) => r.source === 'github')!
    expect(gh.missing).toBe(
      '$100 of the bill is not charged to a Business Unit. Separately, $100 of Copilot usage from 9 accounts has no person. This is usage, not part of the bill gap.',
    )
    expect(gh.action).toEqual({ label: 'Match them', href: `/admin/reconciliation?tab=providers&unresolved=${ENT}` })
  })

  it('gives a finance reader the figure without any admin link', () => {
    const t = buildFinanceTrust(
      input({ role: 'developer', extras: extras({ github: [{ enterpriseId: ENT, accounts: 1, usd: 5 }] }) }),
    )
    const gh = t.rows.find((r) => r.source === 'github')!
    expect(gh.action).toBeNull()
    expect(gh.missing).toContain('An admin matches them')
    expect(t.givingBack.systemAccess).toBeNull()
    expect(JSON.stringify(t)).not.toContain('/admin/')
    expect(t.givingBack.adminNote).toBe('An admin can set up the project cost feed under Admin, System access.')
  })

  it('does not count Unallocated or copilot-unclassified charges as explained', () => {
    const t = buildFinanceTrust(
      input({
        bill: bill({ copilotChargebackUsd: 400, anthropicLanes: [{ lane: 'claude', label: 'Claude Code', usd: 600 }] }),
        extras: extras({ anthropicUnallocatedUsd: 60, copilotUnallocatedUsd: 40, copilotUnclassifiedUsd: 100 }),
      }),
    )
    expect(t.explainedPct).toBe(80)
    expect(t.nothingMissing).toBe(false)
    expect(t.rows[0]!.explained).toBe('90%')
    expect(t.rows[0]!.missing).toContain('$60 of the charges have no Business Unit (Unallocated).')
    const gh = t.rows[1]!
    expect(gh.explained).toBe('65%')
    expect(gh.missing).toContain('$140 of the bill is not charged to a Business Unit.')
    expect(gh.missing).toContain('$100 is Copilot spend TokenScope cannot classify: it is counted and never charged.')
    expect(gh.missing).toContain('$40 of the charges have no Business Unit (Unallocated).')
  })

  it('keeps unmatched usage out of the bill gap and out of the percentage', () => {
    const t = buildFinanceTrust(input({ extras: extras({ github: [{ enterpriseId: ENT, accounts: 1, usd: 7 }] }) }))
    expect(t.explainedPct).toBe(100)
    expect(t.nothingMissing).toBe(false)
    expect(t.headline).toContain('Still to fix: GitHub Copilot: $7 of usage not matched to a person.')
    expect(t.headline).not.toContain('The gap is')
  })

  it('never shows 100% while part of the bill is unexplained', () => {
    const t = buildFinanceTrust(
      input({
        bill: bill({
          billUsd: 100_000,
          providers: [{ provider: 'anthropic', billUsd: 100_000, unsettled: false }],
          anthropicLanes: [{ lane: 'claude', label: 'Claude Code', usd: 99_999.5 }],
          copilotChargebackUsd: 0,
        }),
      }),
    )
    expect(t.explainedPct).toBe(99)
    expect(t.rows[0]!.missing).toContain('$0.50 of the bill is not charged to a Business Unit')
    expect(t.headline).toContain('The gap is Claude Code and Anthropic')
  })

  it('hides the Microsoft rows when the preview is off', () => {
    const t = buildFinanceTrust(input({ extras: extras({ m365On: false, notIngestedPeople: 4 }) }))
    expect(t.rows.map((r) => r.source)).toEqual(['anthropic', 'github'])
  })

  it('shows Microsoft credits and seats with the delay note and the not-added people', () => {
    const t = buildFinanceTrust(
      input({
        bill: bill({
          microsoft: {
            countedCredits: 900,
            countedUsd: 90,
            countedIncomplete: null,
            fundingUsd: 100,
            fundingIncomplete: [],
            gapUsd: 10,
            fundingCaughtUp: false,
            chargedUsd: 0,
          },
        }),
        extras: extras({
          m365On: true,
          m365Through: '2026-11-30',
          m365ProvisionalDays: 2,
          notIngestedPeople: 3,
          seatReadDay: '2026-12-02',
          licencesRead: true,
          seats: 1300,
          seatsNotInTokenScope: 0,
        }),
      }),
    )
    const credits = t.rows.find((r) => r.source === 'm365-credits')!
    expect(credits.preview).toBe(true)
    expect(credits.delayNote).toBe("Microsoft's delay")
    expect(credits.explained).toBe('90% of credits, priced by you')
    expect(credits.missing).toBe('$10 of funded credits not counted yet.')
    const seats = t.rows.find((r) => r.source === 'm365-seats')!
    expect(seats.explained).toBe('1,300 seats')
    expect(seats.countedUpTo).toBe('today')
    expect(seats.missing).toBeNull()
    expect(t.explainedPct).toBe(99)
  })

  it('points admins at Diagnostics for people not added yet, and only admins', () => {
    const base = {
      bill: bill({
        microsoft: {
          countedCredits: 1,
          countedUsd: 10,
          countedIncomplete: null,
          fundingUsd: 10,
          fundingIncomplete: [],
          gapUsd: 0,
          fundingCaughtUp: true,
          chargedUsd: 0 as const,
        },
      }),
      extras: extras({ m365On: true, m365Through: '2026-11-30', notIngestedPeople: 1 }),
    }
    const admin = buildFinanceTrust(input(base)).rows.find((r) => r.source === 'm365-credits')!
    expect(admin.missing).toContain('1 person a day not added yet')
    expect(admin.action).toEqual({ label: 'Open Diagnostics', href: '/admin/diagnostics' })
    const finance = buildFinanceTrust(input({ ...base, role: 'developer' })).rows.find((r) => r.source === 'm365-credits')!
    expect(finance.action).toBeNull()
  })

  it('says there is nothing to check when no provider has billed', () => {
    const t = buildFinanceTrust(
      input({ bill: bill({ providers: [], anthropicLanes: [], copilotChargebackUsd: 0, chargebackUsd: 0, billUsd: 0 }) }),
    )
    expect(t.explainedPct).toBeNull()
    expect(t.headline).toBe('The providers have no bill for November 2026 yet, so there is nothing to check.')
  })
})

describe('trust labels', () => {
  it('words a counted-up-to day from the server date', () => {
    expect(trustDayLabel('2026-12-02', '2026-12-02')).toBe('today')
    expect(trustDayLabel('2026-12-01', '2026-12-02')).toBe('yesterday')
    expect(trustDayLabel('2026-11-30', '2026-12-02')).toBe('2 days ago')
    expect(trustDayLabel('2026-10-31', '2026-12-02')).toBe('2026-10-31')
    expect(trustDayLabel(null, '2026-12-02')).toBe('Not counted yet')
  })

  it('formats whole dollars from 100 and cents below', () => {
    expect(trustUsd(2100)).toBe('$2,100')
    expect(trustUsd(4.5)).toBe('$4.50')
  })
})
