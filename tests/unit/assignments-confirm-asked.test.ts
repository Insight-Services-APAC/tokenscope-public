import { describe, it, expect } from 'vitest'
import { confirmAsked } from '../../server/assignments/read'

const TODAY = '2026-11-25'

describe('confirmAsked: "It is still right" waits for the confirmation date on the server day', () => {
  it('is not asked before the date', () => {
    expect(confirmAsked({ confirm_due: '2026-11-26', creator_active: true }, TODAY)).toBe(false)
    expect(confirmAsked({ confirm_due: '2027-02-23', creator_active: true }, TODAY)).toBe(false)
  })

  it('is asked on the date and after it', () => {
    expect(confirmAsked({ confirm_due: TODAY, creator_active: true }, TODAY)).toBe(true)
    expect(confirmAsked({ confirm_due: '2026-11-20', creator_active: true }, TODAY)).toBe(true)
  })

  it('is asked at once when the assigner has left, whatever the date', () => {
    expect(confirmAsked({ confirm_due: '2027-02-23', creator_active: false }, TODAY)).toBe(true)
    expect(confirmAsked({ confirm_due: null, creator_active: false }, TODAY)).toBe(true)
  })

  it('is never asked with no date while the assigner is here', () => {
    expect(confirmAsked({ confirm_due: null, creator_active: true }, TODAY)).toBe(false)
  })
})
