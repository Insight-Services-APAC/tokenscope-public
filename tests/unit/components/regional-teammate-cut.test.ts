// @vitest-environment happy-dom
import { computeConcentration } from '#shared/reports/concentration'
import { describe, it, expect, vi, afterEach, beforeEach } from 'vitest'
import { computed, defineComponent, h as createEl, nextTick, reactive, ref, unref, type ComputedRef, type Ref } from 'vue'
import { mount, flushPromises } from '@vue/test-utils'
import { stubServerClock } from '../../helpers/server-clock'
import {
  TEAMMATE_AXIS,
  behaviourOnScreen,
  cutOnScreen,
  driversForAxis,
  tableSharesTeammateCut,
  teammateCutOnScreen,
  trendOnScreen,
} from '../../../app/components/reporting/regional/teammate-cut'
import type {
  RegionalDriversResp,
  RegionalTrendResp,
} from '../../../app/components/reporting/regional-report-types'
import type { BehaviourReport } from '../../../shared/reports/behaviour'

const SCREEN_REGION = { id: 'region-zebra', code: 'drz', displayName: 'Zebra Region' }
const OTHER_REGION = { id: 'region-aardvark', code: 'dra', displayName: 'Aardvark Region' }

const resp = (
  axis: string,
  label: string,
  region: RegionalDriversResp['region'] = SCREEN_REGION,
  width: RegionalDriversResp['width'] = 'region',
): RegionalDriversResp => ({
  axis,
  width,
  region,
  headlineUsd: 10,
  rows: [{ key: 'k', label, usd: 10, sharePct: 1, spendClass: 'indicative' }],
  ...(axis === 'teammate' ? { concentration: computeConcentration([10]) } : {}),
})

const trendFor = (
  region: RegionalTrendResp['region'],
  usd: number,
  width: RegionalTrendResp['width'] = 'region',
): RegionalTrendResp => ({
  width,
  region,
  window: { from: '2026-07-01', to: '2026-07-31' },
  windowDays: 31,
  series: [{ day: '2026-07-02', key: 'claude-code', value: usd }],
  chargeSeries: [{ day: '2026-07-02', chargeUsd: 6 }],
  chargeLanes: [{ day: '2026-07-02', lane: 'claude', chargeUsd: 6 }],
  usageWeeklyLanes: [],
})
const ZEBRA_TREND_USD = 20
const AARDVARK_TREND_USD = 77

const behaviourFor = (
  region: BehaviourReport['region'],
  frontierUsd: number,
  width: BehaviourReport['width'] = 'region',
): BehaviourReport => {
  const window = { from: '2026-07-01', to: '2026-07-31' }
  return {
    window,
    width,
    region,
    exposure: {
      window,
      bandOrder: ['frontier'],
      providers: [
        {
          provider: 'anthropic',
          kind: 'banded',
          availability: 'present',
          unit: 'tokens',
          bandedSpendUsd: frontierUsd,
          unbandedSpendUsd: 0,
          unbandedNote: null,
          totalConsumption: null,
          bands: [],
          cells: [],
        },
      ],
    } as unknown as BehaviourReport['exposure'],
    perDeveloper: {
      window,
      points: [],
      deltas: null,
      deltaDays: 30,
    },
  }
}
const ZEBRA_FRONTIER_USD = 31
const AARDVARK_FRONTIER_USD = 92

const ON = SCREEN_REGION.id

describe('which request serves the switchable drivers table', () => {
  it('the teammate axis is served by the concentration card’s request', () => {
    expect(tableSharesTeammateCut(TEAMMATE_AXIS)).toBe(true)
    const picked = driversForAxis(TEAMMATE_AXIS, ON, resp('teammate', 'stale own'), resp('teammate', 'Zoe'))
    expect(picked?.rows[0]?.label).toBe('Zoe')
  })

  it.each(['project', 'model', 'practice', 'surface'])(
    'the %s axis is served by the table’s own request',
    (axis) => {
      expect(tableSharesTeammateCut(axis)).toBe(false)
      const picked = driversForAxis(axis, ON, resp(axis, 'Project Zebra'), resp('teammate', 'Zoe'))
      expect(picked?.rows[0]?.label).toBe('Project Zebra')
    },
  )

  it('a payload is rendered only under its OWN axis’ heading, in both directions', () => {
    expect(driversForAxis(TEAMMATE_AXIS, ON, resp('project', 'Project Zebra'), null)).toBeNull()
    expect(driversForAxis(TEAMMATE_AXIS, ON, null, resp('project', 'Project Zebra'))).toBeNull()
    expect(driversForAxis('project', ON, resp('teammate', 'Zoe'), null)).toBeNull()
    expect(driversForAxis('project', ON, resp('model', 'Sonnet'), resp('teammate', 'Zoe'))).toBeNull()
  })

  it('a missing response is null, not undefined — the View’s prop is nullable', () => {
    expect(driversForAxis('project', ON, undefined, undefined)).toBeNull()
    expect(driversForAxis(TEAMMATE_AXIS, ON, undefined, undefined)).toBeNull()
  })
})

