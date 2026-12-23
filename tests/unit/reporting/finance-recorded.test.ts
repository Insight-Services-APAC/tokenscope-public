// @vitest-environment node
import { describe, it, expect } from 'vitest'
import { diffRecordedMonth, changedSinceRecordedCsv } from '../../../server/reporting/finance-recorded'
import { couRowsFromCharges, type FinanceCouRow } from '../../../server/reporting/finance'

const A = '9a1e0000-0000-4000-8000-000000000001'
const B = '9a1e0000-0000-4000-8000-000000000002'

const row = (couId: string | null, name: string, lanes: Record<string, number>): FinanceCouRow => {
  const l = Object.entries(lanes).map(([lane, usd]) => ({ lane, label: lane, usd }))
  const total = l.reduce((a, x) => a + x.usd, 0)
  return { couId, code: name.toLowerCase(), displayName: name, regionCode: 'ra', anthropicUsd: total, copilotUsd: 0, copilotPending: false, chargeableUsd: total, lanes: l } as FinanceCouRow
}

describe('diffRecordedMonth', () => {
  it('returns nothing when nothing moved, whatever the order', () => {
    const then = [row(A, 'A', { claude: 10 }), row(B, 'B', { claude: 5 })]
    const now = [row(B, 'B', { claude: 5 }), row(A, 'A', { claude: 10 })]
    expect(diffRecordedMonth(then, now)).toEqual([])
  })

  it('ignores a shift below half a cent, which no figure finance reads can show', () => {
    expect(diffRecordedMonth([row(A, 'A', { claude: 10 })], [row(A, 'A', { claude: 10.004 })])).toEqual([])
  })

  it('reports a one cent move per unit with the lane that moved', () => {
    const out = diffRecordedMonth(
      [row(A, 'A', { claude: 10, 'claude-ai': 4 }), row(B, 'B', { claude: 5 })],
      [row(A, 'A', { claude: 10.01, 'claude-ai': 4 }), row(B, 'B', { claude: 5 })],
    )
    expect(out).toHaveLength(1)
    expect(out[0]).toMatchObject({ couId: A, thenUsd: 14, nowUsd: 14.01, diffUsd: 0.01 })
    expect(out[0]!.lanes).toEqual([{ lane: 'claude', label: 'claude', thenUsd: 10, nowUsd: 10.01, diffUsd: 0.01 }])
  })

  it('a unit only in the record reads zero now, and a unit only now reads zero then', () => {
    const out = diffRecordedMonth([row(A, 'A', { claude: 10 })], [row(B, 'B', { claude: 3 })])
    expect(out.map((u) => [u.couId, u.thenUsd, u.nowUsd, u.diffUsd]).sort()).toEqual([
      [A, 10, 0, -10],
      [B, 0, 3, 3],
    ])
  })

  it('a lane moving against another lane still shows when the unit total is unchanged', () => {
    const out = diffRecordedMonth([row(A, 'A', { claude: 10, 'claude-ai': 5 })], [row(A, 'A', { claude: 12, 'claude-ai': 3 })])
    expect(out).toHaveLength(1)
    expect(out[0]!.diffUsd).toBe(0)
    expect(out[0]!.lanes.map((l) => l.diffUsd).sort()).toEqual([-2, 2])
  })

  it('orders by the size of the move, then name', () => {
    const out = diffRecordedMonth(
      [row(A, 'A', { claude: 1 }), row(B, 'B', { claude: 1 })],
      [row(A, 'A', { claude: 2 }), row(B, 'B', { claude: 9 })],
    )
    expect(out.map((u) => u.couId)).toEqual([B, A])
  })

  it('an amount that had no price is unknown then, with no difference, and the change is flagged', () => {
    const then = { ...row(A, 'A', {}), chargeableUsd: null, openaiUsd: null, openaiComplete: false }
    const now = { ...row(A, 'A', { openai: 9 }), openaiUsd: 9, openaiComplete: true }
    const out = diffRecordedMonth([then], [now])
    expect(out[0]).toMatchObject({ thenUsd: null, nowUsd: 9, diffUsd: null, chargeIncomplete: true })
    expect(diffRecordedMonth([then], [then])).toEqual([])
    const csv = changedSinceRecordedCsv({ recordedAt: '2026-12-01T00:00:00Z', lastLandedAt: null, units: out, totalDiffUsd: null }, '2026-11')
    expect(csv).toContain('OpenAI gave no price for part of the charge of A')
    expect(csv).toContain('unknown')
  })

  it('treats the unallocated bucket as one unit', () => {
    const out = diffRecordedMonth([row(null, 'Unallocated', { claude: 1 })], [row(null, 'Unallocated', { claude: 4 })])
    expect(out).toHaveLength(1)
    expect(out[0]!.couId).toBeNull()
  })
})

describe('the record and the live read share one aggregation', () => {
  it('rebuilt rows match for the same charges, so an identical month shows no change', () => {
    const charges = [
      { cou_id: A, code: 'a', display_name: 'A', region_code: 'ra', tool: 'claude-code', charge: '12.340000' },
      { cou_id: A, code: 'a', display_name: 'A', region_code: 'ra', tool: 'claude-ai', charge: '1.000000' },
    ]
    expect(diffRecordedMonth(couRowsFromCharges(charges, true), couRowsFromCharges(charges, true))).toEqual([])
  })
})

describe('changedSinceRecordedCsv', () => {
  it('says nothing moved, with the header, when nothing changed', () => {
    const lines = changedSinceRecordedCsv(null, '2026-11').trimEnd().split('\n')
    expect(lines[0]).toContain('month=2026-11')
    expect(lines[0]).toContain('nothing has moved')
    expect(lines).toHaveLength(2)
    expect(lines[1]).toBe('business_unit,region,lane,recorded_usd,now_usd,change_usd')
  })

  it('writes the month, the record time and one line per unit and lane', () => {
    const units = diffRecordedMonth([row(A, 'A, Ltd', { claude: 10 })], [row(A, 'A, Ltd', { claude: 12.5 })])
    const csv = changedSinceRecordedCsv({ recordedAt: '2026-12-02T01:00:00Z', lastLandedAt: null, units, totalDiffUsd: 2.5 }, '2026-11')
    const lines = csv.trimEnd().split('\n')
    expect(lines[0]).toContain('changed since recorded')
    expect(lines[0]).toContain('month=2026-11')
    expect(lines[0]).toContain('recorded_at=2026-12-02T01:00:00Z')
    expect(lines[0]).toContain('latest_data_received_at=n/a')
    expect(lines[1]).toBe('business_unit,region,lane,recorded_usd,now_usd,change_usd')
    expect(lines[2]).toBe('"A, Ltd",ra,chargeable,10.00,12.50,2.50')
    expect(lines[3]).toBe('"A, Ltd",ra,claude,10.00,12.50,2.50')
  })
})
