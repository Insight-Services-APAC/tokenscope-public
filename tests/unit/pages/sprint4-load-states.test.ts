// @vitest-environment happy-dom
import { describe, it, expect, vi, afterEach } from 'vitest'
import { defineComponent, ref } from 'vue'
import { mount, flushPromises, enableAutoUnmount } from '@vue/test-utils'
import AllocationPage from '../../../app/pages/allocations/[id].vue'
import PlaybookPage from '../../../app/pages/usage/playbook.vue'

const ALLOC_ID = '9a1e0000-0000-4000-8000-0000000000d1'
const NOT_FOUND = { statusCode: 404, data: { statusMessage: 'Allocation not found' }, message: '[GET] 404' }
const FORBIDDEN = { statusCode: 403, data: { statusMessage: 'Forbidden' }, message: '[GET] 403 Forbidden' }
const BAD_REQUEST = { statusCode: 400, data: { data: { detail: 'The id is not a budget.' } } }
const SERVER_ERROR = { statusCode: 500, data: null, message: '[GET] 500 Internal Server Error' }
const NETWORK = new TypeError('Failed to fetch')

const PASS = { template: '<div><slot /><slot name="actions" /></div>' }
const STUBS = {
  UiPageHead: PASS,
  UiCard: PASS,
  UiEyebrow: PASS,
  UiBreadcrumb: true,
  UiBadge: { template: '<span><slot /></span>' },
  UiButton: { template: '<button type="button"><slot /></button>' },
  AllocatorModeToggle: true,
  DevChipPicker: true,
  TopupLog: true,
  ConsumptionCard: { name: 'ConsumptionCard', props: ['totalUsd'], template: '<div data-testid="card-total">{{ totalUsd }}</div>' },
  NuxtLink: { props: ['to'], template: '<a :href="to"><slot /></a>' },
}

function stubCommon() {
  vi.stubGlobal('useRoute', () => ({ params: { id: ALLOC_ID }, query: {} }))
  vi.stubGlobal('useSession', () => ({
    session: ref({ teammateId: '9a1e0000-0000-4000-8000-0000000000c1', role: 'developer', regionId: 'r' }),
    ensure: async () => {},
  }))
  vi.stubGlobal('definePageMeta', () => {})
  vi.stubGlobal('useDebouncedSearch', () => ({ query: ref(''), results: ref([]), loading: ref(false), error: ref(null), run: vi.fn(), clear: vi.fn() }))
}

function stubFetch(answer: { data?: unknown; error?: unknown; pending?: boolean }) {
  const refresh = vi.fn()
  let first = true
  vi.stubGlobal('useFetch', (_url: unknown, opts?: { default?: () => unknown }) => {
    const mine = first
    first = false
    const fallback = opts?.default ? opts.default() : null
    const pending = ref(mine ? (answer.pending ?? false) : false)
    if (mine) refresh.mockImplementation(() => { pending.value = true })
    return {
      data: ref(mine ? (answer.data ?? fallback) : fallback),
      error: ref(mine ? (answer.error ?? null) : null),
      pending,
      refresh: mine ? refresh : vi.fn(),
    }
  })
  return refresh
}

async function mountPage(page: unknown) {
  const Parent = defineComponent({ components: { Page: page as never }, template: '<Suspense><Page /></Suspense>' })
  const w = mount(Parent, { global: { stubs: STUBS } })
  await flushPromises()
  return w
}

enableAutoUnmount(afterEach)
afterEach(() => {
  vi.unstubAllGlobals()
})

