import { describe, it, expect } from 'vitest'
import { priceFor, type M365Price } from '../../../server/m365/prices'
import { companyChargeback } from '../../../server/m365/company'
import { isIdle } from '../../../server/m365/seats'
import { seatActivity } from '../../../server/workers/m365-seats-read'
import { permissionRequestText, signInTenantId } from '../../../server/m365/tenant'
import { M365BackfillBody, M365ConnectBody, M365PriceBody } from '../../../shared/schemas/m365'

const price = (p: Partial<M365Price> & Pick<M365Price, 'kind' | 'effectiveMonth' | 'usdPerUnit'>): M365Price => ({
  id: crypto.randomUUID(),
  fundingClass: null,
  setAt: '2026-11-01T00:00:00Z',
  setBy: null,
  ...p,
})

describe('priceFor', () => {
  const prices = [
    price({ kind: 'credit', effectiveMonth: '2026-09', usdPerUnit: 0.01 }),
    price({ kind: 'credit', effectiveMonth: '2026-11', usdPerUnit: 0.012 }),
    price({ kind: 'credit', effectiveMonth: '2026-10', fundingClass: 'overage', usdPerUnit: 0.02 }),
    price({ kind: 'seat', effectiveMonth: '2026-10', usdPerUnit: 30 }),
  ]
  it('takes the newest month on or before the month asked', () => {
    expect(priceFor(prices, 'credit', '2026-10')?.usdPerUnit).toBe(0.01)
    expect(priceFor(prices, 'credit', '2026-12')?.usdPerUnit).toBe(0.012)
  })
  it('changes nothing before its start month', () => {
    expect(priceFor(prices, 'credit', '2026-08')).toBeNull()
    expect(priceFor(prices, 'seat', '2026-09')).toBeNull()
  })
  it("uses a class's own price first, else the plain price", () => {
    expect(priceFor(prices, 'credit', '2026-11', 'overage')?.usdPerUnit).toBe(0.02)
    expect(priceFor(prices, 'credit', '2026-11', 'prepaid')?.usdPerUnit).toBe(0.012)
    expect(priceFor(prices, 'credit', '2026-09', 'overage')?.usdPerUnit).toBe(0.01)
  })
})

describe('companyChargeback', () => {
  const funding = [
    { fundingClass: 'prepaid', credits: 1000, charged: true },
    { fundingClass: 'overage', credits: 200, charged: true },
    { fundingClass: 'nonBillable', credits: 50, charged: false },
  ]
  it('charges prepaid and overage at their prices and never the other classes', () => {
    const prices = [price({ kind: 'credit', effectiveMonth: '2026-11', usdPerUnit: 0.01 }), price({ kind: 'credit', effectiveMonth: '2026-11', fundingClass: 'overage', usdPerUnit: 0.02, setAt: '2026-11-05T00:00:00Z' })]
    const r = companyChargeback(funding, prices, '2026-11')
    expect(r.credits).toBe(1200)
    expect(r.usd).toBeCloseTo(1000 * 0.01 + 200 * 0.02)
    expect(r.incomplete).toEqual([])
    expect(r.repricedOn).toBe('2026-11-05T00:00:00Z')
  })
  it('shows no dollars, and says why, with no price', () => {
    const r = companyChargeback(funding, [], '2026-11')
    expect(r).toMatchObject({ credits: 1200, usd: null, incomplete: ['no credit price for the month'] })
  })
  it('shows no dollars when one charged class has no price (never a partial total)', () => {
    const r = companyChargeback(funding, [price({ kind: 'credit', effectiveMonth: '2026-11', fundingClass: 'prepaid', usdPerUnit: 0.01 })], '2026-11')
    expect(r.usd).toBeNull()
  })
  it('says the funding report has not come yet rather than showing zero', () => {
    expect(companyChargeback([], [price({ kind: 'credit', effectiveMonth: '2026-11', usdPerUnit: 0.01 })], '2026-11')).toMatchObject({ usd: null, incomplete: ['no funding report for the month yet'] })
  })
})