describe('a payload is rendered only under its OWN region’s heading', () => {
  it('the right axis from the WRONG region is not the answer on screen', () => {
    expect(driversForAxis('project', ON, resp('project', 'Aardvark project', OTHER_REGION), null)).toBeNull()
    expect(driversForAxis(TEAMMATE_AXIS, ON, null, resp('teammate', 'Ann', OTHER_REGION))).toBeNull()
    expect(
      driversForAxis('project', ON, resp('project', 'Project Zebra'), null)?.rows[0]?.label,
    ).toBe('Project Zebra')
  })

  it('renders nothing while the header names no region at all', () => {
    expect(driversForAxis('project', null, resp('project', 'Project Zebra'), null)).toBeNull()
    expect(driversForAxis('project', undefined, resp('project', 'Project Zebra'), null)).toBeNull()
  })

  it('matches on region ID, not the display name two regions can share', () => {
    const twin = { id: 'region-twin', code: 'drt', displayName: SCREEN_REGION.displayName }
    expect(driversForAxis('project', ON, resp('project', 'Twin project', twin), null)).toBeNull()
  })

  it('holds for the concentration card and the top-models bar, not just the table', () => {
    expect(teammateCutOnScreen(resp('teammate', 'Zoe'), ON)?.rows[0]?.label).toBe('Zoe')
    expect(teammateCutOnScreen(resp('teammate', 'Ann', OTHER_REGION), ON)).toBeNull()
    expect(teammateCutOnScreen(resp('project', 'Project Zebra'), ON)).toBeNull()

    expect(cutOnScreen(resp('model', 'Sonnet'), 'model', ON)?.rows[0]?.label).toBe('Sonnet')
    expect(cutOnScreen(resp('model', 'Sonnet', OTHER_REGION), 'model', ON)).toBeNull()
    expect(cutOnScreen(resp('teammate', 'Zoe'), 'model', ON)).toBeNull()
  })

  it('a whole-company payload never renders under a region heading, on ANY cut', () => {
    expect(driversForAxis('project', null, resp('project', 'Company-wide', null, 'all-regions'), null)).toBeNull()
    expect(driversForAxis(TEAMMATE_AXIS, null, null, resp('teammate', 'Everyone', null, 'all-regions'))).toBeNull()
    expect(teammateCutOnScreen(resp('teammate', 'Everyone', null, 'all-regions'), null)).toBeNull()
    expect(cutOnScreen(resp('model', 'Opus', null, 'all-regions'), 'model', null)).toBeNull()
    expect(trendOnScreen(trendFor(null, 999, 'all-regions'), null)).toBeNull()
    expect(behaviourOnScreen(behaviourFor(null, 999, 'all-regions'), null)).toBeNull()

    expect(driversForAxis('project', ON, resp('project', 'Project Zebra'), null)?.rows[0]?.label).toBe(
      'Project Zebra',
    )
    expect(trendOnScreen(trendFor(SCREEN_REGION, ZEBRA_TREND_USD), ON)?.series[0]?.value).toBe(
      ZEBRA_TREND_USD,
    )
  })

  it('holds for the BEHAVIOUR response — the region', () => {
    expect(
      behaviourOnScreen(behaviourFor(SCREEN_REGION, ZEBRA_FRONTIER_USD), ON)?.exposure,
    ).toBeDefined()
    expect(behaviourOnScreen(behaviourFor(OTHER_REGION, AARDVARK_FRONTIER_USD), ON)).toBeNull()
    expect(behaviourOnScreen(behaviourFor(SCREEN_REGION, ZEBRA_FRONTIER_USD), null)).toBeNull()
    expect(behaviourOnScreen(null, ON)).toBeNull()

    expect(behaviourOnScreen(behaviourFor(null, 999, 'all-regions'), null)).toBeNull()
  })

  it('holds for the trend response too — no axis to match, only the region', () => {
    expect(trendOnScreen(trendFor(SCREEN_REGION, ZEBRA_TREND_USD), ON)?.series[0]?.value).toBe(
      ZEBRA_TREND_USD,
    )
    expect(trendOnScreen(trendFor(OTHER_REGION, AARDVARK_TREND_USD), ON)).toBeNull()
    expect(trendOnScreen(trendFor(SCREEN_REGION, ZEBRA_TREND_USD), null)).toBeNull()
    expect(trendOnScreen(null, ON)).toBeNull()
  })
})

