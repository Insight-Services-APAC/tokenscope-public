import { describe, it, expect } from 'vitest'
import { createError } from 'h3'
import { signInRefusalDetail } from '../../../server/auth/sign-in-refusal'

const refusal = (statusCode: number, type: string, detail?: string) =>
  createError({ statusCode, statusMessage: 'Refused', data: { type: `https://tokenscope.example.com/errors/${type}`, status: statusCode, ...(detail ? { detail } : {}) } })

describe('signInRefusalDetail', () => {
  it('passes a directory outage on to the person, so they know to try again', () => {
    const detail = "TokenScope couldn't confirm your account with the directory. Try again in a few minutes."
    expect(signInRefusalDetail(refusal(503, 'directory-unavailable', detail))).toBe(detail)
  })

  it('says to try again even when the outage carries no detail', () => {
    expect(signInRefusalDetail(refusal(503, 'directory-unavailable'))).toMatch(/Try again in a few minutes/)
  })

  it('still passes on the exclusion and collision refusals', () => {
    expect(signInRefusalDetail(refusal(403, 'excluded-identity', 'Not this account.'))).toBe('Not this account.')
    expect(signInRefusalDetail(refusal(409, 'identity-collision', 'Held already.'))).toBe('Held already.')
  })

  it('is null for any other failure, which stays an ordinary failed sign-in', () => {
    expect(signInRefusalDetail(refusal(503, 'something-else', 'x'))).toBeNull()
    expect(signInRefusalDetail(createError({ statusCode: 500, statusMessage: 'boom' }))).toBeNull()
    expect(signInRefusalDetail(new Error('boom'))).toBeNull()
    expect(signInRefusalDetail(null)).toBeNull()
  })
})
