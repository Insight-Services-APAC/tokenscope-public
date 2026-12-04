// @vitest-environment happy-dom
import { describe, it, expect, vi, afterEach } from 'vitest'
import { createSSRApp, h, nextTick, onServerPrefetch, ref, type Component } from 'vue'
import { renderToString } from 'vue/server-renderer'
import ScopeCostCentre from '../../../app/components/reporting/ScopeCostCentre.vue'
import ScopeFinance from '../../../app/components/reporting/ScopeFinance.vue'

vi.mock('../../../app/composables/useReportState', async () => {
  const { ref } = await import('vue')
  const st = {
    cc: ref('9a1e0000-0000-4000-8000-0000000000c1'),
    month: ref(null),
    from: ref(null),
    to: ref(null),
    lane: ref('usage'),
    region: ref(null),
    axis: ref(null),
    patch: () => {},
  }
  return { useReportState: () => st }
})
vi.mock('../../../app/composables/useDrillContract', async () => {
  const { computed } = await import('vue')
  return { useDrillGrants: () => computed(() => ({})), useDrillWindow: () => computed(() => ({})), useHasFinanceScope: () => computed(() => false) }
})
vi.mock('../../../app/composables/useAdminAccess', async () => {
  const { computed } = await import('vue')
  return { useAdminAccess: () => ({ isAdmin: computed(() => false), canSee: () => false }) }
})
vi.mock('../../../app/components/reporting/DateRangeControl.vue', async () => {
  const { h } = await import('vue')
  return { default: { name: 'DateRangeControlStub', render: () => h('div', 'range') } }
})
vi.mock('../../../app/components/reporting/LaneToggle.vue', async () => {
  const { h } = await import('vue')
  return { default: { name: 'LaneToggleStub', render: () => h('div', 'lane') } }
})
vi.mock('../../../app/components/reporting/FinancePeriodControl.vue', async () => {
  const { h } = await import('vue')
  return { default: { name: 'FinancePeriodControlStub', render: () => h('div', 'period') } }
})

const CLOCK = { now: '2026-11-18T07:30:00.000Z', today: '2026-11-18', settledThrough: '2026-11-17' }

async function serverThenHydrate(root: Component): Promise<{ html: string; warnings: string[]; errors: string[] }> {
  let serverSide = true
  vi.stubGlobal('useServerClock', () => {
    const clock = ref(serverSide ? null : CLOCK)
    if (serverSide) onServerPrefetch(async () => void (clock.value = CLOCK))
    const pick = (k: 'today' | 'settledThrough') => ({
      get value() {
        return clock.value?.[k] ?? null
      },
    })
    return { clock, today: pick('today'), settledThrough: pick('settledThrough') }
  })
  vi.stubGlobal('useFetch', () => ({ data: ref(null), pending: ref(true), error: ref(null), status: ref('idle'), execute: async () => {}, refresh: async () => {} }))
  vi.stubGlobal('$fetch', () => new Promise(() => {}))

  const warnings: string[] = []
  const errors: string[] = []
  const make = () => {
    const app = createSSRApp({ render: () => h(root) })
    app.config.warnHandler = (msg, _i, trace) => {
      if (!msg.includes('Failed to resolve component')) warnings.push(`${msg}${trace}`)
    }
    app.config.errorHandler = (e) => void errors.push(String(e))
    return app
  }
  const html = await renderToString(make())
  serverSide = false
  const el = document.createElement('div')
  el.innerHTML = html
  document.body.appendChild(el)
  const spy = vi.spyOn(console, 'error').mockImplementation((...a) => void errors.push(a.join(' ')))
  try {
    make().mount(el)
    await nextTick()
  } finally {
    spy.mockRestore()
  }
  return { html, warnings, errors }
}

afterEach(() => {
  vi.unstubAllGlobals()
  document.body.innerHTML = ''
})

describe('report drills opened by their URL hydrate cleanly (issue 700)', () => {
  it('Business Unit: the server and the browser both draw the loading drill and rolling band', async () => {
    const { html, warnings, errors } = await serverThenHydrate(ScopeCostCentre)
    expect(warnings.filter((w) => w.includes('Hydration'))).toEqual([])
    expect(errors).toEqual([])
    expect(html).toContain('cc-band-rolling')
    expect(html).toContain('report-skeleton')
  })

  it('Finance: the server and the browser both draw the loading drill', async () => {
    const { html, warnings, errors } = await serverThenHydrate(ScopeFinance)
    expect(warnings.filter((w) => w.includes('Hydration'))).toEqual([])
    expect(errors).toEqual([])
    expect(html).toContain('report-skeleton')
  })
})
