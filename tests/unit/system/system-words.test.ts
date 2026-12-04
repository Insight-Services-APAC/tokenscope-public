import { describe, it, expect } from 'vitest'
import {
  signInWords,
  sessionWords,
  databaseWords,
  featuresWords,
  humaniseKey,
  regionWords,
} from '../../../shared/system/system-words'

const full = { tenantId: 't', clientIdSet: true, signInCredentialSet: true }

describe('signInWords', () => {
  it('a tenant with the client id and secret reads as one Entra tenant and names what was checked', () => {
    const w = signInWords({ ...full, devMode: false })
    expect(w).toEqual({
      ok: true,
      text: 'Microsoft Entra, 1 tenant. The sign-in app has its client id and secret set.',
      nextStep: null,
    })
  })
  it('nothing set says what is true and what to do next, never the old line', () => {
    const w = signInWords({ tenantId: '', clientIdSet: false, signInCredentialSet: false, devMode: false })
    expect(w.ok).toBe(false)
    expect(w.text).toMatch(/^Not set up: /)
    expect(w.nextStep).toMatch(/Ask whoever deploys/)
    expect(w.text).not.toContain('Not set in this deployment')
  })
  it('a tenant alone is not configured sign-in: the missing variables are named, never their values', () => {
    const w = signInWords({ tenantId: 'secret-looking-tenant', clientIdSet: false, signInCredentialSet: false, devMode: false })
    expect(w.ok).toBe(false)
    expect(w.text).toContain('NUXT_OIDC_PROVIDERS_ENTRA_CLIENT_ID')
    expect(w.text).toContain('NUXT_OIDC_PROVIDERS_ENTRA_CLIENT_SECRET')
    expect(w.text).not.toContain('secret-looking-tenant')
  })
})

describe('signInWords, every flag combination', () => {
  const cases: Array<[string, { tenant: boolean; id: boolean; secret: boolean; dev: boolean; override: boolean }, boolean, RegExp]> = [
    ['all set, no dev, no override', { tenant: true, id: true, secret: true, dev: false, override: false }, true, /^Microsoft Entra, 1 tenant\. The sign-in app has its client id and secret set\.$/],
    ['all set, no dev, override', { tenant: true, id: true, secret: true, dev: false, override: true }, true, /secret set\. Admins can also act as a demo persona\.$/],
    ['no secret, no dev', { tenant: true, id: true, secret: false, dev: false, override: false }, false, /^Not fully set up: Microsoft sign-in is missing NUXT_OIDC_PROVIDERS_ENTRA_CLIENT_SECRET$/],
    ['no tenant, id and secret set', { tenant: false, id: true, secret: true, dev: false, override: false }, false, /missing the Entra tenant/],
    ['nothing set, no dev', { tenant: false, id: false, secret: false, dev: false, override: false }, false, /nobody can sign in with a Microsoft account/],
    ['dev with override: the picker is offered', { tenant: true, id: true, secret: true, dev: true, override: true }, false, /^Sign-in is by the development persona picker/],
    ['dev without override: nothing signs in', { tenant: true, id: true, secret: true, dev: true, override: false }, false, /^Nobody can sign in: development sign-in is on, the persona override is off/],
    ['dev without override, nothing set', { tenant: false, id: false, secret: false, dev: true, override: false }, false, /^Nobody can sign in/],
  ]
  it.each(cases)('%s', (_n, c, ok, re) => {
    const w = signInWords({ tenantId: c.tenant ? 't' : '', clientIdSet: c.id, signInCredentialSet: c.secret, devMode: c.dev, personaOverride: c.override })
    expect(w.ok).toBe(ok)
    expect(w.text).toMatch(re)
  })
  it('the persona picker is never offered without the override', () => {
    for (const dev of [true]) {
      expect(signInWords({ ...full, devMode: dev, personaOverride: false }).text).not.toContain('persona picker')
    }
  })
})

describe('sessionWords', () => {
  it('durable and reachable is fine', () => expect(sessionWords({ durable: true, reachable: true }).ok).toBe(true))
  it('in memory warns and names the fix', () => {
    const w = sessionWords({ durable: false, reachable: true })
    expect(w.ok).toBe(false)
    expect(w.text).toContain('Kept in memory only')
    expect(w.text).toContain('Ask the deployer')
  })
  it('durable but unreachable says sign-in will fail', () => {
    expect(sessionWords({ durable: true, reachable: false }).text).toContain('not answering')
  })
  it('never prints a driver name or table name', () => {
    for (const s of [
      { durable: true, reachable: true },
      { durable: false, reachable: true },
      { durable: true, reachable: false },
    ]) {
      expect(sessionWords(s).text).not.toMatch(/pg-kv|kv_store/)
    }
  })
})

describe('databaseWords', () => {
  it('maps each state', () => {
    expect(databaseWords('ok')).toBe('Reachable')
    expect(databaseWords('down')).toBe('Not reachable')
    expect(databaseWords('unknown')).toContain('Unknown')
    expect(databaseWords('…')).toBe('Checking')
  })
})

describe('features', () => {
  it('humanises keys', () => {
    expect(humaniseKey('FEATURE_FOO_BAR')).toBe('feature foo bar')
    expect(humaniseKey('demoMode')).toBe('demo mode')
  })
  it('says none when empty, and lists on and off in words', () => {
    expect(featuresWords({})).toContain('No optional features')
    expect(featuresWords({ demoMode: true, FOO_BAR: false })).toBe('On: demo mode. Off: foo bar.')
  })
})

describe('regionWords', () => {
  it('uses the display name, not the code or id', () => {
    expect(regionWords({ displayName: 'Asia Pacific' })).toBe('Asia Pacific')
    expect(regionWords(null)).toContain('No region')
  })
})
