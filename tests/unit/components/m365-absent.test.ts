import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { mount, flushPromises } from '@vue/test-utils'
import { ref } from 'vue'
import TenantCard from '../../../app/components/m365/TenantCard.vue'
import PriceCard from '../../../app/components/m365/PriceCard.vue'
import FinancePanel from '../../../app/components/m365/FinancePanel.vue'
import CompanyCard from '../../../app/components/m365/CompanyCard.vue'
import DiagnosticsRow from '../../../app/components/m365/DiagnosticsRow.vue'

type Reply = { status: number } | { body: unknown }
let replies: Record<string, Reply> = {}

beforeEach(() => {
  replies = {}
  vi.stubGlobal('useLazyFetch', (url: string) => {
    if (url === '/api/v1/me/capabilities') return { data: ref({ features: ['m365-copilot'] }), error: ref(null), status: ref('success'), refresh: async () => {} }
    const r = replies[url] ?? { status: 404 }
    return 'body' in r
      ? { data: ref(r.body), error: ref(null), status: ref('success'), refresh: async () => {} }
      : { data: ref(null), error: ref({ statusCode: r.status }), status: ref('error'), refresh: async () => {} }
  })
})
afterEach(() => vi.unstubAllGlobals())

const opts = { global: { stubs: { NuxtLink: { template: '<a><slot /></a>' } } } }
const ALL = [
  ['TenantCard', TenantCard, {}],
  ['PriceCard', PriceCard, {}],
  ['FinancePanel', FinancePanel, { month: '2026-11' }],
  ['CompanyCard', CompanyCard, { units: true }],
  ['DiagnosticsRow', DiagnosticsRow, {}],
] as const

describe('Microsoft 365 pieces with the preview off', () => {
  for (const status of [404, 403]) {
    for (const [name, C, props] of ALL) {
      it(`${name} renders nothing on ${status}`, async () => {
        for (const u of ['/api/v1/m365/tenant', '/api/v1/m365/prices', '/api/v1/m365/finance', '/api/v1/m365/summary', '/api/v1/m365/seats', '/api/v1/admin/diagnostics/m365']) replies[u] = { status }
        const w = mount(C as never, { ...opts, props })
        await flushPromises()
        expect(w.element.nodeType).toBe(Node.COMMENT_NODE)
        expect(w.text()).not.toMatch(/Microsoft|Copilot|Preview API/)
      })
    }
  }
})

const reads = [{ read: 'service', permissionName: 'CopilotCostManagement-Reports.Read.All', gives: 'credits per service per day', permission: 'missing', checkedAt: null, lastGoodAt: null, stale: false, schemaDetail: null, lastError: 'HTTP 403', retryAfter: null }]

