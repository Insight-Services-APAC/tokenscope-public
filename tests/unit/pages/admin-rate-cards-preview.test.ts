// @vitest-environment happy-dom
import { describe, it, expect, vi, afterEach } from 'vitest'
import { ref, watch } from 'vue'
import { mount, flushPromises, type VueWrapper } from '@vue/test-utils'
import RateCardsPage from '../../../app/pages/admin/rate-cards.vue'

const REGION = '9a1e0000-0000-4000-8000-00000000000a'

const STUBS = {
  UiPageHead: { template: '<div><slot name="actions" /></div>' },
  UiButton: { template: '<button type="button" v-bind="$attrs"><slot /></button>' },
  UiCard: { template: '<div><slot /></div>' },
  UiFetchErrorBanner: { template: '<div />' },
  UiAuxFetchError: { template: '<span />' },
  AdminPageSkeleton: { template: '<div />' },
  AdminDataTable: { template: '<div />' },
  AdminResultToast: { template: '<div />' },
  M365PriceCard: { template: '<div />' },
  UiBadge: { template: '<span><slot /></span>' },
  RateCardPreview: {
    props: ['preview', 'loading', 'error'],
    template: '<div data-testid="rc-preview-stub">{{ loading ? "loading" : "idle" }}|{{ preview ? preview.now_usd : "none" }}</div>',
  },
}

const response = (now: number) => ({ month: '2026-11', now_usd: now })
let pending: { body: { lines: { unit_cost_usd: string }[] }; resolve: (v: unknown) => void }[]

const UNIT_A = '9a1e0000-0000-4000-8000-0000000000b1'
const UNIT_B = '9a1e0000-0000-4000-8000-0000000000b2'
const UNIT_C = '9a1e0000-0000-4000-8000-0000000000b3'
const UNITS = [
  { id: UNIT_A, display_name: 'Delivery', code: 'apac-delivery', region_id: REGION },
  { id: UNIT_B, display_name: 'Delivery', code: 'apac-adv-delivery', region_id: REGION },
  { id: UNIT_C, display_name: 'Advisory', code: 'apac-advisory', region_id: REGION },
  { id: '9a1e0000-0000-4000-8000-0000000000b4', display_name: 'Elsewhere', code: 'emea-x', region_id: '9a1e0000-0000-4000-8000-00000000000b' },
]

function lazyData(url: string) {
  if (url.includes('business-units')) return { units: UNITS }
  if (url.includes('regions')) return { regions: [{ id: REGION, code: 'apac', display_name: 'APAC' }] }
  return { rate_cards: [] }
}

function mountPage(): VueWrapper {
  pending = []
  vi.stubGlobal('definePageMeta', () => {})
  vi.stubGlobal('watch', watch)
  vi.stubGlobal('useSession', () => ({ session: ref({ role: 'platform-admin', regionId: REGION, teammateId: 'x' }) }))
  vi.stubGlobal('useLazyFetch', (url: string) => ({
    data: ref(lazyData(String(url))),
    error: ref(null),
    refresh: vi.fn(async () => {}),
  }))
  vi.stubGlobal('useResultToast', () => ({ toast: ref(null), flashToast: vi.fn(), dismissToast: vi.fn() }))
  vi.stubGlobal('apiErrorDetail', (_e: unknown, fallback: string) => fallback)
  vi.stubGlobal(
    '$fetch',
    vi.fn((_url: string, opts: { body: { lines: { unit_cost_usd: string }[] } }) =>
      new Promise((resolve) => pending.push({ body: opts.body, resolve })),
    ),
  )
  return mount(RateCardsPage, { global: { stubs: STUBS }, attachTo: document.body })
}

afterEach(() => {
  vi.useRealTimers()
  vi.unstubAllGlobals()
  document.body.innerHTML = ''
})

