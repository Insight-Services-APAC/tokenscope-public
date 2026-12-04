// @vitest-environment node
import { describe, it, expect, vi } from 'vitest'
import {
  LifecycleBody,
  TOPUP_WARN_DEFAULT_USD,
  capsOverPoolWarning,
  graceHoursWarning,
  lifecycleWarnings,
  overrideSentence,
  topupWarning,
  warnDaysWarning,
} from '../../../shared/override-warnings'
import { installTopupWarnUsd, resetTopupWarnLogForTests } from '../../../server/db/topup-warning'

describe('the warnings say what the issue says, and only past their threshold', () => {
  it('caps over the pool', () => {
    expect(capsOverPoolWarning(1600, 1000)).toBe('These caps add up to $1,600, more than the project budget of $1,000, so the budget would be used up before every cap is reached.')
    expect(capsOverPoolWarning(1000, 1000)).toBeNull()
  })

  it('top-up above the threshold, not at it', () => {
    expect(topupWarning(60000, 50000)).toBe('This top-up is $60,000. Check the amount.')
    expect(topupWarning(50000, 50000)).toBeNull()
    expect(topupWarning(600, 500)).toBe('This top-up is $600. Check the amount.')
  })

  it('lifecycle values beyond the old bounds', () => {
    expect(graceHoursWarning(168)).toBeNull()
    expect(graceHoursWarning(720)).toBe('Spend can arrive for 30 days after a project ends.')
    expect(warnDaysWarning(90)).toBeNull()
    expect(warnDaysWarning(120)).toContain('120 days')
    expect(lifecycleWarnings(2, 7)).toBeNull()
  })

  it('no warning copy uses an em dash', () => {
    const all = [capsOverPoolWarning(2, 1), topupWarning(2, 1), graceHoursWarning(9999), warnDaysWarning(9999)].join(' ')
    expect(all).not.toMatch(/[—–]/)
  })

  it('the audit sentence names who, the choice and the warning', () => {
    expect(overrideSentence('Ada', 'a top-up of $60,000', 'This top-up is $60,000. Check the amount.')).toBe(
      'Ada chose a top-up of $60,000 after seeing this warning: "This top-up is $60,000. Check the amount."',
    )
  })
})

describe('lifecycle bounds: longer is a choice, negative and a zero warning are not', () => {
  it('accepts values past the old 168 hours and 90 days', () => {
    expect(LifecycleBody.safeParse({ grace_hours: 720, warn_days: 120 }).success).toBe(true)
  })
  it('refuses negatives, a zero warning, fractions and runaway values', () => {
    expect(LifecycleBody.safeParse({ grace_hours: -1, warn_days: 7 }).success).toBe(false)
    expect(LifecycleBody.safeParse({ grace_hours: 2, warn_days: 0 }).success).toBe(false)
    expect(LifecycleBody.safeParse({ grace_hours: 2.5, warn_days: 7 }).success).toBe(false)
    expect(LifecycleBody.safeParse({ grace_hours: 99_999_999, warn_days: 7 }).success).toBe(false)
  })
  it('zero grace stays allowed', () => {
    expect(LifecycleBody.safeParse({ grace_hours: 0, warn_days: 1 }).success).toBe(true)
  })
})

describe('the install default for the top-up warning', () => {
  it('is 50000 when unset, empty or invalid', () => {
    expect(TOPUP_WARN_DEFAULT_USD).toBe(50000)
    expect(installTopupWarnUsd({})).toBe(50000)
    expect(installTopupWarnUsd({ NUXT_TOPUP_WARN_USD: '' })).toBe(50000)
    expect(installTopupWarnUsd({ NUXT_TOPUP_WARN_USD: 'lots' })).toBe(50000)
    expect(installTopupWarnUsd({ NUXT_TOPUP_WARN_USD: '-5' })).toBe(50000)
    expect(installTopupWarnUsd({ NUXT_TOPUP_WARN_USD: '0.001' })).toBe(50000)
    expect(installTopupWarnUsd({ NUXT_TOPUP_WARN_USD: '99.5' })).toBe(50000)
    expect(installTopupWarnUsd({ NUXT_TOPUP_WARN_USD: '1' })).toBe(1)
    expect(installTopupWarnUsd({ NUXT_TOPUP_WARN_USD: '2000000' })).toBe(50000)
  })
  it('takes a valid installer value', () => {
    expect(installTopupWarnUsd({ NUXT_TOPUP_WARN_USD: '2500' })).toBe(2500)
  })
})

describe('an invalid install value for the top-up warning', () => {
  it('logs one warning naming the variable, once per process, and uses 50000', () => {
    resetTopupWarnLogForTests()
    const spy = vi.spyOn(console, 'warn').mockImplementation(() => {})
    try {
      expect(installTopupWarnUsd({ NUXT_TOPUP_WARN_USD: 'lots' })).toBe(50000)
      expect(installTopupWarnUsd({ NUXT_TOPUP_WARN_USD: '99.5' })).toBe(50000)
      expect(spy).toHaveBeenCalledTimes(1)
      expect(String(spy.mock.calls[0]![0])).toContain('NUXT_TOPUP_WARN_USD')
      resetTopupWarnLogForTests()
      installTopupWarnUsd({})
      installTopupWarnUsd({ NUXT_TOPUP_WARN_USD: '' })
      expect(spy).toHaveBeenCalledTimes(1)
    } finally {
      spy.mockRestore()
    }
  })
})