describe('/allocations/{id}: not found, refused and failed are different answers', () => {
  it('a 404 is "Budget not found"', async () => {
    stubCommon()
    stubFetch({ error: NOT_FOUND })
    const w = await mountPage(AllocationPage)
    expect(w.find('[data-testid="alloc-not-found"]').text()).toContain('Budget not found.')
    expect(w.find('[data-testid="alloc-refused"]').exists()).toBe(false)
    expect(w.find('[data-testid="alloc-failed"]').exists()).toBe(false)
  })

  it('a 403 says the reader has no access, never "not found"', async () => {
    stubCommon()
    stubFetch({ error: FORBIDDEN })
    const w = await mountPage(AllocationPage)
    expect(w.find('[data-testid="alloc-refused"]').text()).toContain("You don't have access to this budget.")
    expect(w.text()).not.toContain('Budget not found')
  })

  it('another refusal quotes the server\'s reason', async () => {
    stubCommon()
    stubFetch({ error: BAD_REQUEST })
    const w = await mountPage(AllocationPage)
    expect(w.find('[data-testid="alloc-refused"]').text()).toContain('Reason given: The id is not a budget.')
    expect(w.text()).not.toContain('Budget not found')
  })

  it.each([['a 5xx', SERVER_ERROR], ['no answer', NETWORK]])('%s is an error with a working Retry', async (_name, err) => {
    stubCommon()
    const refresh = stubFetch({ error: err })
    const w = await mountPage(AllocationPage)
    expect(w.find('[data-testid="alloc-failed"]').text()).toContain("This budget didn't load.")
    expect(w.text()).not.toContain('Budget not found')
    await w.find('[data-testid="alloc-retry"]').trigger('click')
    expect(refresh).toHaveBeenCalled()
    expect(w.text()).toContain('Loading budget')
    expect(w.find('[data-testid="alloc-failed"]').exists()).toBe(false)
  })
})

describe('/allocations/{id}: a budget whose amount was changed since', () => {
  const NEXT = '9a1e0000-0000-4000-8000-0000000000d2'
  const detail = (over: Record<string, unknown>) => ({
    focused: {
      id: ALLOC_ID, scope_type: 'project', scope_id: '9a1e0000-0000-4000-8000-0000000000e1', budget_usd: '1000.00',
      effective: '[2026-07-01,2026-12-01)', effective_from: '2026-07-01T00:00:00Z', effective_to: '2026-12-01T00:00:00Z',
      allocation_kind: 'baseline', allocation_mode: 'shared_pool', source: 'manual', is_pinned: false,
      project_id: null, project_code: 'FALCON', project_display_name: 'Project Falcon',
      region_code: 'apac', cou_code: 'cto', cou_display_name: 'CTO Office',
    },
    siblings: [
      { id: 's1', budget_usd: '100.00', effective: '', allocation_kind: 'top-up' },
      { id: 's2', budget_usd: '150.00', effective: '', allocation_kind: 'top-up' },
    ],
    devs: [], topups: [], per_dev_caps: [], audit: [], pool_total_usd: 1000, topup_warn_usd: 1000,
    ...over,
  })

  it('leads the reader of the earlier row to the latest one, naming its month', async () => {
    stubCommon()
    stubFetch({ data: detail({ continued_by: { id: NEXT, from_day: '2026-12-01' }, month_budget_usd: 1650 }) })
    const w = await mountPage(AllocationPage)
    expect(w.find('[data-testid="alloc-carried-on"]').text()).toContain('from Dec 2026')
    expect(w.find('[data-testid="alloc-carried-on-link"]').attributes('href')).toBe(`/allocations/${NEXT}`)
    expect(w.find('[data-testid="alloc-amount-from"]').exists()).toBe(false)
    expect(w.find('[data-testid="card-total"]').text()).toBe('1650')
  })

  it('says nothing on a budget no other row carries on, and with no budget this month the edited one stands in', async () => {
    stubCommon()
    stubFetch({ data: detail({ continued_by: null, month_budget_usd: null, siblings: [] }) })
    const w = await mountPage(AllocationPage)
    expect(w.find('[data-testid="alloc-carried-on"]').exists()).toBe(false)
    expect(w.find('[data-testid="card-total"]').text()).toBe('1000')
  })
})

