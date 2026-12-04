// @vitest-environment happy-dom
import { describe, it, expect, vi, afterEach } from 'vitest'
import { defineComponent, h, ref, nextTick } from 'vue'
import { mount, flushPromises } from '@vue/test-utils'

const CC_A = '9a1e0000-0000-4000-8000-0000000000a1'
const CC_B = '9a1e0000-0000-4000-8000-0000000000b2'

const state = {
  cc: ref<string | null>(CC_A),
  month: ref(null),
  from: ref(null),
  to: ref(null),
  lane: ref('usage'),
  region: ref(null),
  axis: ref<string | null>(null),
  patch: () => {},
}

vi.mock('../../../app/composables/useReportState', () => ({ useReportState: () => state }))
vi.mock('../../../app/composables/useDrillContract', async () => {
  const { computed } = await import('vue')
  return { useDrillGrants: () => computed(() => ({})), useDrillWindow: () => computed(() => ({})), useHasFinanceScope: () => computed(() => false) }
})
vi.mock('../../../app/components/m365/CompanyCard.vue', () => ({ default: { render: () => null } }))
vi.mock('../../../app/components/m365/UnitLimitLine.vue', () => ({ default: { render: () => null } }))

const seen: { trend: unknown; trendPending: unknown; trendError: unknown } = { trend: null, trendPending: null, trendError: null }
vi.mock('../../../app/components/reporting/ScopeCostCentreView.vue', async () => {
  const { defineComponent: dc, h: hh } = await import('vue')
  return {
    default: dc({
      props: ['trend', 'trendPending', 'trendError'],
      setup(p) {
        return () => {
          seen.trend = p.trend
          seen.trendPending = p.trendPending
          seen.trendError = p.trendError
          return hh('div')
        }
      },
    }),
  }
})

const CLOCK = { now: '2026-11-18T07:30:00.000Z', today: '2026-11-18', settledThrough: '2026-11-17' }

const mounted: Array<{ unmount: () => void }> = []

type Pending ={ cc: string; resolve: (v: unknown) => void; reject: (e: unknown) => void }

function installFetch(): Pending[] {
  const trendCalls: Pending[] = []
  vi.stubGlobal('useServerClock', () => ({ clock: ref(CLOCK) }))
  vi.stubGlobal('useFetch', () => ({ data: ref(null), status: ref('idle'), error: ref(null) }))
  vi.stubGlobal('$fetch', (url: string) => {
    const m = /cost-centres\/([^/]+)\/trend$/.exec(url)
    if (!m) return new Promise(() => {})
    return new Promise((resolve, reject) => trendCalls.push({ cc: m[1]!, resolve, reject }))
  })
  return trendCalls
}

const trendFor = (cc: string) => ({ cc, window: { from: '2026-09-19', to: '2026-11-17' } })

async function mountAndSwitchBetweenRequests() {
  const calls = installFetch()
  const { default: ScopeCostCentre } = await import('../../../app/components/reporting/ScopeCostCentre.vue')
  state.cc.value = CC_A
  mounted.push(mount(defineComponent({ render: () => h(ScopeCostCentre) })))
  await flushPromises()
  state.cc.value = CC_B
  await nextTick()
  await flushPromises()
  const first = calls.find((c) => c.cc === CC_A)!
  const second = calls.find((c) => c.cc === CC_B)!
  return { first, second }
}

async function mountAndReturnToTheFirstUnit() {
  const calls = installFetch()
  const { default: ScopeCostCentre } = await import('../../../app/components/reporting/ScopeCostCentre.vue')
  state.cc.value = CC_A
  mounted.push(mount(defineComponent({ render: () => h(ScopeCostCentre) })))
  await flushPromises()
  state.cc.value = CC_B
  await nextTick()
  await flushPromises()
  state.cc.value = CC_A
  await nextTick()
  await flushPromises()
  const forA = calls.filter((c) => c.cc === CC_A)
  return { older: forA[0]!, latest: forA[1]!, count: forA.length }
}

const trendAttempt = (cc: string, attempt: string) => ({ ...trendFor(cc), attempt })

afterEach(() => {
  for (const wrapper of mounted.splice(0)) wrapper.unmount()
  seen.trend = null
  seen.trendPending = null
  seen.trendError = null
  vi.unstubAllGlobals()
  document.body.innerHTML = ''
})

describe('Business Unit trend band: only the latest request writes it', () => {
  it('a slow earlier response arriving last does not overwrite the newer unit', async () => {
    const { first, second } = await mountAndSwitchBetweenRequests()
    expect(first).toBeDefined()
    expect(second).toBeDefined()
    second.resolve(trendFor(CC_B))
    await flushPromises()
    first.resolve(trendFor(CC_A))
    await flushPromises()
    expect(seen.trend).toEqual(trendFor(CC_B))
    expect(seen.trendPending).toBe(false)
  })

  it('a stale response does not clear pending while the latest request is still in flight', async () => {
    const { first, second } = await mountAndSwitchBetweenRequests()
    first.resolve(trendFor(CC_A))
    await flushPromises()
    expect(seen.trend).toBeNull()
    expect(seen.trendPending).toBe(true)
    second.resolve(trendFor(CC_B))
    await flushPromises()
    expect(seen.trend).toEqual(trendFor(CC_B))
    expect(seen.trendPending).toBe(false)
  })

  it('a stale failure does not paint an error over the newer unit', async () => {
    const { first, second } = await mountAndSwitchBetweenRequests()
    second.resolve(trendFor(CC_B))
    await flushPromises()
    first.reject(new Error('stale boom'))
    await flushPromises()
    expect(seen.trendError).toBeNull()
    expect(seen.trend).toEqual(trendFor(CC_B))
  })

  it('after A, B and back to A, the older A response arriving last does not overwrite the latest A', async () => {
    const { older, latest, count } = await mountAndReturnToTheFirstUnit()
    expect(count).toBe(2)
    latest.resolve(trendAttempt(CC_A, 'latest'))
    await flushPromises()
    older.resolve(trendAttempt(CC_A, 'older'))
    await flushPromises()
    expect(seen.trend).toEqual(trendAttempt(CC_A, 'latest'))
    expect(seen.trendPending).toBe(false)
  })

  it('after A, B and back to A, the older A response does not clear pending while the latest A is in flight', async () => {
    const { older, latest } = await mountAndReturnToTheFirstUnit()
    older.resolve(trendAttempt(CC_A, 'older'))
    await flushPromises()
    expect(seen.trend).toBeNull()
    expect(seen.trendPending).toBe(true)
    latest.resolve(trendAttempt(CC_A, 'latest'))
    await flushPromises()
    expect(seen.trend).toEqual(trendAttempt(CC_A, 'latest'))
    expect(seen.trendPending).toBe(false)
  })
})
