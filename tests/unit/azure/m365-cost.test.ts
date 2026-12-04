// @vitest-environment node
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { _resetGraphTokenCache, graphBetaBaseUrl } from '../../../server/azure/directory'
import {
  balance,
  funding,
  groupUserIds,
  policyGroups,
  policyServices,
  sameGraphBase,
  seatReport,
  serviceUsage,
  spendingPolicies,
  userServiceBalances,
  userServices,
  userSessions,
  userUsage,
  userUsageProbe,
} from '../../../server/azure/m365-cost'
import { latestPerPerson } from '../../../server/workers/m365-seats-read'

const TOKEN_URL = 'https://login.example.test/token'
const BETA = 'https://graph.example.test/beta'

type Answer = { status: number; body?: unknown; headers?: Record<string, string> }
let answers: Answer[] = []
let calls: string[] = []

beforeEach(() => {
  process.env.NUXT_GRAPH_DIRECTORY_MODE = 'graph'
  process.env.NUXT_GRAPH_BASE_URL = 'https://graph.example.test/v1.0'
  delete process.env.NUXT_GRAPH_BETA_BASE_URL
  process.env.NUXT_OIDC_PROVIDERS_ENTRA_CLIENT_ID = 'cid'
  process.env.NUXT_OIDC_PROVIDERS_ENTRA_CLIENT_SECRET = 'secret'
  process.env.NUXT_OIDC_PROVIDERS_ENTRA_TOKEN_URL = TOKEN_URL
  _resetGraphTokenCache()
  answers = []
  calls = []
  vi.stubGlobal('fetch', async (input: string) => {
    const url = String(input)
    if (url === TOKEN_URL) return new Response(JSON.stringify({ access_token: 'tok', expires_in: 3600 }), { status: 200 })
    calls.push(url)
    const a = answers.shift() ?? { status: 500 }
    return new Response(a.body === undefined ? null : JSON.stringify(a.body), { status: a.status, headers: a.headers })
  })
})

afterEach(() => {
  vi.unstubAllGlobals()
})

const svc = (serviceId: string, consumedQuantity: number, usageDate = '2026-11-18') => ({ serviceId, usageDate, consumedQuantity, unit: 'copilotCredit' })

describe('base address', () => {
  it('the beta base follows the v1.0 base, so the stand-in serves both', () => {
    expect(graphBetaBaseUrl()).toBe(BETA)
  })
  it('a next page must stay on the same Graph base', () => {
    expect(sameGraphBase(`${BETA}/copilot/costManagement/serviceUsageRecords?$skiptoken=2`)).toBe(true)
    expect(sameGraphBase('https://evil.example.test/beta/x')).toBe(false)
    expect(sameGraphBase('https://graph.example.test/betax/x')).toBe(false)
    expect(sameGraphBase('not a url')).toBe(false)
  })
})