describe('/allocations/{id}: the month a new amount starts is promised only where the server applies it', () => {
  const page = async (from: string, to: string) => {
    stubCommon()
    const focused = {
      id: ALLOC_ID, scope_type: 'project', scope_id: '9a1e0000-0000-4000-8000-0000000000e1', budget_usd: '1000.00',
      effective: '', effective_from: from, effective_to: to, allocation_kind: 'baseline', allocation_mode: 'shared_pool',
      source: 'manual', is_pinned: false, project_id: null, project_code: 'FALCON', project_display_name: 'Project Falcon',
      region_code: 'apac', cou_code: 'cto', cou_display_name: 'CTO Office',
    }
    const answer = { focused, siblings: [], devs: [], topups: [], per_dev_caps: [], audit: [], pool_total_usd: 1000, topup_warn_usd: 1000, continued_by: null, month_budget_usd: null }
    vi.stubGlobal('useFetch', (url: unknown, opts?: { default?: () => unknown }) => ({
      data: ref(url === '/api/v1/clock' ? { today: '2026-12-10' } : String(typeof url === 'function' ? url() : url).includes('/allocations/') ? answer : (opts?.default?.() ?? null)),
      error: ref(null), pending: ref(false), refresh: vi.fn(), execute: vi.fn(),
    }))
    return await mountPage(AllocationPage)
  }
  const shown = (w: Awaited<ReturnType<typeof page>>) => w.find('[data-testid="alloc-amount-from"]').exists()

  it('a running budget names this month, also when From is moved into it; a later From or an end by the month start promises nothing', async () => {
    const w = await page('2026-07-01T00:00:00Z', '2027-06-01T00:00:00Z')
    expect(w.find('[data-testid="alloc-amount-from"]').text()).toContain('from Dec 2026')
    const [from, to] = w.findAll('input[type="date"]')
    await from!.setValue('2026-12-01')
    expect(shown(w)).toBe(true)
    await from!.setValue('2027-01-01')
    expect(shown(w)).toBe(false)
    await from!.setValue('2026-07-01')
    await to!.setValue('2026-12-01')
    expect(shown(w)).toBe(false)
  })

  it('a budget that ended before this month, or starts in it, promises nothing', async () => {
    expect(shown(await page('2026-03-01T00:00:00Z', '2026-06-01T00:00:00Z'))).toBe(false)
    expect(shown(await page('2026-12-01T00:00:00Z', '2027-06-01T00:00:00Z'))).toBe(false)
  })

  it('a budget from this month names it once From is moved back, as the months before keep the old amount', async () => {
    const w = await page('2026-12-01T00:00:00Z', '2027-06-01T00:00:00Z')
    await w.findAll('input[type="date"]')[0]!.setValue('2026-10-01')
    expect(w.find('[data-testid="alloc-amount-from"]').text()).toContain('from Dec 2026')
  })
})

describe('/allocations/{id}: a Retry that succeeds loads the consumption too', () => {
  it('starts the consumption read once the project id arrives', async () => {
    stubCommon()
    vi.stubGlobal('$fetch', vi.fn(async () => ({})))
    const PROJECT = '9a1e0000-0000-4000-8000-0000000000e1'
    const detail = {
      focused: {
        id: ALLOC_ID, scope_type: 'project', scope_id: PROJECT, budget_usd: '100.00',
        effective: '[2026-11-01,)', effective_from: '2026-11-01T00:00:00Z', effective_to: null,
        allocation_kind: 'baseline', allocation_mode: 'shared_pool', source: 'manual', is_pinned: false,
        project_id: PROJECT, project_code: 'FALCON', project_display_name: 'Project Falcon',
        region_code: 'apac', cou_code: 'cto', cou_display_name: 'CTO Office',
      },
      siblings: [], devs: [], topups: [], per_dev_caps: [], audit: [],
    }
    const alloc = { data: ref<unknown>(null), error: ref<unknown>(SERVER_ERROR), pending: ref(false) }
    const consumptionExecute = vi.fn(async () => {})
    let call = 0
    vi.stubGlobal('useFetch', (_url: unknown, opts?: { default?: () => unknown }) => {
      call++
      if (call === 1) {
        return {
          ...alloc,
          refresh: vi.fn(async () => {
            alloc.data.value = detail
            alloc.error.value = null
          }),
        }
      }
      return {
        data: ref(opts?.default ? opts.default() : null),
        error: ref(null),
        pending: ref(false),
        refresh: vi.fn(),
        execute: call === 2 ? consumptionExecute : vi.fn(),
      }
    })
    const w = await mountPage(AllocationPage)
    expect(w.find('[data-testid="alloc-failed"]').exists()).toBe(true)
    expect(consumptionExecute).not.toHaveBeenCalled()
    await w.find('[data-testid="alloc-retry"]').trigger('click')
    await flushPromises()
    expect(w.find('[data-testid="alloc-failed"]').exists()).toBe(false)
    expect(consumptionExecute).toHaveBeenCalledTimes(1)
  })
})