describe('rate card Business Unit picker', () => {
  it("offers the chosen region's units, naming the code only where two share a name", async () => {
    const w = mountPage()
    await flushPromises()
    await w.get('[data-testid="rate-card-new"]').trigger('click')
    await flushPromises()
    await w.get('[data-testid="rc-region"]').setValue(REGION)
    await flushPromises()
    const options = w.get('[data-testid="rc-bu"]').findAll('option')
    expect(options.map((o) => [o.attributes('value'), o.text()])).toEqual([
      ['', 'Whole region'],
      [UNIT_A, 'Delivery (apac-delivery)'],
      [UNIT_B, 'Delivery (apac-adv-delivery)'],
      [UNIT_C, 'Advisory'],
    ])
  })
})

describe('rate card preview requests', () => {
  it('ignores a response for a draft that has since changed and keeps loading until the latest returns', async () => {
    vi.useFakeTimers()
    const w = mountPage()
    await flushPromises()
    await w.get('[data-testid="rate-card-new"]').trigger('click')
    await flushPromises()
    await w.get('[data-testid="rc-scope-key"]').setValue('acme:tool')
    await w.get('[data-testid="rc-from"]').setValue('2027-01-01')
    await w.get('[data-testid="rc-to"]').setValue('2027-02-01')
    await w.get('[data-testid="rc-line-unit-0"]').setValue('input')
    await w.get('[data-testid="rc-line-cost-0"]').setValue('3')
    await vi.advanceTimersByTimeAsync(500)
    expect(pending).toHaveLength(1)

    await w.get('[data-testid="rc-line-cost-0"]').setValue('4')
    pending[0]!.resolve(response(111))
    await flushPromises()
    const stub = w.get('[data-testid="rc-preview-stub"]')
    expect(stub.text()).toBe('loading|none')

    await vi.advanceTimersByTimeAsync(500)
    expect(pending).toHaveLength(2)
    expect(pending[1]!.body.lines[0]!.unit_cost_usd).toBe('4')
    pending[1]!.resolve(response(222))
    await flushPromises()
    expect(stub.text()).toBe('idle|222')
  })
})

async function filledDraft() {
  vi.useFakeTimers()
  const w = mountPage()
  await flushPromises()
  await w.get('[data-testid="rate-card-new"]').trigger('click')
  await flushPromises()
  await w.get('[data-testid="rc-scope-key"]').setValue('acme:tool')
  await w.get('[data-testid="rc-from"]').setValue('2027-01-01')
  await w.get('[data-testid="rc-line-unit-0"]').setValue('input')
  await w.get('[data-testid="rc-line-cost-0"]').setValue('3')
  return w
}

describe('rate card end date', () => {
  const submit = (w: VueWrapper) => w.get('[data-testid="rc-submit"]')
  const sent = () => (pending.at(-1)!.body as unknown as { effective: string }).effective

  it('is optional: a blank end previews and creates a card with no end', async () => {
    const w = await filledDraft()
    expect(w.text()).toContain('Effective to (optional')
    await vi.advanceTimersByTimeAsync(500)
    expect(sent()).toBe('[2027-01-01T00:00:00Z,)')
    await submit(w).trigger('click')
    expect(pending).toHaveLength(2)
    expect(sent()).toBe('[2027-01-01T00:00:00Z,)')
  })

  it('still refuses an end on or before the start', async () => {
    const w = await filledDraft()
    await w.get('[data-testid="rc-to"]').setValue('2027-01-01')
    expect(submit(w).attributes('disabled')).toBeDefined()
  })

  it('does not read a half-typed end date as no end', async () => {
    const w = await filledDraft()
    Object.defineProperty(w.get('[data-testid="rc-to"]').element, 'validity', { value: { badInput: true } })
    await submit(w).trigger('click')
    await flushPromises()
    expect(pending).toHaveLength(0)
    expect(w.get('[data-testid="rate-card-create-error"]').text()).toContain('clear it for no end date')
  })

  it('names the organisation-wide tier', async () => {
    const w = await filledDraft()
    expect(w.get('[data-testid="rc-region"] option').text()).toBe('All regions (organisation card)')
  })
})