describe('Microsoft 365 pieces with the preview on', () => {
  it('TenantCard offers Connect when nothing is connected', async () => {
    replies['/api/v1/m365/tenant'] = { body: { tenant: null, reads, signInTenantId: null, itRequest: 'x', today: '2026-11-20' } }
    const w = mount(TenantCard, opts)
    await flushPromises()
    expect(w.find('[data-testid="m365-connect-form"]').exists()).toBe(true)
  })

  it('TenantCard pre-fills the sign-in tenant id, editable (issue 730)', async () => {
    replies['/api/v1/m365/tenant'] = { body: { tenant: null, reads, signInTenantId: '9a1e0000-0000-4000-8000-000000000730', itRequest: 'x', today: '2026-11-20' } }
    const w = mount(TenantCard, opts)
    await flushPromises()
    const input = w.find<HTMLInputElement>('#m365-tenant-id')
    expect(input.element.value).toBe('9a1e0000-0000-4000-8000-000000000730')
    await input.setValue('9a1e0000-0000-4000-8000-000000000731')
    await flushPromises()
    expect(input.element.value).toBe('9a1e0000-0000-4000-8000-000000000731')
  })

  it('TenantCard names a missing permission with the copy button', async () => {
    replies['/api/v1/m365/tenant'] = {
      body: { tenant: { tenantId: 't', displayName: 'Tenant', connectedAt: '2026-11-01T00:00:00Z', backfill: null }, reads, signInTenantId: null, itRequest: 'grant it', today: '2026-11-20' },
    }
    const w = mount(TenantCard, opts)
    await flushPromises()
    expect(w.find('[data-testid="m365-it-request"]').text()).toContain('CopilotCostManagement-Reports.Read.All')
    expect(w.find('[data-testid="m365-copy-it-request"]').exists()).toBe(true)
  })

  it('FinancePanel draws a missing day as missing, never as zero, and no dollars without a price', async () => {
    replies['/api/v1/m365/finance'] = {
      body: {
        connected: true,
        month: '2026-11',
        days: [
          { day: '2026-11-01', state: 'complete', credits: 100 },
          { day: '2026-11-02', state: 'missing', credits: null },
        ],
        services: [{ serviceId: 'cowork', credits: 100 }],
        serviceCredits: 100,
        missingDays: ['2026-11-02'],
        provisionalDays: [],
        funding: [{ fundingClass: 'prepaid', credits: 100, charged: true }],
        otherFundingClasses: [],
        chargeback: { credits: 100, usd: null, incomplete: ['no credit price for the month'], repricedOn: null },
        serviceMinusFunding: 0,
        runout: null,
        balance: { day: null, prepaidRemaining: null },
        seats: null,
        stale: [],
      },
    }
    const w = mount(FinancePanel, { ...opts, props: { month: '2026-11' } })
    await flushPromises()
    expect(w.text()).toContain('2026-11-02: missing, not reported by Microsoft yet')
    expect(w.text()).toContain('November 2026')
    expect(w.find('[data-testid="m365-finance-no-price"]').exists()).toBe(true)
    expect(w.text()).not.toContain('$')
    expect(w.find('[data-testid="m365-estimated-badge"]').exists()).toBe(false)
  })

  it('CompanyCard says it is whole company and marks dollars estimated', async () => {
    replies['/api/v1/m365/summary'] = {
      body: { connected: true, month: '2026-11', serviceCredits: 1200, missingDays: 0, provisionalDays: 1, chargeback: { credits: 1000, usd: 10, incomplete: [], repricedOn: null }, seats: null, stale: false },
    }
    const w = mount(CompanyCard, opts)
    await flushPromises()
    expect(w.text()).toContain('Whole company, not split by person yet')
    expect(w.find('[data-testid="m365-estimated-badge"]').exists()).toBe(true)
    expect(w.find('[data-testid="m365-preview-badge"]').exists()).toBe(true)
  })

  it('CompanyCard says why there is no split when the tenant hides names', async () => {
    replies['/api/v1/m365/summary'] = {
      body: {
        connected: true, month: '2026-11', serviceCredits: 0, missingDays: 0, provisionalDays: 0,
        chargeback: { credits: 0, usd: null, incomplete: ['no funding report for the month yet'], repricedOn: null },
        seats: { readAt: '2026-11-20T02:40:00Z', reportRefreshDate: '2026-11-17', licencesReadAt: '2026-11-20T01:00:00Z', seats: 40, idle: 12, idleIsEstimate: true, namesHidden: true, notInTokenScope: 0, monthlyUsd: null, idleMonthlyUsd: null },
        stale: false,
      },
    }
    const w = mount(CompanyCard, opts)
    await flushPromises()
    expect(w.text()).toContain('12 idle (estimate)')
    expect(w.text()).toContain('hides names in usage reports')
  })

  it('CompanyCard offers the idle list only when the report could say who is idle', async () => {
    replies['/api/v1/m365/summary'] = {
      body: { connected: true, month: '2026-11', serviceCredits: 0, missingDays: 0, provisionalDays: 0, chargeback: { credits: 0, usd: null, incomplete: [], repricedOn: null }, seats: null, stale: false },
    }
    const read = async (reportRefreshDate: string | null) => {
      const units = [{ orgUnitId: null, unitName: null, businessUnitId: null, businessUnitName: null, regionId: null, seats: 4, idle: reportRefreshDate ? 1 : null, idleMonthlyUsd: null }]
      replies['/api/v1/m365/seats'] = { body: { reportRefreshDate, namesHidden: false, month: '2026-11', priced: false, units } }
      const w = mount(CompanyCard, { ...opts, props: { units: true } })
      await flushPromises()
      return w
    }
    const empty = await read(null)
    expect(empty.get('[data-testid="m365-idle-unknown"]').text()).toContain('is not known')
    expect(empty.find('[data-testid="m365-show-idle"]').exists()).toBe(false)
    const measured = await read('2026-11-17')
    expect(measured.find('[data-testid="m365-idle-unknown"]').exists()).toBe(false)
    expect(measured.find('[data-testid="m365-show-idle"]').exists()).toBe(true)
  })

  it('CompanyCard shows no seat count before a directory read with licences, never zero', async () => {
    replies['/api/v1/m365/summary'] = {
      body: {
        connected: true, month: '2026-11', serviceCredits: 0, missingDays: 0, provisionalDays: 0,
        chargeback: { credits: 0, usd: null, incomplete: ['no funding report for the month yet'], repricedOn: null },
        seats: { readAt: '2026-11-20T02:40:00Z', reportRefreshDate: '2026-11-17', licencesReadAt: null, seats: null, idle: null, idleIsEstimate: false, namesHidden: false, notInTokenScope: null, monthlyUsd: null, idleMonthlyUsd: null },
        stale: false,
      },
    }
    const w = mount(CompanyCard, opts)
    await flushPromises()
    expect(w.find('[data-testid="m365-seats-waiting"]').exists()).toBe(true)
    expect(w.text()).not.toMatch(/\b0 seats|null/)
  })
})