describe('/allocations/{id}: the spend card never shows $0.00 for an unknown figure', () => {
  const PROJECT = '9a1e0000-0000-4000-8000-0000000000e2'
  const detail = {
    focused: {
      id: ALLOC_ID, scope_type: 'project', scope_id: PROJECT, budget_usd: '100.00',
      effective: '[2026-11-01,)', effective_from: '2026-11-01T00:00:00Z', effective_to: null,
      allocation_kind: 'baseline', allocation_mode: 'shared_pool', source: 'manual', is_pinned: false,
      project_id: PROJECT, project_code: 'FALCON', project_display_name: 'Project Falcon',
      region_code: 'apac', cou_code: 'cto', cou_display_name: 'CTO Office',
    },
    siblings: [], devs: [], topups: [], per_dev_caps: [], audit: [],
  }

  function stubSpend(spend: { error?: unknown; pending?: boolean }) {
    const execute = vi.fn(async () => {})
    let call = 0
    vi.stubGlobal('useFetch', (_url: unknown, opts?: { default?: () => unknown }) => {
      call++
      if (call === 1) {
        return { data: ref(detail), error: ref(null), pending: ref(false), refresh: vi.fn(), execute: vi.fn() }
      }
      return {
        data: ref(opts?.default ? opts.default() : null),
        error: ref(call === 2 ? spend.error ?? null : null),
        pending: ref(call === 2 ? spend.pending ?? false : false),
        refresh: vi.fn(),
        execute: call === 2 ? execute : vi.fn(),
      }
    })
    return execute
  }

  it.each([
    ['a 5xx', SERVER_ERROR],
    ['no answer', NETWORK],
  ])('%s: says the spend did not load, with Try again, and no figure', async (_label, err) => {
    stubCommon()
    vi.stubGlobal('$fetch', vi.fn(async () => ({})))
    const execute = stubSpend({ error: err })
    const w = await mountPage(AllocationPage)
    const failed = w.find('[data-testid="consumption-failed"]')
    expect(failed.text()).toContain("This project's spend didn't load.")
    expect(failed.attributes('role')).toBe('alert')
    expect(w.findComponent({ name: 'ConsumptionCard' }).exists()).toBe(false)
    await w.find('[data-testid="consumption-retry"]').trigger('click')
    expect(execute).toHaveBeenCalledTimes(1)
  })

  it('while loading: a status line, and no figure', async () => {
    stubCommon()
    vi.stubGlobal('$fetch', vi.fn(async () => ({})))
    stubSpend({ pending: true })
    const w = await mountPage(AllocationPage)
    expect(w.find('[data-testid="consumption-loading"] [role="status"]').text()).toContain("Loading this project's spend")
    expect(w.findComponent({ name: 'ConsumptionCard' }).exists()).toBe(false)
  })

  it('a retry in flight reads as loading, even with the last error still set', async () => {
    stubCommon()
    vi.stubGlobal('$fetch', vi.fn(async () => ({})))
    stubSpend({ error: SERVER_ERROR, pending: true })
    const w = await mountPage(AllocationPage)
    expect(w.find('[data-testid="consumption-loading"]').exists()).toBe(true)
    expect(w.find('[data-testid="consumption-failed"]').exists()).toBe(false)
  })

  it('a refusal says the server refused, with its reason, not that it did not answer', async () => {
    stubCommon()
    vi.stubGlobal('$fetch', vi.fn(async () => ({})))
    stubSpend({ error: BAD_REQUEST })
    const w = await mountPage(AllocationPage)
    const refused = w.find('[data-testid="consumption-refused"]')
    expect(refused.text()).toContain("The server refused to show this project's spend.")
    expect(refused.text()).toContain('Reason given: The id is not a budget.')
    expect(w.find('[data-testid="consumption-failed"]').exists()).toBe(false)
    expect(w.findComponent({ name: 'ConsumptionCard' }).exists()).toBe(false)
  })

  it('once loaded: the figure, and neither line', async () => {
    stubCommon()
    vi.stubGlobal('$fetch', vi.fn(async () => ({})))
    stubSpend({})
    const w = await mountPage(AllocationPage)
    expect(w.findComponent({ name: 'ConsumptionCard' }).exists()).toBe(true)
    expect(w.find('[data-testid="consumption-failed"]').exists()).toBe(false)
    expect(w.find('[data-testid="consumption-loading"]').exists()).toBe(false)
  })
})

