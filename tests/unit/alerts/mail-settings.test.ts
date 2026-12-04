import { describe, it, expect, afterEach, beforeEach, vi } from 'vitest'
import { resolveMailStatus, mailAvailable, passwordUsableFor, relayKey } from '../../../server/alerts/mail/settings'
import { resignStopLink } from '../../../server/alerts/mail/run'
import { stopToken, stopUrl, stopApiUrl, verifyStopToken } from '../../../server/alerts/mail/stop-link'
import { acsEndpointOrigin } from '../../../shared/alerts/mail-settings'
import { clearPresenceCache } from '../../../server/secrets/vault'

const ME = '9a1e0000-0000-4000-8000-000000000001'
const PW = 'relay-password-1'
const STOP = 's'.repeat(40)
const ROW = {
  route: 'smtp', acs_endpoint: '', smtp_host: 'smtp.example.com', smtp_port: 465, smtp_username: 'acct', from_address: 'a@example.com',
  from_name: 'TS', daily_limit: 7, summary_hour_utc: 6, weekly_day: 2, updated_by: null, updated_by_name: null, updated_at: '2026-11-22T00:00:00Z',
}
const dbWith = (row: unknown) => ({ execute: async () => (row ? [row] : []) }) as never

beforeEach(() => {
  clearPresenceCache()
  process.env.APP_PUBLIC_ORIGIN = 'https://ts.example'
  process.env.NUXT_MAIL_SMTP_PASSWORD = PW
  process.env.NUXT_MAIL_SMTP_HOST = 'smtp.example.com'
  process.env.NUXT_MAIL_SMTP_USERNAME = 'acct'
  process.env.NUXT_MAIL_SMTP_PORT = '465'
  process.env.NUXT_MAIL_STOP_LINK_SECRET = STOP
})
afterEach(() => {
  vi.unstubAllGlobals()
  for (const k of Object.keys(process.env).filter((k) => k.startsWith('NUXT_MAIL_') || k === 'AZURE_KEYVAULT_URL' || k === 'APP_PUBLIC_ORIGIN')) {
    Reflect.deleteProperty(process.env, k)
  }
})

describe('resolveMailStatus', () => {
  it('no row and no deployment route: not configured, and no vault call', async () => {
    expect(await resolveMailStatus(dbWith(null))).toEqual({ status: 'not-configured' })
  })

  it('the saved row is used, with its schedule and daily limit, and the secrets from the vault', async () => {
    const s = await resolveMailStatus(dbWith(ROW))
    expect(s).toMatchObject({
      status: 'configured', dailyLimit: 7, schedule: { summaryHourUtc: 6, weeklyDay: 2 },
      relay: { host: 'smtp.example.com', port: 465, tls: 'implicit' }, stopSecret: STOP,
    })
  })

  it('the row is the whole configuration: a deployment route is ignored once a row says off', async () => {
    process.env.NUXT_MAIL_ROUTE = 'smtp'
    expect(await resolveMailStatus(dbWith({ ...ROW, route: 'off' }))).toEqual({ status: 'not-configured' })
  })

  it('names what is missing by setting name, including secrets', async () => {
    Reflect.deleteProperty(process.env, 'NUXT_MAIL_SMTP_PASSWORD')
    const s = await resolveMailStatus(dbWith({ ...ROW, smtp_host: '', smtp_username: '' }))
    expect(s).toEqual({ status: 'incomplete', route: 'smtp', missing: ['smtpHost', 'smtpUsername', 'password'] })
    expect(JSON.stringify(s)).not.toContain(PW)
  })

  it('with no row it reads the deployment settings', async () => {
    Object.assign(process.env, { NUXT_MAIL_ROUTE: 'smtp', NUXT_MAIL_SMTP_HOST: 'smtp.example.com', NUXT_MAIL_SMTP_USERNAME: 'u', NUXT_MAIL_FROM_ADDRESS: 'a@example.com', NUXT_MAIL_DAILY_LIMIT: '50' })
    expect(await resolveMailStatus(dbWith(null))).toMatchObject({ status: 'configured', dailyLimit: 50 })
  })

  it('an unreachable vault is vault-unreachable, never not configured', async () => {
    process.env.AZURE_KEYVAULT_URL = 'https://kv.example.vault.azure.net/'
    vi.stubGlobal('fetch', async () => { throw new Error('down') })
    vi.doMock('@azure/identity', () => ({ ManagedIdentityCredential: class { async getToken() { return { token: 't' } } } }))
    const s = await resolveMailStatus(dbWith(ROW))
    expect(s.status).toBe('vault-unreachable')
    expect(JSON.stringify(s)).not.toContain(PW)
    expect(await mailAvailable(dbWith(ROW))).toBe(false)
  })

  it('presence mode reports configured without handing out the real secrets', async () => {
    const s = await resolveMailStatus(dbWith(ROW), { values: false })
    expect(s.status).toBe('configured')
    if (s.status === 'configured') expect(s.stopSecret).not.toBe(STOP)
    Reflect.deleteProperty(process.env, 'NUXT_MAIL_STOP_LINK_SECRET')
    expect(await mailAvailable(dbWith(ROW))).toBe(false)
  })
})

