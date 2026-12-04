// @vitest-environment happy-dom
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { ref, nextTick } from 'vue'
import { mount, flushPromises } from '@vue/test-utils'
import ScopeCostCentre from '../../../app/components/reporting/ScopeCostCentre.vue'
import CcDrill from '../../../app/components/reporting/cost-centre/CcDrill.vue'
import { BU_LABEL_PLURAL } from '#shared/reports/vocabulary'

vi.mock('../../../app/composables/useReportState', () => ({ useReportState: () => rs }))
vi.mock('../../../app/composables/useDrillContract', () => ({
  useDrillGrants: () => ref({}),
  useDrillWindow: () => ref({}),
  useHasFinanceScope: () => ref(false),
}))

const SCOPE = {
  options: [{ id: 'cc-1', displayName: 'AI Apps & Data', regionCode: 'apac', owned: true }],
  defaultCcId: 'cc-1',
  scopeLabel: 'AI Apps & Data',
  selectorVisible: false,
}

const rs = {
  month: ref<string | null>('2026-07'),
  from: ref<string | null>(null),
  to: ref<string | null>(null),
  lane: ref('usage'),
  cc: ref<string | null>(null),
  axis: ref<string | null>(null),
  patch: vi.fn((p: { cc?: string | null }) => {
    if ('cc' in p) rs.cc.value = p.cc ?? null
  }),
}

const STUBS = {
  ScopeCostCentreView: {
    props: ['isDrill'],
    template: '<div data-testid="view" :data-is-drill="String(isDrill)" />',
  },
}

function mountContainer() {
  vi.stubGlobal('useFetch', () => ({
    data: ref({ scope: SCOPE, cards: [], summary: null, meta: {} }),
    pending: ref(false),
    status: ref('success'),
    error: ref(null),
  }))
  vi.stubGlobal('useLazyFetch', () => ({
    data: ref(null),
    pending: ref(false),
    status: ref('error'),
    error: ref({ statusCode: 404 }),
    refresh: vi.fn(),
  }))
  vi.stubGlobal('$fetch', async (url: string) =>
    String(url).endsWith('/trend')
      ? {
          window: { from: '2026-06-10', to: '2026-08-08' },
          windowDays: 60,
          series: [],
          activeTrend: { window: { from: '2026-06-10', to: '2026-08-08' }, series: [] },
          usageWeeklyLanes: [],
          perDeveloper: { points: [], deltaDays: 7 },
        }
      : { cc: { id: 'cc-1' } },
  )
  vi.stubGlobal('useServerClock', () => ({
    clock: ref({ now: '2026-07-22T09:00:00.000Z', today: '2026-07-22', settledThrough: '2026-07-21' }),
  }))
  return mount(ScopeCostCentre, { global: { stubs: STUBS } })
}

beforeEach(() => {
  rs.cc.value = null
  rs.patch.mockClear()
})
afterEach(() => vi.unstubAllGlobals())

describe('the landing is not one-shot', () => {
  it('lands on the server-resolved centre with no ?cc=', async () => {
    mountContainer()
    await flushPromises()
    expect(rs.cc.value).toBe('cc-1')
  })

  it('RE-lands when the scope is cleared out from under it', async () => {
    mountContainer()
    await flushPromises()
    rs.patch.mockClear()

    rs.cc.value = null
    await nextTick()
    await flushPromises()

    expect(rs.cc.value).toBe('cc-1')
    expect(rs.patch).toHaveBeenCalledWith({ cc: 'cc-1' })
  })

  it('leaves a DIFFERENT centre alone — re-landing is for the null case only', async () => {
    mountContainer()
    await flushPromises()
    rs.patch.mockClear()

    rs.cc.value = 'cc-2'
    await nextTick()
    await flushPromises()

    expect(rs.cc.value).toBe('cc-2')
    expect(rs.patch).not.toHaveBeenCalled()
  })
})

describe('the drill crumb is a trail, not a door out', () => {
  it('renders "Cost centres" as text — there is no clear control on it', () => {
    const w = mount(CcDrill, {
      props: {
        drill: {
          cc: { id: 'cc-1', displayName: 'AI Apps & Data', regionCode: 'apac' },
          meta: { month: '2026-07', range: null },
          burnUsd: 0,
          allocationUsd: 0,
          vendor: { claudeUsd: 0, copilotUsd: 0, otherUsd: 0 },
          axis: 'project',
          headlineUsd: 0,
          denominatorLabel: '',
          rows: [],
          budgets: { rows: [], headlineUsd: 0, denominatorLabel: '' },
          people: { rows: [], headlineUsd: 0, denominatorLabel: '' },
          overSoftCap: { rows: [], softCapUsd: 0, rosterUsd: 0, note: null },
          providerFreshness: [],
          exposure: null,
        },
        budgetsExportParams: {},
        budgetsExportFilename: 'b.csv',
        peopleExportParams: {},
        peopleExportFilename: 'p.csv',
      },
      global: {
        stubs: {
          ChartDonut: true,
          DriversTable: true,
          ProviderFreshnessBar: true,
          ExportCsvButton: true,
          CcOverSoftCap: true,
          TierExposureCard: true,
          ReportingLineCard: true,
          ClientOnly: { template: '<div><slot /></div>' },
        },
        mocks: { fmtUsd: (v: number) => `$${Number(v).toFixed(2)}` },
      },
    })
    const crumb = w.find('[data-testid="cc-drill-crumb"]')
    expect(crumb.exists()).toBe(true)
    expect(crumb.text()).toContain(`${BU_LABEL_PLURAL}`)
    expect(crumb.findAll('button')).toHaveLength(0)
    expect(w.emitted()).not.toHaveProperty('clearDrill')
  })
})