const viewRenders = vi.hoisted(() => [] as Record<string, unknown>[])

vi.mock('../../../app/components/reporting/ScopeRegionalView.vue', () => ({
  default: defineComponent({
    name: 'ScopeRegionalViewMock',
    inheritAttrs: false,
    setup(_props, { attrs }) {
      return () => {
        viewRenders.push({ ...attrs })
        return createEl('div', { 'data-testid': 'regional-view-mock' })
      }
    },
  }),
}))

const { default: ScopeRegional } = await import('../../../app/components/reporting/ScopeRegional.vue')

interface FakeRequest {
  data: Ref<unknown>
  pending: Ref<boolean>
  status: ComputedRef<string>
  error: Ref<unknown>
  execute: () => Promise<void>
}

interface Harness {
  byKey: Map<string, FakeRequest>
  declared: { key: string; url: string; axis?: string }[]
  executedAxes: string[]
  dollarFetchUrls: string[]
  routerReplaces: unknown[]
  setAxis: (axis: string) => Promise<void>
  view: () => Record<string, unknown>
}

let harness: Harness

function lastRender(): Record<string, unknown> {
  const r = viewRenders[viewRenders.length - 1]
  if (!r) throw new Error('ScopeRegionalView never rendered')
  return r
}

async function mountContainer(): Promise<Harness> {
  viewRenders.length = 0
  const byKey = new Map<string, FakeRequest>()
  const declared: { key: string; url: string; axis?: string }[] = []
  const executedAxes: string[] = []
  const dollarFetchUrls: string[] = []
  const routerReplaces: unknown[] = []

  const useFetchStub = (url: string, opts: Record<string, unknown>) => {
    const key = String(opts.key)
    const queryOf = () => (unref(opts.query) ?? {}) as Record<string, string>
    let entry = byKey.get(key)
    if (!entry) {
      const pending = ref(false)
      const error = ref<unknown>(null)
      entry = {
        data: ref(null),
        pending,
        status: computed(() => (pending.value ? 'pending' : error.value ? 'error' : 'success')),
        error,
        execute: () => {
          executedAxes.push(queryOf().axis ?? '')
          return Promise.resolve()
        },
      }
      byKey.set(key, entry)
    }
    declared.push({ key, url, axis: queryOf().axis })
    return entry
  }

  const route = reactive({ query: {} as Record<string, string> })
  stubServerClock()
  vi.stubGlobal('useSession', () => ({ session: ref({ role: 'manager' }) }))
  vi.stubGlobal('useFetch', useFetchStub)
  vi.stubGlobal('useRoute', () => route)
  vi.stubGlobal('useRouter', () => ({
    replace: (to: { query?: Record<string, string | undefined> }) => {
      routerReplaces.push(to)
      route.query = Object.fromEntries(Object.entries(to.query ?? {}).filter(([, v]) => v !== undefined)) as Record<string, string>
    },
  }))
  vi.stubGlobal('$fetch', async (url: string) => {
    dollarFetchUrls.push(url)
    if (url.includes('across-regions')) return { rows: [{ key: OTHER_REGION.id, usd: 99 }] }
    return { kpis: { genuineUsd: 0 } }
  })

  mount(ScopeRegional)
  await flushPromises()

  return {
    byKey,
    declared,
    executedAxes,
    dollarFetchUrls,
    routerReplaces,
    async setAxis(axis: string) {
      const emit = lastRender()['onUpdate:driversAxis'] as (v: string) => void
      emit(axis)
      await nextTick()
      await flushPromises()
    },
    view: lastRender,
  }
}

const REPORT = {
  meta: { month: '2026-07', asOfDate: null },
  region: SCREEN_REGION,
  regionOptions: [SCREEN_REGION, OTHER_REGION],
  kpis: { genuineUsd: 100 },
}

const REPORT_OTHER = { ...REPORT, region: OTHER_REGION }

async function set<T>(r: Ref<T>, v: T): Promise<void> {
  r.value = v
  await nextTick()
  await flushPromises()
}

async function landReport(report: unknown = REPORT): Promise<void> {
  await set(harness.byKey.get('reports-regional')!.data, report)
}

beforeEach(async () => {
  harness = await mountContainer()
})

