import { describe, it, expect } from 'vitest'
import { MailSettingsBody } from '../../../shared/alerts/mail-settings'

const BODY = {
  route: 'smtp',
  smtpHost: 'smtp.example.com',
  smtpPort: 465,
  smtpUsername: 'acct',
  acsEndpoint: '',
  fromAddress: 'a@example.com',
  fromName: 'TokenScope',
  dailyLimit: 7,
  summaryHourUtc: 6,
  weeklyDay: 2,
}

describe('MailSettingsBody sender name', () => {
  it('accepts a plain name', () => {
    expect(MailSettingsBody.safeParse(BODY).success).toBe(true)
  })
  it('refuses line breaks and other control characters in the middle', () => {
    for (const name of ['Ops\r\nBcc: x@evil.example', 'Ops\nTeam', 'Ops\u0000Team', 'Ops\u007fTeam', 'Ops\tTeam']) {
      expect(MailSettingsBody.safeParse({ ...BODY, fromName: name }).success).toBe(false)
    }
  })
})
