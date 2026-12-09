import { describe, it, expect } from 'vitest'
import { buildRecordingChecks, stillSettling, stillSettlingText, unchargedUsd, type RecordingReadinessFacts } from '../../../server/governance/recording-readiness'
import { providerStatesForMonth } from '../../../server/reports/settling'
import { readinessSummary } from '../../../shared/reports/recording-readiness'

const ALL_GOOD: RecordingReadinessFacts = {
  month: '2026-11',
  monthSettled: true,
  settling: [],
  anthropicBillArrived: true,
  copilotConnected: true,
  copilotBillArrived: true,
  unallocatedUsd: 0,
  placementDecisions: 0,
}

const byId = (f: RecordingReadinessFacts) => Object.fromEntries(buildRecordingChecks(f).map((c) => [c.id, c]))

describe('unchargedUsd', () => {
  it('counts unclassified Copilot charges as uncharged, as Finance does', () => {
    expect(unchargedUsd({ anthropicUnallocatedUsd: 1, copilotUnallocatedUsd: 2, copilotUnclassifiedUsd: 4 })).toBe(7)
  })
})

describe('buildRecordingChecks', () => {
  it('passes all five when nothing is outstanding', () => {
    const checks = buildRecordingChecks(ALL_GOOD)
    expect(checks.map((c) => c.id)).toEqual(['days-settled', 'anthropic-bill', 'copilot-bill', 'unmatched-spend', 'placement'])
    expect(checks.every((c) => c.ok)).toBe(true)
    expect(readinessSummary(checks)).toBe('5 of 5 checks pass.')
    expect(checks[0]!.title).toBe('Every day of the month is settled')
  })

  it('days are settled only when Finance shows the month settled, and says until when', () => {
    expect(byId(ALL_GOOD)['days-settled']!.ok).toBe(true)
    const open = byId({ ...ALL_GOOD, monthSettled: false, settling: [{ vendor: 'github', until: '2026-12-08' }] })['days-settled']!
    expect(open.ok).toBe(false)
    expect(open.detail).toBe('Still settling: the GitHub bill until 8 Dec. Recording now writes down a month that is still filling.')
  })

  it('names each source still settling with its date, latest first, in words', () => {
    const two = byId({
      ...ALL_GOOD,
      monthSettled: false,
      settling: [{ vendor: 'anthropic', until: '2026-12-31' }, { vendor: 'usage', until: '2027-01-05' }],
    })['days-settled']!
    expect(two.detail).toBe('Still settling: the usage feeds until 5 Jan, the Anthropic bill until 31 Dec. Recording now writes down a month that is still filling.')
    const none = byId({ ...ALL_GOOD, monthSettled: false, settling: [] })['days-settled']!
    expect(none.detail).toBe('Finance shows this month as still settling. Recording now writes down a month that is still filling.')
  })

  it('names November on 9 December by the settling dates: the usage feeds and the Anthropic bill, not GitHub once 8 December has passed', () => {
    const states = providerStatesForMonth('2026-11', new Date('2026-12-09T00:00:00Z'))
    expect(stillSettlingText(stillSettling(states))).toBe('Still settling: the usage feeds until 5 Jan, the Anthropic bill until 31 Dec.')
    const early = providerStatesForMonth('2026-11', new Date('2026-12-07T12:00:00Z'))
    expect(stillSettling(early).map((s) => s.vendor)).toContain('github')
    expect(stillSettling(providerStatesForMonth('2026-11', new Date('2027-01-06T00:00:00Z')))).toEqual([])
  })

  it('names the Copilot pending consequence when the bill has not landed', () => {
    const c = byId({ ...ALL_GOOD, copilotBillArrived: false })['copilot-bill']!
    expect(c.ok).toBe(false)
    expect(c.title).toBe('No Copilot bill yet')
    expect(c.detail).toBe('Recording now writes Copilot down as pending.')
  })

  it('leaves the Copilot check out when Copilot is not connected', () => {
    const ids = buildRecordingChecks({ ...ALL_GOOD, copilotConnected: false, copilotBillArrived: false }).map((c) => c.id)
    expect(ids).not.toContain('copilot-bill')
  })

  it('states the unmatched amount and links to where it is listed', () => {
    const c = byId({ ...ALL_GOOD, unallocatedUsd: 11.34 })['unmatched-spend']!
    expect(c.ok).toBe(false)
    expect(c.title).toBe('$11.34 is not charged to a Business Unit')
    expect(c.link).toEqual({ href: '/reporting?scope=finance&month=2026-11', text: 'See the unmatched spend' })
  })

  it('ignores sub-cent unmatched amounts', () => {
    expect(byId({ ...ALL_GOOD, unallocatedUsd: 0.001 })['unmatched-spend']!.ok).toBe(true)
  })

  it('counts waiting placement decisions and links to Org setup; omits the check when placement is not set up', () => {
    const c = byId({ ...ALL_GOOD, placementDecisions: 3 })['placement']!
    expect(c.ok).toBe(false)
    expect(c.title).toBe('3 placements are waiting for a decision')
    expect(c.link.href).toBe('/admin/org-setup')
    expect(byId({ ...ALL_GOOD, placementDecisions: 1 })['placement']!.title).toBe('1 placement is waiting for a decision')
    expect(buildRecordingChecks({ ...ALL_GOOD, placementDecisions: null }).map((x) => x.id)).not.toContain('placement')
  })

  it('counts passing checks out of the checks shown', () => {
    const checks = buildRecordingChecks({ ...ALL_GOOD, copilotBillArrived: false, unallocatedUsd: 5, anthropicBillArrived: false })
    expect(readinessSummary(checks)).toBe('2 of 5 checks pass.')
    expect(readinessSummary(buildRecordingChecks({ ...ALL_GOOD, copilotConnected: false }))).toBe('4 of 4 checks pass.')
  })
})