afterEach(() => vi.unstubAllGlobals())

describe('the Regional container issues no request it throws away', () => {
  it('requests the table’s own cut on every axis EXCEPT teammate', async () => {
    expect(harness.executedAxes).toEqual(['project'])

    await harness.setAxis(TEAMMATE_AXIS)
    expect(harness.executedAxes).toEqual(['project'])

    await harness.setAxis('surface')
    expect(harness.executedAxes).toEqual(['project', 'surface'])
    await harness.setAxis('practice')
    expect(harness.executedAxes).toEqual(['project', 'surface', 'practice'])
    await harness.setAxis('project-type')
    expect(harness.executedAxes).toEqual(['project', 'surface', 'practice', 'project-type'])
    await harness.setAxis('activity')
    expect(harness.executedAxes).toEqual(['project', 'surface', 'practice', 'project-type', 'activity'])

    await harness.setAxis(TEAMMATE_AXIS)
    expect(harness.executedAxes).toEqual(['project', 'surface', 'practice', 'project-type', 'activity'])
  })

  it('still asks three DISTINCT drivers cuts — the collapse is not a deletion', async () => {
    const driverCuts = harness.declared.filter((d) => d.url.endsWith('/reports/region/drivers'))
    expect(new Set(driverCuts.map((d) => d.key)).size).toBe(3)
    expect(new Set(driverCuts.map((d) => d.axis))).toEqual(new Set(['project', 'model', 'teammate']))
  })

  it('never asks an across-regions endpoint to second-guess the default region', async () => {
    //
    await landReport()
    await harness.setAxis(TEAMMATE_AXIS)
    await harness.setAxis('project')
    const urls = [...harness.declared.map((d) => d.url), ...harness.dollarFetchUrls]
    expect(urls.length).toBeGreaterThan(0)
    expect(urls.filter((u) => u.includes('across-regions'))).toEqual([])
  })

  it('never patches a region of its own into the URL', async () => {
    //
    await landReport()
    expect(harness.routerReplaces).toEqual([])
  })
})

describe('the table reads the request that is actually serving it', () => {
  it('renders the concentration card’s rows under the teammate heading', async () => {
    await landReport()
    await set(harness.byKey.get('reports-regional-drivers')!.data, resp('project', 'Project Zebra'))
    await set(harness.byKey.get('reports-regional-drivers-teammate')!.data, resp('teammate', 'Zoe'))

    await harness.setAxis(TEAMMATE_AXIS)
    expect((harness.view().drivers as RegionalDriversResp | null)?.rows[0]?.label).toBe('Zoe')

    await harness.setAxis('project')
    expect((harness.view().drivers as RegionalDriversResp | null)?.rows[0]?.label).toBe('Project Zebra')
  })

  it('renders NOTHING rather than a payload from another axis', async () => {
    await landReport()
    await harness.setAxis('project')
    await set(harness.byKey.get('reports-regional-drivers')!.data, resp('teammate', 'Zoe'))
    expect(harness.view().drivers).toBeNull()
  })

  it('surfaces the table’s error ONLY on the axes its request serves', async () => {
    const own = harness.byKey.get('reports-regional-drivers')!
    const stale = new Error('the project cut failed, three axes ago')

    await harness.setAxis(TEAMMATE_AXIS)
    await set(own.error, stale)
    expect(harness.view().error).toBeUndefined()

    await harness.setAxis('project')
    expect(harness.view().error).toBe(stale)
  })

  it('marks a refetch from the pending flag of the request serving the table', async () => {
    const own = harness.byKey.get('reports-regional-drivers')!
    const cut = harness.byKey.get('reports-regional-drivers-teammate')!

    await landReport()
    await set(cut.pending, true)
    await set(cut.pending, false)

    await harness.setAxis(TEAMMATE_AXIS)
    await set(own.pending, true)
    expect(harness.view().refetching).toBe(false)

    await harness.setAxis('project')
    expect(harness.view().refetching).toBe(true)
  })
})