describe('isIdle (28 days to the report refresh date)', () => {
  it('is idle with no use at all', () => expect(isIdle(null, '2026-11-17')).toBe(true))
  it('is active on the first day of the window and idle the day before', () => {
    expect(isIdle('2026-10-21', '2026-11-17')).toBe(false)
    expect(isIdle('2026-10-20', '2026-11-17')).toBe(true)
  })
  it('measures from the refresh date, not today', () => expect(isIdle('2026-11-17', '2026-11-17')).toBe(false))
})

describe('tenant helpers', () => {
  it('reads the sign-in tenant from the token address, lower-cased', () => {
    expect(signInTenantId({ NUXT_OIDC_PROVIDERS_ENTRA_TOKEN_URL: 'https://login.microsoftonline.com/9A1E0000-0000-4000-8000-000000000001/oauth2/v2.0/token' })).toBe('9a1e0000-0000-4000-8000-000000000001')
  })
  it('has no sign-in tenant for a stand-in address', () => {
    expect(signInTenantId({ NUXT_OIDC_PROVIDERS_ENTRA_TOKEN_URL: 'http://localhost:8080/token' })).toBeNull()
    expect(signInTenantId({})).toBeNull()
  })
  it('lists each permission once and names the app', () => {
    const t = permissionRequestText('9a1e0000-0000-4000-8000-000000000002')
    expect(t).toContain('client id 9a1e0000-0000-4000-8000-000000000002')
    expect(t.match(/CopilotCostManagement-Reports\.Read\.All/g)).toHaveLength(1)
    expect(t).toContain('Reports.Read.All')
    expect(t).toContain('CopilotCostManagement.Read.All')
    expect(t.split('\n').filter((l) => l.startsWith('  - '))).toHaveLength(7)
    expect(t).toMatch(/^ {2}- GroupMember\.Read\.All: who falls under a limit/m)
  })
})

describe('request bodies', () => {
  it('accepts a tenant id in any case and stores it lower-cased', () => {
    expect(M365ConnectBody.parse({ tenantId: ' 9A1E0000-0000-4000-8000-000000000001 ' }).tenantId).toBe('9a1e0000-0000-4000-8000-000000000001')
    expect(M365ConnectBody.safeParse({ tenantId: 'contoso.onmicrosoft.com' }).success).toBe(false)
  })
  it('refuses a backfill that ends before it starts or names an unreal day', () => {
    expect(M365BackfillBody.safeParse({ from: '2026-11-10', to: '2026-11-01' }).success).toBe(false)
    expect(M365BackfillBody.safeParse({ from: '2026-02-30', to: '2026-03-01' }).success).toBe(false)
  })
  it('refuses a seat price with a funding class and a non-positive price', () => {
    expect(M365PriceBody.safeParse({ kind: 'seat', effectiveMonth: '2026-11', usdPerUnit: 30, fundingClass: 'prepaid' }).success).toBe(false)
    expect(M365PriceBody.safeParse({ kind: 'credit', effectiveMonth: '2026-11', usdPerUnit: 0 }).success).toBe(false)
    expect(M365PriceBody.safeParse({ kind: 'credit', effectiveMonth: '2026-13', usdPerUnit: 0.01 }).success).toBe(false)
  })
})

describe('seatActivity (one usage report row as stored)', () => {
  const base = { reportRefreshDate: '2026-11-17', userPrincipalName: ' Dev.A@X.test ' }
  it('lower-cases the UPN as the roster holds it', () => expect(seatActivity(base).upn).toBe('dev.a@x.test'))
  it('takes the latest use across the apps', () => {
    const a = seatActivity({ ...base, lastActivityDate: '2026-10-01', wordCopilotLastActivityDate: '2026-11-02', copilotChatLastActivityDate: '2026-10-20' })
    expect(a.last).toBe('2026-11-02')
    expect(a.apps).toEqual({ word: '2026-11-02', chat: '2026-10-20' })
  })
  it('has no last use when the report shows none', () => expect(seatActivity({ ...base, lastActivityDate: null }).last).toBeNull())
})