describe('serviceUsage', () => {
  it('asks for [day, day+1) and returns the rows', async () => {
    answers.push({ status: 200, body: { value: [svc('cowork', 10), svc('chat', 5)] } })
    const out = await serviceUsage('2026-11-18')
    expect(out).toEqual({ kind: 'ok', rows: [svc('cowork', 10), svc('chat', 5)].map(({ unit: _u, ...r }) => ({ ...r })), duplicates: 0 })
    expect(calls[0]).toBe(`${BETA}/copilot/costManagement/serviceUsageRecords?startDate=2026-11-18&endDate=2026-11-19`)
  })

  it('follows pages and drops a row a later page repeats', async () => {
    answers.push({ status: 200, body: { value: [svc('cowork', 10)], '@odata.nextLink': `${BETA}/copilot/costManagement/serviceUsageRecords?$skiptoken=1` } })
    answers.push({ status: 200, body: { value: [svc('cowork', 10), svc('chat', 5)] } })
    const out = await serviceUsage('2026-11-18')
    expect(out.kind).toBe('ok')
    if (out.kind === 'ok') {
      expect(out.rows).toHaveLength(2)
      expect(out.duplicates).toBe(1)
    }
  })

  it('a service we do not know is kept under its own name', async () => {
    answers.push({ status: 200, body: { value: [svc('somethingNew', 3)] } })
    const out = await serviceUsage('2026-11-18')
    expect(out.kind === 'ok' && out.rows[0]!.serviceId).toBe('somethingNew')
  })

  it.each([404, 503])('%i is missing, never zero', async (status) => {
    answers.push({ status, body: { error: { code: 'usageDataUnavailable' } } })
    expect(await serviceUsage('2026-11-18')).toEqual({ kind: 'missing', status })
  })

  it.each([401, 403])('%i is denied', async (status) => {
    answers.push({ status })
    expect(await serviceUsage('2026-11-18')).toEqual({ kind: 'denied', status })
  })

  it('429 carries its Retry-After', async () => {
    answers.push({ status: 429, headers: { 'retry-after': '120' } })
    expect(await serviceUsage('2026-11-18')).toEqual({ kind: 'throttled', retryAfterMs: 120_000 })
  })

  it('a row that does not match the shape fails the whole read', async () => {
    answers.push({ status: 200, body: { value: [svc('cowork', 10), { serviceId: 'chat', usageDate: '2026-11-18', consumedQuantity: '5' }] } })
    const out = await serviceUsage('2026-11-18')
    expect(out.kind).toBe('schema')
  })

  it('a negative quantity fails the read', async () => {
    answers.push({ status: 200, body: { value: [svc('cowork', -1)] } })
    expect((await serviceUsage('2026-11-18')).kind).toBe('schema')
  })

  it('a next page off Graph is refused, and not called', async () => {
    answers.push({ status: 200, body: { value: [svc('cowork', 10)], '@odata.nextLink': 'https://elsewhere.example.test/beta/x' } })
    expect((await serviceUsage('2026-11-18')).kind).toBe('schema')
    expect(calls).toHaveLength(1)
  })

  it('an answer with no value list fails the read', async () => {
    answers.push({ status: 200, body: { items: [] } })
    expect((await serviceUsage('2026-11-18')).kind).toBe('schema')
  })
})

describe('funding, balance and the seat report', () => {
  it('funding asks by month and keeps every class raw', async () => {
    answers.push({
      status: 200,
      body: { value: [{ fundingClass: 'prepaid', month: '2026-11', consumedQuantity: 9 }, { fundingClass: 'unbilledOverage', month: '2026-11', consumedQuantity: 1 }] },
    })
    const out = await funding('2026-11')
    expect(calls[0]).toBe(`${BETA}/copilot/costManagement/fundingUsageRecords?month=2026-11`)
    expect(out.kind === 'ok' && out.rows.map((r) => r.fundingClass)).toEqual(['prepaid', 'unbilledOverage'])
  })

  it('balance reads each billing method', async () => {
    answers.push({ status: 200, body: { value: [{ billingMethod: 'prepaid', purchasedQuantity: 10, consumedQuantity: 4, remainingQuantity: 6 }] } })
    const out = await balance()
    expect(out.kind === 'ok' && out.rows[0]!.remainingQuantity).toBe(6)
  })

  it('the seat report passes every row on, a person repeated on a later page included', async () => {
    const row = (upn: string, last: string | null) => ({ reportRefreshDate: '2026-11-19', userPrincipalName: upn, lastActivityDate: last })
    answers.push({ status: 200, body: { value: [row('A@x.test', '2026-11-15')], '@odata.nextLink': `${BETA}/reports/next` } })
    answers.push({ status: 200, body: { value: [row('a@x.test', null)] } })
    const out = await seatReport()
    expect(out.kind === 'ok' && out.rows.map((r) => r.lastActivityDate)).toEqual(['2026-11-15', null])
    expect(calls[0]).toContain("/reports/getMicrosoft365CopilotUsageUserDetail(period='D30')")
    const people = latestPerPerson(out.kind === 'ok' ? out.rows : [])
    expect(people).toEqual([expect.objectContaining({ upn: 'a@x.test', last: '2026-11-15' })])
  })
})

