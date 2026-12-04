import { describe, it, expect } from 'vitest'
import { attributionGapHref, attributionGapLine } from '../../../server/workers/attribution-gap'

describe('attributionGapHref', () => {
  it('opens Admin, Devices searched for the owner, in the owner\'s region', () => {
    expect(attributionGapHref({ email: 'a+b@x.test', ownerRegionId: '9a1e0000-0000-4000-8000-000000000001' })).toBe(
      '/admin/instances?q=a%2Bb%40x.test&region=9a1e0000-0000-4000-8000-000000000001',
    )
    expect(attributionGapHref({ email: null, ownerRegionId: null })).toBe('/admin/instances')
  })
})

describe('attributionGapLine', () => {
  it('names the owner and the device', () => {
    expect(attributionGapLine({ ownerName: 'Aroha Ngata', email: 'a@x.test', deviceLabel: 'Work laptop' }, 42)).toBe(
      "Aroha Ngata's device Work laptop is sending usage that is not reaching reports (42 days behind)",
    )
  })

  it('falls back to the email, then to "Someone", and says one day in the singular', () => {
    expect(attributionGapLine({ ownerName: ' ', email: 'a@x.test', deviceLabel: 'Claude Code · 1a2b3c4d' }, 1)).toBe(
      "a@x.test's device Claude Code · 1a2b3c4d is sending usage that is not reaching reports (1 day behind)",
    )
    expect(attributionGapLine({ ownerName: null, email: null, deviceLabel: '1a2b3c4d' }, 3)).toMatch(/^Someone's device 1a2b3c4d /)
  })
})
