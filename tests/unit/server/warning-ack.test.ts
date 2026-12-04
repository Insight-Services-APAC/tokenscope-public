// @vitest-environment node
import { describe, it, expect } from 'vitest'
import { requireWarningAck } from '../../../server/utils/warning-ack'

describe('requireWarningAck', () => {
  it('passes when no warning applies, whatever was sent', () => {
    expect(() => requireWarningAck(null, undefined)).not.toThrow()
    expect(() => requireWarningAck(null, 'old warning')).not.toThrow()
  })

  it('passes only when the exact current warning was acknowledged', () => {
    expect(() => requireWarningAck('Check it.', 'Check it.')).not.toThrow()
  })

  it('refuses a missing or stale acknowledgement with 409 and the current warning', () => {
    for (const ack of [undefined, 'Check it?']) {
      expect(() => requireWarningAck('Check it.', ack)).toThrowError(
        expect.objectContaining({ statusCode: 409, data: expect.objectContaining({ warning: 'Check it.' }) }),
      )
    }
  })
})