describe('/usage/playbook: the 28-day check has three answers', () => {
  const INSIGHTS = { insights: [{ related_levers: ['R1'] }] }

  it('while checking: one status line and no badge', async () => {
    stubCommon()
    stubFetch({ data: null, pending: true })
    const w = await mountPage(PlaybookPage)
    expect(w.findAll('[data-testid="playbook-checking"]')).toHaveLength(1)
    expect(w.find('[data-testid="playbook-checking"]').attributes('role')).toBe('status')
    expect(w.find('[data-testid="observed-R1"]').exists()).toBe(false)
    expect(w.find('[data-testid="lever-R1"]').exists()).toBe(true)
  })

  it('failed: an error line with a working Retry, and no "observed" badge even with stale data', async () => {
    stubCommon()
    const refresh = stubFetch({ data: INSIGHTS, error: SERVER_ERROR })
    const w = await mountPage(PlaybookPage)
    expect(w.find('[data-testid="playbook-check-error"]').text()).toContain("We couldn't check your last 28 days")
    expect(w.find('[data-testid="playbook-check-error"]').attributes('role')).toBe('alert')
    expect(w.find('[data-testid^="observed-"]').exists()).toBe(false)
    expect(w.find('[data-testid="lever-R1"]').exists()).toBe(true)
    await w.find('[data-testid="playbook-check-retry"]').trigger('click')
    expect(refresh).toHaveBeenCalled()
    expect(w.find('[data-testid="playbook-checking"]').exists()).toBe(true)
    expect(w.find('[data-testid="playbook-check-error"]').exists()).toBe(false)
  })

  it('landed: the badges, and neither the status line nor the error', async () => {
    stubCommon()
    stubFetch({ data: INSIGHTS })
    const w = await mountPage(PlaybookPage)
    expect(w.find('[data-testid="observed-R1"]').text()).toBe('observed in your usage')
    expect(w.find('[data-testid="playbook-checking"]').exists()).toBe(false)
    expect(w.find('[data-testid="playbook-check-error"]').exists()).toBe(false)
  })
})

describe('/usage/playbook: levers in order of your own dollars', () => {
  const ids = (w: Awaited<ReturnType<typeof mountPage>>) =>
    w.findAll('[data-testid^="lever-"]').map((c) => c.attributes('data-testid')!.slice('lever-'.length))

  it('levers with a figure come first, largest first, each with the same figure as its insight', async () => {
    stubCommon()
    stubFetch({ data: { insights: [
      { related_levers: ['R6'], estimated_monthly_savings_usd: '12.00' },
      { related_levers: ['R9'], estimated_monthly_savings_usd: '40.50' },
      { related_levers: ['R7'], estimated_monthly_savings_usd: null },
    ] } })
    const w = await mountPage(PlaybookPage)
    expect(ids(w)).toEqual(['R9', 'R6', 'R1', 'R2', 'R3', 'R4', 'R5', 'R7', 'R8'])
    expect(w.get('[data-testid="worth-R9"]').text()).toBe('~$40.50/mo in your usage')
    expect(w.get('[data-testid="worth-R6"]').text()).toBe('~$12.00/mo in your usage')
    expect(w.find('[data-testid="worth-R7"]').exists()).toBe(false)
    expect(w.find('[data-testid="observed-R7"]').exists()).toBe(true)
  })

  it('a lever named by two insights shows the larger figure, the one My usage shows, not a sum', async () => {
    stubCommon()
    stubFetch({ data: { insights: [
      { related_levers: ['R2'], estimated_monthly_savings_usd: '30.00' },
      { related_levers: ['R2', 'R6'], estimated_monthly_savings_usd: '20.00' },
    ] } })
    const w = await mountPage(PlaybookPage)
    expect(w.get('[data-testid="worth-R2"]').text()).toBe('~$30.00/mo in your usage')
    expect(w.get('[data-testid="worth-R6"]').text()).toBe('~$20.00/mo in your usage')
  })

  it('with no figures, or while checking, the playbook keeps its own order', async () => {
    stubCommon()
    stubFetch({ data: { insights: [] } })
    expect(ids(await mountPage(PlaybookPage))).toEqual(['R1', 'R2', 'R3', 'R4', 'R5', 'R6', 'R7', 'R8', 'R9'])
    stubCommon()
    stubFetch({ data: { insights: [{ related_levers: ['R9'], estimated_monthly_savings_usd: '40.50' }] }, pending: true })
    expect(ids(await mountPage(PlaybookPage))[0]).toBe('R1')
  })

  it('R9 covers subagents on a cheaper model', async () => {
    stubCommon()
    stubFetch({ data: { insights: [] } })
    expect((await mountPage(PlaybookPage)).get('[data-testid="lever-R9"]').text()).toContain('Subagents on a cheaper model')
  })
})