describe('per person (#709)', () => {
  const CM = `${BETA}/copilot/costManagement`
  const person = (userId: string, consumedQuantity: number, sessionCount: number | null = 2) => ({ userId, consumedQuantity, sessionCount, unit: 'copilotCredit' })
  const limited = (value: number) => ({ '@odata.type': '#microsoft.graph.limitedCostManagementQuantity', value, unit: 'copilotCredit' })
  const unlimited = { '@odata.type': '#microsoft.graph.unlimitedCostManagementQuantity', unit: 'copilotCredit' }

  it('userUsage asks for one completed UTC day, 100 a page, and de-duplicates by person across pages', async () => {
    answers.push({ status: 200, body: { value: [person('u1', 5120), person('u2', 4880.5)], '@odata.nextLink': `${CM}/usageReports/userUsageRecords?$skiptoken=x` } })
    answers.push({ status: 200, body: { value: [person('u2', 4880.5), person('u3', 1, null)] } })
    const out = await userUsage('2026-11-30')
    expect(calls[0]).toBe(`${CM}/usageReports/userUsageRecords?startDate=2026-11-30&endDate=2026-12-01&%24top=100`)
    expect(out.kind === 'ok' && out.rows.map((r) => r.userId)).toEqual(['u1', 'u2', 'u3'])
    expect(out.kind === 'ok' && out.duplicates).toBe(1)
  })

  it('a row in any unit but credits fails the read rather than being converted', async () => {
    answers.push({ status: 200, body: { value: [{ ...person('u1', 5), unit: 'unknownFutureValue' }] } })
    expect((await userUsage('2026-11-18')).kind).toBe('schema')
  })

  it('the probe reads one page of one person and never follows the next', async () => {
    answers.push({ status: 200, body: { value: [person('u1', 5)], '@odata.nextLink': `${CM}/usageReports/userUsageRecords?$skiptoken=x` } })
    const out = await userUsageProbe('2026-11-18')
    expect(out.kind).toBe('ok')
    expect(calls).toHaveLength(1)
    expect(calls[0]).toContain('%24top=1')
  })

  it('userServices reads the day window with services expanded, keyed on the service id', async () => {
    answers.push({
      status: 200,
      body: { userId: 'u1', consumedQuantity: 12.5, unit: 'copilotCredit', sessionCount: 2, dataStatus: null, services: [{ id: 'cowork', consumedQuantity: 12.5, unit: 'copilotCredit' }] },
    })
    const out = await userServices('u1', '2026-11-30')
    expect(calls[0]).toBe(`${CM}/usageReports/userUsageDetails/u1?startDateTime=2026-11-30T00%3A00%3A00Z&endDateTime=2026-12-01T00%3A00%3A00Z&%24expand=services`)
    expect(out).toEqual({ kind: 'ok', rows: [{ id: 'cowork', consumedQuantity: 12.5, unit: 'copilotCredit' }], duplicates: 0 })
  })

  it('userServices: an answer about another person is refused; 404 is missing', async () => {
    answers.push({ status: 200, body: { userId: 'u2', consumedQuantity: 1, unit: 'copilotCredit', services: [] } })
    expect((await userServices('u1', '2026-11-18')).kind).toBe('schema')
    answers.push({ status: 404, body: { error: { code: 'usageDataUnavailable' } } })
    expect(await userServices('u1', '2026-11-18')).toEqual({ kind: 'missing', status: 404 })
  })

  it('userSessions keeps null times and null source ids, and pages', async () => {
    const s = (id: string, q: number) => ({ id, sourceSessionId: null, consumedQuantity: q, unit: 'copilotCredit', firstActivityDateTime: null, lastActivityDateTime: null })
    answers.push({ status: 200, body: { value: [s('r1', 3.5)], '@odata.nextLink': `${CM}/usageReports/userUsageDetails/u1/sessions?$skiptoken=t` } })
    answers.push({ status: 200, body: { value: [{ ...s('r2', 1), firstActivityDateTime: '2026-11-18T23:10:00Z', lastActivityDateTime: '2026-11-18T23:59:00.1234567Z' }] } })
    const out = await userSessions('u1', '2026-11-18')
    expect(calls[0]).toContain(`${CM}/usageReports/userUsageDetails/u1/sessions?startDateTime=2026-11-18T00%3A00%3A00Z&endDateTime=2026-11-19T00%3A00%3A00Z`)
    expect(out.kind === 'ok' && out.rows.map((r) => [r.id, r.firstActivityDateTime ?? null])).toEqual([
      ['r1', null],
      ['r2', '2026-11-18T23:10:00Z'],
    ])
  })

  it('a person id is escaped into the path, never interpreted', async () => {
    answers.push({ status: 404 })
    await userSessions('../x?y', '2026-11-18')
    expect(calls[0]).toContain('/userUsageDetails/..%2Fx%3Fy/sessions?')
  })

  it('serviceBalances turns limited quantities into numbers and unlimited into null', async () => {
    answers.push({
      status: 200,
      body: {
        value: [
          { serviceId: 'workIQ', spendingPolicyId: 'p1', configuredPerUserLimit: limited(500), consumedQuantity: 180, remainingQuantity: limited(0), isConsumptionAllowed: false, accessDecisionReason: 'limitExhausted' },
          { serviceId: 'cowork', spendingPolicyId: 'p2', configuredPerUserLimit: unlimited, consumedQuantity: 3, remainingQuantity: unlimited, isConsumptionAllowed: true },
        ],
      },
    })
    const out = await userServiceBalances('u1')
    expect(calls[0]).toBe(`${CM}/userBalances/u1/serviceBalances`)
    expect(out.kind === 'ok' && out.rows.map((r) => [r.serviceId, r.configuredPerUserLimit, r.remainingQuantity])).toEqual([
      ['workIQ', 500, 0],
      ['cowork', null, null],
    ])
  })

  it('spending policies: both kinds, limits as numbers or null; an unknown kind fails the read', async () => {
    answers.push({
      status: 200,
      body: {
        value: [
          { '@odata.type': '#microsoft.graph.selectedGroupsSpendingPolicy', id: 'p1', displayName: 'Pilot', status: 'enabled', periodLimit: limited(10000), perUserLimit: limited(500) },
          { '@odata.type': '#microsoft.graph.allUsersSpendingPolicy', id: 'p2', displayName: 'Baseline', status: 'enabled', periodLimit: unlimited, perUserLimit: unlimited },
        ],
      },
    })
    const out = await spendingPolicies()
    expect(out.kind === 'ok' && out.rows.map((r) => [r.id, r.perUserLimit, r.periodLimit])).toEqual([
      ['p1', 500, 10000],
      ['p2', null, null],
    ])
    answers.push({ status: 200, body: { value: [{ '@odata.type': '#microsoft.graph.somethingElse', id: 'p3', periodLimit: unlimited, perUserLimit: unlimited }] } })
    expect((await spendingPolicies()).kind).toBe('schema')
  })

  it('policy services, groups and members read their own paths', async () => {
    answers.push({ status: 200, body: { value: [{ serviceId: 'cowork', state: 'enabled', parentStatus: 'enabled' }] } })
    expect((await policyServices('p1')).kind).toBe('ok')
    expect(calls.at(-1)).toBe(`${CM}/spendingPolicies/p1/serviceSettings`)
    answers.push({ status: 200, body: { value: [{ id: 'g1', displayName: 'Pilot group A' }] } })
    const groups = await policyGroups('p1')
    expect(calls.at(-1)).toBe(`${CM}/spendingPolicies/p1/microsoft.graph.selectedGroupsSpendingPolicy/assignedGroups`)
    expect(groups).toEqual({ kind: 'ok', rows: [{ id: 'g1' }], duplicates: 0 })
    answers.push({ status: 200, body: { value: [{ id: 'm1' }], '@odata.nextLink': 'https://graph.example.test/v1.0/groups/g1/transitiveMembers/microsoft.graph.user?$skiptoken=z' } })
    answers.push({ status: 200, body: { value: [{ id: 'm2' }] } })
    const members = await groupUserIds('g1')
    expect(calls.at(-2)).toBe('https://graph.example.test/v1.0/groups/g1/transitiveMembers/microsoft.graph.user?%24select=id&%24top=999')
    expect(members.kind === 'ok' && members.rows.map((r) => r.id)).toEqual(['m1', 'm2'])
  })

  it('a member page that points at the beta base is refused: the members read stays on v1.0', async () => {
    answers.push({ status: 200, body: { value: [{ id: 'm1' }], '@odata.nextLink': `${BETA}/groups/g1/transitiveMembers?$skiptoken=z` } })
    expect((await groupUserIds('g1')).kind).toBe('schema')
  })
})