describe('stop links are signed again at send time (plan R6)', () => {
  const since = new Date('2026-11-01T00:00:00.123Z')
  const t0 = new Date('2026-11-19T01:00:00Z')
  const queued = stopToken('o'.repeat(40), ME, 'summary', since, t0)
  const row = () => ({
    email: 'x@y.test', subject: 'S', mail: 'summary' as const, stop_what: 'summary', teammate_id: ME,
    summary_since: since.toISOString(), at_once_since: null,
    body_text: `Stop: ${stopUrl('https://ts.example', queued)}`,
    body_html: `<a href="${stopUrl('https://ts.example', queued)}">stop</a>`,
    unsubscribe_url: stopApiUrl('https://ts.example', queued),
  })

  it('replaces the stored token in the address, the text and the html; the new one verifies under the NEW key only', () => {
    const NEW = 'n'.repeat(40)
    const out = resignStopLink(row(), NEW, new Date('2026-11-22T00:00:00Z'))
    for (const field of [out.text, out.html, out.unsubscribeUrl]) expect(field).not.toContain(encodeURIComponent(queued))
    const fresh = new URL(out.unsubscribeUrl).searchParams.get('t')!
    expect(out.text).toContain(encodeURIComponent(fresh))
    expect(out.html).toContain(encodeURIComponent(fresh))
    expect(verifyStopToken(NEW, fresh, new Date('2026-11-22T00:00:00Z'))).toMatchObject({ ok: true, teammateId: ME, what: 'summary' })
    expect(verifyStopToken('o'.repeat(40), fresh, new Date('2026-11-22T00:00:00Z'))).toMatchObject({ ok: false })
    expect(verifyStopToken('o'.repeat(40), queued, t0)).toMatchObject({ ok: true })
  })

  it('an at-once row signs with its own choice and start', () => {
    const r = { ...row(), mail: 'at-once' as const, stop_what: 'over-budget', summary_since: null, at_once_since: { 'over-budget': since.toISOString() } }
    const out = resignStopLink(r, STOP, t0)
    const fresh = new URL(out.unsubscribeUrl).searchParams.get('t')!
    expect(verifyStopToken(STOP, fresh, t0)).toMatchObject({ ok: true, what: 'over-budget', since })
  })

  it('without a known start it keeps the stored links', () => {
    const r = { ...row(), summary_since: null }
    expect(resignStopLink(r, STOP, t0).unsubscribeUrl).toBe(r.unsubscribe_url)
  })
})

describe('the password is bound to its relay', () => {
  const cur = { host: 'Smtp.Example.com', port: 587, user: 'Acct' }
  const tag = relayKey('smtp.example.com', 587, 'Acct')
  it('the binding is a sha256 hex: host lowercased, port, user name case kept', () => {
    expect(tag).toMatch(/^[0-9a-f]{64}$/)
    expect(relayKey('SMTP.example.com ', '587', ' Acct')).toBe(tag)
    expect(relayKey('smtp.example.com', 587, 'acct')).toBe(tag)
    expect(relayKey('smtp.example.com', 587, 'other')).not.toBe(tag)
    expect(relayKey('smtp.example.com', 465, 'Acct')).not.toBe(tag)
    expect(relayKey('smtp.example.com', '', 'Acct')).toBe(tag)
    expect(relayKey('smtp.example.com', 25, 'Acct')).not.toBe(tag)
    expect(relayKey('smtp.example.com', 25, 'Acct')).not.toBe(relayKey('smtp.example.com', 2525, 'Acct'))
  })
  it('a tagged password is usable only for the same host, port and account', () => {
    expect(passwordUsableFor(tag, cur, {})).toBe(true)
    expect(passwordUsableFor(tag, { ...cur, user: 'other' }, {})).toBe(false)
    expect(passwordUsableFor(tag, { ...cur, port: 465 }, {})).toBe(false)
    expect(passwordUsableFor(tag, { ...cur, host: 'evil.example.net' }, {})).toBe(false)
  })
  it('an untagged one only while the relay is the deployment\'s own host, port and user', () => {
    const dep = { NUXT_MAIL_SMTP_HOST: 'smtp.example.com', NUXT_MAIL_SMTP_USERNAME: 'Acct' }
    expect(passwordUsableFor(null, cur, dep)).toBe(true)
    expect(passwordUsableFor(null, { ...cur, port: 465 }, dep)).toBe(false)
    expect(passwordUsableFor(null, cur, { ...dep, NUXT_MAIL_SMTP_HOST: 'other.example.com' })).toBe(false)
    expect(passwordUsableFor(null, cur, {})).toBe(false)
  })
})

describe('the Communication Services endpoint', () => {
  it('accepts only https://<name>.communication.azure.(com|us|cn), no path, port or credentials; drops a trailing slash', () => {
    expect(acsEndpointOrigin('https://ts.communication.azure.com/')).toBe('https://ts.communication.azure.com')
    expect(acsEndpointOrigin('https://ts.communication.azure.us')).toBe('https://ts.communication.azure.us')
    expect(acsEndpointOrigin('https://contoso.unitedstates.communication.azure.com/')).toBe('https://contoso.unitedstates.communication.azure.com')
    for (const bad of ['http://ts.communication.azure.com', 'https://ts.communication.azure.com/x', 'https://ts.communication.azure.com:444', 'https://u:p@ts.communication.azure.com', 'https://evil.net', 'https://ts.communication.azure.com.evil.net', 'https://communication.azure.com', 'nonsense']) {
      expect(acsEndpointOrigin(bad), bad).toBeNull()
    }
  })
})
