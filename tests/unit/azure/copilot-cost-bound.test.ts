// @vitest-environment node
import { describe, it, expect } from 'vitest'
import { computeCopilotCost } from '../../../server/workers/azure-monitor-reader'

describe('computeCopilotCost — (B) storability bound', () => {
  it('prices a normal nano_aiu unchanged (regression pin)', () => {
    expect(computeCopilotCost(9_111_525_000)).toBe('0.091115')
  })

  it('rejects an out-of-range nano_aiu that would overflow attribution_record.cost_usd (NUMERIC(14,6))', () => {
    expect(computeCopilotCost(2e19)).toBeNull()
  })

  it('accepts a large-but-legitimate nano_aiu comfortably inside the ceiling (the bound must not clip real heavy usage)', () => {
    expect(computeCopilotCost(5e18)).toBe('50000000.000000')
  })

  it('still returns null for the pre-existing absent/non-finite/non-positive/rounds-to-zero cases (unchanged)', () => {
    expect(computeCopilotCost(undefined)).toBeNull()
    expect(computeCopilotCost(Number.NaN)).toBeNull()
    expect(computeCopilotCost(0)).toBeNull()
    expect(computeCopilotCost(-5)).toBeNull()
    expect(computeCopilotCost(1)).toBeNull()
  })
})