describe('the drivers table, the concentration card, top models and the trend render only the region the header names', () => {
  it('a lagging cross-region payload reaches NEITHER the table, the concentration card, top models NOR the trend', async () => {
    await landReport()
    await set(harness.byKey.get('reports-regional-drivers')!.data, resp('project', 'Project Zebra'))
    await set(harness.byKey.get('reports-regional-drivers-teammate')!.data, resp('teammate', 'Zoe'))
    await set(harness.byKey.get('reports-regional-drivers-model')!.data, resp('model', 'Sonnet'))
    await set(harness.byKey.get('reports-regional-trend')!.data, trendFor(SCREEN_REGION, ZEBRA_TREND_USD))

    expect((harness.view().drivers as RegionalDriversResp | null)?.rows[0]?.label).toBe('Project Zebra')
    expect(harness.view().concentration).not.toBeNull()
    expect((harness.view()['model-drivers'] as RegionalDriversResp | null)?.rows[0]?.label).toBe('Sonnet')
    expect((harness.view().trend as RegionalTrendResp | null)?.series[0]?.value).toBe(ZEBRA_TREND_USD)

    await landReport(REPORT_OTHER)
    expect(harness.view().drivers).toBeNull()
    expect(harness.view().concentration).toBeNull()
    expect(harness.view()['model-drivers']).toBeNull()
    expect(harness.view().trend).toBeNull()

    await set(harness.byKey.get('reports-regional-drivers')!.data, resp('project', 'Project Aardvark', OTHER_REGION))
    await set(harness.byKey.get('reports-regional-drivers-teammate')!.data, resp('teammate', 'Ann', OTHER_REGION))
    await set(harness.byKey.get('reports-regional-drivers-model')!.data, resp('model', 'Opus', OTHER_REGION))
    await set(harness.byKey.get('reports-regional-trend')!.data, trendFor(OTHER_REGION, AARDVARK_TREND_USD))
    expect((harness.view().drivers as RegionalDriversResp | null)?.rows[0]?.label).toBe('Project Aardvark')
    expect(harness.view().concentration).not.toBeNull()
    expect((harness.view()['model-drivers'] as RegionalDriversResp | null)?.rows[0]?.label).toBe('Opus')
    expect((harness.view().trend as RegionalTrendResp | null)?.series[0]?.value).toBe(
      AARDVARK_TREND_USD,
    )
  })

  it('a CACHED whole-company payload never draws under a region heading', async () => {
    await landReport()
    await set(harness.byKey.get('reports-regional-drivers')!.data, resp('project', 'Project Zebra'))
    await set(harness.byKey.get('reports-regional-drivers-model')!.data, resp('model', 'Sonnet'))
    await set(harness.byKey.get('reports-regional-trend')!.data, trendFor(SCREEN_REGION, ZEBRA_TREND_USD))
    expect(harness.view().drivers).not.toBeNull()
    expect(harness.view()['model-drivers']).not.toBeNull()
    expect(harness.view().trend).not.toBeNull()

    await set(
      harness.byKey.get('reports-regional-drivers')!.data,
      resp('project', 'Company-wide project', null, 'all-regions'),
    )
    await set(
      harness.byKey.get('reports-regional-drivers-model')!.data,
      resp('model', 'Company-wide Opus', null, 'all-regions'),
    )
    await set(harness.byKey.get('reports-regional-trend')!.data, trendFor(null, 999, 'all-regions'))
    expect(harness.view().drivers).toBeNull()
    expect(harness.view()['model-drivers']).toBeNull()
    expect(harness.view().trend).toBeNull()
  })
})

describe('the behaviour request is read on all three of its refs', () => {
  it('a behaviour request still in flight marks the screen provisional', async () => {
    const behaviourReq = harness.byKey.get('reports-regional-behaviour')!

    await landReport()
    await set(behaviourReq.pending, true)
    await set(behaviourReq.pending, false)
    expect(harness.view().refetching).toBe(false)

    await set(behaviourReq.pending, true)
    expect(harness.view().refetching).toBe(true)
  })

  it('a failed behaviour request reaches the error banner', async () => {
    const boom = new Error('behaviour blew up')
    await landReport()
    expect(harness.view().error).toBeUndefined()
    await set(harness.byKey.get('reports-regional-behaviour')!.error, boom)
    expect(harness.view().error).toBe(boom)
  })

  it('a lagging cross-region behaviour payload does not reach the view', async () => {
    await landReport()
    await set(
      harness.byKey.get('reports-regional-behaviour')!.data,
      behaviourFor(SCREEN_REGION, ZEBRA_FRONTIER_USD),
    )
    expect(harness.view().behaviour).not.toBeNull()

    await landReport(REPORT_OTHER)
    expect(harness.view().behaviour).toBeNull()

    await set(
      harness.byKey.get('reports-regional-behaviour')!.data,
      behaviourFor(OTHER_REGION, AARDVARK_FRONTIER_USD),
    )
    expect(harness.view().behaviour).not.toBeNull()
    expect(
      (harness.view().behaviour as BehaviourReport).exposure.providers[0]!.bandedSpendUsd,
    ).toBe(AARDVARK_FRONTIER_USD)
  })
})
