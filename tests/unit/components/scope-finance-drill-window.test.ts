// @vitest-environment happy-dom
import { describe, it, expect, vi, beforeEach } from 'vitest'
import { computed, ref } from 'vue'
import { mount } from '@vue/test-utils'
import ScopeFinance from '../../../app/components/reporting/ScopeFinance.vue'
import { stubServerClock } from '../../helpers/server-clock'

const rs = {
  month: ref<string | null>(null),
  from: ref<string | null>(null),
  to: ref<string | null>(null),
  region: ref<string | null>(null),
  cc: ref<string | null>(null),
  patch: vi.fn(),
}

vi.mock('../../../app/composables/useReportState', () => ({ useReportState: () => rs }))
vi.mock('../../../app/composables/useDrillContract', () => ({
  useDrillGrants: () => computed(() => ({ teammate: 'people-scope', project: 'region-wide' })),
  useDrillWindow: () => {
    throw new Error('Finance must derive its drill window from its EFFECTIVE window')
  },
}))

const TODAY = '2026-08-15T09:14:00Z'
const LAST_COMPLETE_MONTH = '2026-07'
const CURRENT_MONTH = '2026-08'

const STUBS = {
  ScopeFinanceView: {
    props: ['drillWindow'],
    template: '<div data-testid="view">{{ JSON.stringify(drillWindow) }}</div>',
  },
  FinancePeriodControl: true,
  SettlingStateChip: true,
  CoverageMarker: true,
  FinanceTrust: true,
  CostOfPursuit: true,
}

let calls = { n: 0 }
const executeCalls = () => calls.n
function mountFinance(clockAt: string | null = TODAY) {
  const mine = { n: 0 }
  calls = mine
  stubServerClock(clockAt)
  vi.stubGlobal('useSession', () => ({ session: ref({ role: 'manager' }) }))
  vi.stubGlobal('useLazyFetch', () => ({ data: ref(null), error: ref({ statusCode: 404 }), status: ref('error'), refresh: async () => {} }))
  vi.stubGlobal('useFetch', () => ({
    data: ref(null),
    pending: ref(false),
    error: ref(null),
    execute: () => {
      mine.n += 1
    },
  }))
  vi.stubGlobal('$fetch', async () => null)
  return mount(ScopeFinance, { global: { stubs: STUBS } })
}

const drillWindowOf = (w: ReturnType<typeof mountFinance>) =>
  JSON.parse(w.find('[data-testid="view"]').text()) as {
    month: string | null
    from: string | null
    to: string | null
  }

beforeEach(() => {
  rs.month.value = null
  rs.from.value = null
  rs.to.value = null
  rs.region.value = null
  rs.cc.value = null
})

describe('ScopeFinance — the drill window is the EFFECTIVE window (r3-M6)', () => {
  it('the DEFAULT state carries the last complete month, not an empty window', () => {
    const w = mountFinance()
    const dw = drillWindowOf(w)
    expect(dw.month).toBe(LAST_COMPLETE_MONTH)
    expect(dw.month).not.toBeNull()
    expect(dw.month).not.toBe(CURRENT_MONTH)
    expect(dw.from).toBeNull()
    expect(dw.to).toBeNull()
  })

  it('an explicit month wins — the link follows what the reader selected', () => {
    rs.month.value = '2026-03'
    const w = mountFinance()
    expect(drillWindowOf(w)).toEqual({ month: '2026-03', from: null, to: null })
  })

  it('a quarter range carries the RANGE and no month — one window, never both', () => {
    rs.from.value = '2026-04-01'
    rs.to.value = '2026-06-30'
    const w = mountFinance()
    expect(drillWindowOf(w)).toEqual({ month: null, from: '2026-04-01', to: '2026-06-30' })
  })
})

describe('the finance default month comes from the SERVER clock (F1/D3)', () => {
  it('BEFORE the clock lands the drill window carries no month — it does not guess', () => {
    const w = mountFinance(null)
    expect(drillWindowOf(w).month).toBeNull()
  })

  it('the default follows the SERVER day, not the viewer\'s', () => {
    expect(drillWindowOf(mountFinance('2026-08-15T09:14:00Z')).month).toBe('2026-07')
    expect(drillWindowOf(mountFinance('2026-09-01T00:30:00Z')).month).toBe('2026-08')
    expect(drillWindowOf(mountFinance('2027-01-01T00:30:00Z')).month).toBe('2026-12')
  })
})

describe('the index fetch HOLDS until the window resolves (external review)', () => {
  it('does not fetch before the clock lands and no ?month is set', () => {
    mountFinance(null)
    expect(executeCalls()).toBe(0)
  })

  it('fetches as soon as the window resolves from the clock', () => {
    mountFinance()
    expect(executeCalls()).toBe(1)
  })

  it('fetches immediately when the URL already carries the window', () => {
    rs.month.value = '2026-03'
    mountFinance(null)
    expect(executeCalls()).toBe(1)
  })
})
