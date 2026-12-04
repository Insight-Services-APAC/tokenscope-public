// @vitest-environment node
import { describe, it, expect } from 'vitest'
import {
  GOVERNANCE_SETTING_META,
  displayToStored,
  formatGovernanceValue,
  governanceValueProblem,
  percentToRatio,
  ratioToPercent,
  storedToDisplay,
} from '#shared/governance/settings-meta'
import {
  GOVERNANCE_SETTING_BOUNDS,
  GOVERNANCE_SETTING_KEYS,
} from '../../../server/utils/governance-settings'

describe('percent in the page, ratio in the table', () => {
  it('converts both ways without float noise, so the stored value is unchanged', () => {
    for (const ratio of [0.01, 0.05, 0.07, 0.1, 0.2, 0.25, 0.29, 0.3, 0.57, 1, 2.5, 10]) {
      expect(percentToRatio(ratioToPercent(ratio))).toBe(ratio)
    }
    expect(ratioToPercent(0.07)).toBe(7)
    expect(percentToRatio(7)).toBe(0.07)
    expect(percentToRatio(29)).toBe(0.29)
  })

  it('only percent settings convert; hours, dollars and people pass through', () => {
    expect(storedToDisplay('percent', 0.25)).toBe(25)
    expect(displayToStored('percent', 25)).toBe(0.25)
    expect(storedToDisplay('hours', 24)).toBe(24)
    expect(displayToStored('usd', 0.01)).toBe(0.01)
  })

  it('says values in words', () => {
    expect(formatGovernanceValue('percent', 0.25)).toBe('25%')
    expect(formatGovernanceValue('hours', 1)).toBe('1 hour')
    expect(formatGovernanceValue('hours', 24)).toBe('24 hours')
    expect(formatGovernanceValue('people', 20)).toBe('20 people')
    expect(formatGovernanceValue('switch', 1)).toBe('On')
    expect(formatGovernanceValue('switch', 0)).toBe('Off')
  })
})

describe('the page and the API share one set of limits', () => {
  it('every key the API knows has page metadata, and the API bounds are those limits', () => {
    expect([...GOVERNANCE_SETTING_KEYS].sort()).toEqual(Object.keys(GOVERNANCE_SETTING_META).sort())
    for (const key of GOVERNANCE_SETTING_KEYS) {
      expect(GOVERNANCE_SETTING_BOUNDS[key]).toBe(GOVERNANCE_SETTING_META[key])
    }
  })

  it('refuses what the PUT refuses', () => {
    const spike = GOVERNANCE_SETTING_META['velocity.spike_threshold']
    expect(governanceValueProblem(spike, 0)).not.toBeNull()
    expect(governanceValueProblem(spike, 1000)).toBeNull()
    expect(governanceValueProblem(spike, 1001)).not.toBeNull()
    const lag = GOVERNANCE_SETTING_META['reconciliation.lag_buffer_hours']
    expect(governanceValueProblem(lag, 0)).toBeNull()
    expect(governanceValueProblem(lag, 721)).not.toBeNull()
    expect(governanceValueProblem(lag, 1.5)).toBe('Use a whole number.')
    expect(governanceValueProblem(lag, null)).toBe('Enter a number.')
  })
})
