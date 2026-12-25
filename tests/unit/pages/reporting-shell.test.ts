// @vitest-environment happy-dom
import { describe, it, expect, vi, afterEach } from 'vitest'
import { defineComponent, ref } from 'vue'
import { mount, flushPromises } from '@vue/test-utils'
import { stubServerClock } from '../../helpers/server-clock'
import ReportingIndex from '../../../app/pages/reporting/index.vue'

interface Meta {
  scopes: string[]
  defaultScope: string | null
  monthFloors: { usage: string | null; bill: string | null; reconciliation: string | null; overall: string }
  copilotMode: 'pool-utilisation' | 'chargeback'
  aiBudget?: { audience: 'all' | 'owner' | null; canSetBudgets: boolean } | null
}

const makeMeta = (over: Partial<Meta> = {}): Meta => ({
  scopes: [],
  defaultScope: null,
  monthFloors: { usage: null, bill: null, reconciliation: null, overall: '2026-05' },
  copilotMode: 'pool-utilisation',
  ...over,
})

let hasTeam = false
const SCOPE_STUBS = {
  UiPageHead: true,
  UiFetchErrorBanner: true,
  UiTabs: true,
  UiEmptyState: true,
  ReportingScopeAiBudget: { props: ['audience', 'canSetBudgets'], template: '<div data-testid="scope-ai-budget-stub" :data-audience="audience" :data-can-set="canSetBudgets" />' },
  ReportingScopeRegion: { template: '<div data-testid="scope-region-stub" />' },
  ReportingLineCard: { props: ['endpoint', 'title'], emits: ['team'], mounted() { (this as unknown as { $emit: (e: string, v: boolean) => void }).$emit('team', hasTeam) }, template: '<div data-testid="team-card-stub" :data-endpoint="endpoint">{{ title }}</div>' },
  ReportingScopeCostCentre: { template: '<div data-testid="scope-cost-centre-stub" />' },
  ReportingScopeFinance: { template: '<div data-testid="scope-finance-stub" />' },
}

async function mountShell(meta: Meta) {
  vi.stubGlobal('useFetch', () => ({ data: ref(meta), error: ref(null) }))
  stubServerClock()
  vi.stubGlobal('useReportState', (init: { scope?: string } = {}) => ({
    scope: ref(init.scope ?? 'region'),
    month: ref<string | null>(null),
    from: ref<string | null>(null),
    to: ref<string | null>(null),
    region: ref<string | null>(null),
    ou: ref<string | null>(null),
    cc: ref<string | null>(null),
    patch: vi.fn(),
  }))
  const Parent = defineComponent({
    components: { ReportingIndex },
    template: '<Suspense><ReportingIndex /></Suspense>',
  })
  const w = mount(Parent, { global: { stubs: SCOPE_STUBS } })
  await flushPromises()
  return w
}

afterEach(() => vi.unstubAllGlobals())

describe('/reporting shell — an incomplete payload is not a refusal', () => {
  async function mountRaw(payload: unknown) {
    vi.stubGlobal('useFetch', () => ({ data: ref(payload), error: ref(null) }))
    stubServerClock()
    vi.stubGlobal('useReportState', (init: { scope?: string } = {}) => ({
      scope: ref(init.scope ?? 'region'),
      month: ref<string | null>(null),
      from: ref<string | null>(null),
      to: ref<string | null>(null),
      region: ref<string | null>(null),
      ou: ref<string | null>(null),
      cc: ref<string | null>(null),
      patch: vi.fn(),
    }))
    const Parent = defineComponent({
      components: { ReportingIndex },
      template: '<Suspense><ReportingIndex /></Suspense>',
    })
    const w = mount(Parent, { global: { stubs: SCOPE_STUBS } })
    await flushPromises()
    return w
  }

  for (const [name, payload] of [
    ['the shared-key collision: a truthy empty object', {}],
    ['a payload missing scopes entirely', { defaultScope: null }],
    ['scopes present but not an array', { scopes: null }],
  ] as const) {
    it(`does NOT render the refusal for ${name}`, async () => {
      const w = await mountRaw(payload)
      expect(
        w.find('[data-testid="reporting-no-scopes"]').exists(),
        'only a real empty array may say "no access"',
      ).toBe(false)
    })
  }

  it('still renders the refusal for a genuine empty array', async () => {
    const w = await mountRaw(makeMeta({ scopes: [] }))
    expect(w.find('[data-testid="reporting-no-scopes"]').exists()).toBe(true)
  })
})

const anyScopeMounted = (w: Awaited<ReturnType<typeof mountShell>>) =>
  ['ai-budget', 'region', 'cost-centre', 'finance'].some((s) => w.find(`[data-testid="scope-${s}-stub"]`).exists())

