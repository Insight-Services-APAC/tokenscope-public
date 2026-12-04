// @vitest-environment happy-dom
import { describe, it, expect, vi } from 'vitest'
import { mount } from '@vue/test-utils'
import { ref } from 'vue'
import FinanceChangedSinceRecorded from '../../../app/components/reporting/finance/FinanceChangedSinceRecorded.vue'
import type { FinanceChangedSinceRecorded as Changed } from '../../../app/components/reporting/finance-report-types'

vi.mock('../../../app/composables/useViewerZone', () => ({
  useViewerZone: () => ({ timeZone: ref('UTC'), isLocal: ref(false) }),
}))

const changed: Changed = {
  recordedAt: '2026-12-02T01:30:00Z',
  lastLandedAt: '2026-12-05T08:00:00Z',
  totalDiffUsd: 22.5,
  units: [
    { couId: '9a1e0000-0000-4000-8000-000000000001', code: 'a', displayName: 'Practice A', regionCode: 'ra', thenUsd: 100, nowUsd: 125, diffUsd: 25, lanes: [{ lane: 'claude', label: 'Claude Code', thenUsd: 60, nowUsd: 85, diffUsd: 25 }] },
    { couId: '9a1e0000-0000-4000-8000-000000000002', code: 'b', displayName: 'Practice B', regionCode: 'ra', thenUsd: 10, nowUsd: 7.5, diffUsd: -2.5, lanes: [] },
  ],
}

describe('FinanceChangedSinceRecorded', () => {
  it('shows each moved unit with recorded, now and the signed change', () => {
    const w = mount(FinanceChangedSinceRecorded, { props: { changed } })
    const rows = w.findAll('[data-testid="finance-changed-row"]')
    expect(rows).toHaveLength(2)
    expect(rows[0]!.text()).toContain('Practice A')
    expect(rows[0]!.text()).toContain('$100.00')
    expect(rows[0]!.text()).toContain('$125.00')
    expect(rows[0]!.text()).toContain('+$25.00')
    expect(rows[1]!.text()).toContain('-$2.50')
    expect(w.find('[data-testid="finance-changed-lane"]').text()).toContain('Claude Code +$25.00')
    expect(w.find('[data-testid="finance-changed-total"]').text()).toContain('2 Business Units moved')
    expect(w.find('[data-testid="finance-changed-total"]').text()).toContain('+$22.50')
  })

  it('says when it was recorded and when data last landed', () => {
    const w = mount(FinanceChangedSinceRecorded, { props: { changed } })
    const when = w.find('[data-testid="finance-changed-when"]').text()
    expect(when).toContain('recorded')
    expect(when).toContain('2 Dec 2026')
    expect(when).toContain('5 Dec 2026')
  })

  it('without a received time it names only the record time', () => {
    const w = mount(FinanceChangedSinceRecorded, { props: { changed: { ...changed, lastLandedAt: null } } })
    const when = w.find('[data-testid="finance-changed-when"]').text()
    expect(when).toContain('2 Dec 2026')
    expect(when).not.toContain('landed')
  })
})
