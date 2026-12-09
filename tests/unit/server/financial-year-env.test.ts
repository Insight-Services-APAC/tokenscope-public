import { describe, it, expect, vi, beforeEach } from 'vitest'
import { installFyStartMonth, resetFyStartLogForTests } from '../../../server/db/financial-year'

describe('installFyStartMonth', () => {
  beforeEach(() => resetFyStartLogForTests())

  it('is January when unset or blank', () => {
    expect(installFyStartMonth({})).toBe(1)
    expect(installFyStartMonth({ NUXT_FY_START_MONTH: '  ' })).toBe(1)
  })

  it('reads a month number from the environment', () => {
    expect(installFyStartMonth({ NUXT_FY_START_MONTH: '7' })).toBe(7)
    expect(installFyStartMonth({ NUXT_FY_START_MONTH: '12' })).toBe(12)
  })

  it('a bad value logs once, names the variable and uses January', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    for (const bad of ['0', '13', 'July', '6.5']) expect(installFyStartMonth({ NUXT_FY_START_MONTH: bad })).toBe(1)
    expect(warn).toHaveBeenCalledTimes(1)
    expect(String(warn.mock.calls[0]![0])).toContain('NUXT_FY_START_MONTH')
    warn.mockRestore()
  })
})