describe('/reporting shell — region is not a global default', () => {
  async function mountCapturing(meta: Meta, tabStub: object) {
    const inits: Array<Record<string, unknown>> = []
    const patch = vi.fn()
    vi.stubGlobal('useFetch', () => ({ data: ref(meta), error: ref(null) }))
    stubServerClock()
    vi.stubGlobal('useReportState', (init: { scope?: string } = {}) => {
      inits.push(init as Record<string, unknown>)
      return {
        scope: ref(init.scope ?? 'region'),
        month: ref<string | null>(null),
        from: ref<string | null>(null),
        to: ref<string | null>(null),
        region: ref<string | null>(null),
        ou: ref<string | null>(null),
        cc: ref<string | null>(null),
        patch,
      }
    })
    const Parent = defineComponent({
      components: { ReportingIndex },
      template: '<Suspense><ReportingIndex /></Suspense>',
    })
    const w = mount(Parent, { global: { stubs: { ...SCOPE_STUBS, UiTabs: tabStub } } })
    await flushPromises()
    return { w, inits, patch }
  }

  it('does NOT seed a region default', async () => {
    const { inits } = await mountCapturing(
      makeMeta({ scopes: ['region', 'finance'], defaultScope: 'region' }),
      true,
    )
    const shellInit = inits[0] ?? {}
    expect(shellInit.region).toBeUndefined()
    expect('region' in shellInit).toBe(false)
  })

  it('drops region/ou/cc/axis AND the period (month + from/to) when switching scope so Finance never inherits them', async () => {
    const UiTabsStub = defineComponent({
      props: ['modelValue', 'tabs'],
      emits: ['update:modelValue'],
      template: `<button @click="$emit('update:modelValue', 'finance')" />`,
    })
    const { w, patch } = await mountCapturing(
      makeMeta({ scopes: ['region', 'finance'], defaultScope: 'region' }),
      UiTabsStub,
    )
    await w.find('[data-testid="reporting-scope-tabs"]').trigger('click')
    expect(patch).toHaveBeenCalledWith({
      scope: 'finance',
      region: null,
      ou: null,
      cc: null,
      axis: null,
      month: null,
      from: null,
      to: null,
    })
    const arg = patch.mock.calls[0]![0] as Record<string, unknown>
    expect(arg.month).toBeNull()
    expect(arg.from).toBeNull()
    expect(arg.to).toBeNull()
  })
})

describe('/reporting shell — zero granted scopes (L3)', () => {
  it('renders the no-scopes empty-state and mounts NO scope component', async () => {
    const w = await mountShell(makeMeta({ scopes: [], defaultScope: null }))
    expect(w.find('[data-testid="reporting-no-scopes"]').exists()).toBe(true)
    expect(anyScopeMounted(w)).toBe(false)
    expect(w.find('[data-testid="reporting-scope-tabs"]').exists()).toBe(false)
  })

  it('with a granted scope, it renders that scope and NOT the empty-state (gate does not over-fire)', async () => {
    const w = await mountShell(makeMeta({ scopes: ['region'], defaultScope: 'region' }))
    expect(w.find('[data-testid="reporting-no-scopes"]').exists()).toBe(false)
    expect(w.find('[data-testid="scope-region-stub"]').exists()).toBe(true)
  })
})

describe('/reporting shell — the AI budget tab', () => {
  it('mounts the AI budget scope with the audience and the set-budgets right the server named', async () => {
    const w = await mountShell(
      makeMeta({ scopes: ['ai-budget', 'region'], defaultScope: 'ai-budget', aiBudget: { audience: 'owner', canSetBudgets: true } }),
    )
    const stub = w.get('[data-testid="scope-ai-budget-stub"]')
    expect(stub.attributes('data-audience')).toBe('owner')
    expect(stub.attributes('data-can-set')).toBe('true')
    expect(w.find('[data-testid="scope-region-stub"]').exists()).toBe(false)
  })

  it('does not mount it when the server did not grant it (switch off)', async () => {
    const w = await mountShell(makeMeta({ scopes: ['region'], defaultScope: 'region', aiBudget: null }))
    expect(w.find('[data-testid="scope-ai-budget-stub"]').exists()).toBe(false)
  })
})

describe('/reporting shell — someone with people under them', () => {
  it('shows "My team" first, and no refusal when it is all they have', async () => {
    hasTeam = true
    try {
      const w = await mountShell(makeMeta({ scopes: [], defaultScope: null }))
      expect(w.find('[data-testid="team-card-stub"]').exists()).toBe(true)
      expect(w.find('[data-testid="reporting-no-scopes"]').exists()).toBe(false)
      const full = await mountShell(makeMeta({ scopes: ['region'], defaultScope: 'region' }))
      const html = full.html()
      expect(html.indexOf('team-card-stub')).toBeLessThan(html.indexOf('scope-region-stub'))
    } finally {
      hasTeam = false
    }
  })
})
