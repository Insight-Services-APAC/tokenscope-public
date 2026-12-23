// @vitest-environment happy-dom
import { describe, it, expect, vi, afterEach } from 'vitest'
import { ref, watch } from 'vue'
import { mount, flushPromises, type VueWrapper } from '@vue/test-utils'
import AdminDataTable from '../../../app/components/admin/AdminDataTable.vue'
import RateCardsPage from '../../../app/pages/admin/rate-cards.vue'

const REGION = '9a1e0000-0000-4000-8000-00000000000a'
const CURRENT = '9a1e0000-0000-4000-8000-0000000000d1'
const RETIRED = '9a1e0000-0000-4000-8000-0000000000d2'
const NOW = '2026-12-22T10:00:00.000Z'
const GROUP = 'anthropic:claude-code'

const card = (id: string, version: number, retired_at: string | null, over: Record<string, unknown> = {}) => ({
  id,
  scope_key: 'anthropic:claude-code',
  region_id: null,
  region_code: null,
  cou_id: null,
  cou_name: null,
  cou_code: null,
  effective: '["2026-01-01 00:00:00+00","2099-01-01 00:00:00+00")',
  effective_from: '2026-01-01T00:00:00.000Z',
  effective_to: '2099-01-01T00:00:00.000Z',
  basis: 'list',
  provenance: {},
  version,
  retired_at,
  line_count: 40,
  ...over,
})

const STUBS = {
  UiPageHead: { template: '<div><slot name="actions" /></div>' },
  UiButton: { template: '<button type="button" v-bind="$attrs"><slot /></button>' },
  UiCard: { template: '<div><slot /></div>' },
  UiFetchErrorBanner: { template: '<div />' },
  UiAuxFetchError: { template: '<span />' },
  AdminPageSkeleton: { template: '<div />' },
  AdminDataTable: {
    props: ['rows', 'columns'],
    template: '<table><tbody><template v-for="(row, i) in rows" :key="i"><slot name="row" :row="row" :index="i" /></template></tbody></table>',
  },
  AdminResultToast: { props: ['toast'], template: '<div data-testid="toast-stub">{{ toast?.kind }}: {{ toast?.message }}</div>' },
  M365PriceCard: { template: '<div />' },
  UiBadge: { template: '<span><slot /></span>' },
  RateCardPreview: { template: '<div />' },
  RateCardLines: {
    props: ['cardId', 'caption'],
    emits: ['replaced', 'decided'],
    data: () => ({ newVersion: RETIRED }),
    template: '<div :data-testid="`lines-stub-${cardId}`" @click="$emit(`replaced`, newVersion)" @dblclick="$emit(`decided`)">{{ caption }}</div>',
  },
}

let list = ref<{ now: string; rate_cards: unknown[] } | null>(null)
let refreshed: () => void = () => {}

function mountPage(cards: unknown[] = [card(CURRENT, 2, null), card(RETIRED, 1, '2026-06-01 00:00:00+00')], stubs: Record<string, unknown> = STUBS): VueWrapper {
  list = ref({ now: NOW, rate_cards: cards })
  refreshed = () => {}
  vi.stubGlobal('definePageMeta', () => {})
  vi.stubGlobal('watch', watch)
  vi.stubGlobal('useSession', () => ({ session: ref({ role: 'platform-admin', regionId: REGION, teammateId: 'x' }) }))
  vi.stubGlobal('useLazyFetch', (url: string) => ({
    data: String(url).endsWith('/rate-cards') ? list : ref(null),
    error: ref(null),
    refresh: vi.fn(async () => refreshed()),
  }))
  vi.stubGlobal('useResultToast', () => ({ toast: ref(null), flashToast: vi.fn(), dismissToast: vi.fn() }))
  vi.stubGlobal('apiErrorDetail', (_e: unknown, fallback: string) => fallback)
  vi.stubGlobal('$fetch', vi.fn())
  return mount(RateCardsPage, { global: { stubs: stubs as typeof STUBS }, attachTo: document.body })
}

afterEach(() => {
  vi.unstubAllGlobals()
  document.body.innerHTML = ''
})

describe('rate card lines on Admin > Rate cards', () => {
  it('opens and closes one card at a time from a button that says what it controls', async () => {
    const w = mountPage()
    await flushPromises()
    const toggle = w.get(`[data-testid="rate-card-lines-toggle-${CURRENT}"]`)
    expect(toggle.element.tagName).toBe('BUTTON')
    expect(toggle.text().replace(/\s+/g, ' ')).toBe('40 lines of Claude Code for all regions, version 2')
    expect(toggle.attributes('aria-expanded')).toBe('false')
    const panelId = toggle.attributes('aria-controls')!
    expect(document.getElementById(panelId)).not.toBeNull()
    expect(w.find(`[data-testid="lines-stub-${CURRENT}"]`).exists()).toBe(false)

    await toggle.trigger('click')
    expect(toggle.attributes('aria-expanded')).toBe('true')
    const panel = w.get(`#${panelId}`)
    expect(panel.get('td').attributes('colspan')).toBe('7')
    expect(panel.get(`[data-testid="lines-stub-${CURRENT}"]`).text()).toBe('Lines of Claude Code for all regions, version 2')
    expect(w.find(`[data-testid="lines-stub-${RETIRED}"]`).exists()).toBe(false)

    await toggle.trigger('click')
    expect(toggle.attributes('aria-expanded')).toBe('false')
    expect(w.find(`[data-testid="lines-stub-${CURRENT}"]`).exists()).toBe(false)
  })

  it("opens a retired card's lines the same way, so priced history can be checked", async () => {
    const w = mountPage()
    await flushPromises()
    await w.get(`[data-testid="rate-card-earlier-${GROUP}"]`).trigger('click')
    await w.get(`[data-testid="rate-card-lines-toggle-${RETIRED}"]`).trigger('click')
    expect(w.get(`[data-testid="lines-stub-${RETIRED}"]`).text()).toBe('Lines of Claude Code for all regions, version 1')
    expect(w.find(`[data-testid="rate-card-retire-${RETIRED}"]`).exists()).toBe(false)
  })

  it('moves the open panel to the new version after a held price is accepted, and says so', async () => {
    const w = mountPage()
    await flushPromises()
    await w.get(`[data-testid="rate-card-lines-toggle-${CURRENT}"]`).trigger('click')
    await w.get(`[data-testid="lines-stub-${CURRENT}"]`).trigger('click')
    await flushPromises()
    expect(w.find(`[data-testid="lines-stub-${CURRENT}"]`).exists()).toBe(false)
    expect(w.find(`[data-testid="lines-stub-${RETIRED}"]`).exists()).toBe(true)
    expect(w.get('[data-testid="toast-stub"]').text()).toBe('ok: Price accepted. It is on a new version of the card, from today (UTC).')
  })

  it('reads a version whose period is over as Ended, not Active', async () => {
    const past = { ...card(RETIRED, 1, null), effective_to: '2026-06-01T00:00:00.000Z' }
    const w = mountPage([card(CURRENT, 2, null), past])
    await flushPromises()
    await w.get(`[data-testid="rate-card-earlier-${GROUP}"]`).trigger('click')
    const row = w.get(`[data-testid="rate-card-lines-toggle-${RETIRED}"]`).element.closest('tr')!
    expect(row.textContent).toMatch(/ended/i)
    expect(row.textContent).not.toMatch(/active/i)
  })
})

const uuid = (n: number) => `9a1e0000-0000-4000-8000-${String(n).padStart(12, '0')}`
const words = (w: VueWrapper, testid: string) => w.get(`[data-testid="${testid}"]`).text().replace(/\s+/g, ' ')
const listed = (w: VueWrapper) => w.findAll('[data-testid^="rate-card-row-"]').map((r) => r.attributes('data-testid')!.replace('rate-card-row-', ''))

describe('earlier versions on Admin > Rate cards', () => {
  const ended = (n: number) => card(uuid(n), n, null, { effective_to: '2026-06-01T00:00:00.000Z' })
  const FUTURE = '9a1e0000-0000-4000-8000-0000000000d3'
  const future = card(FUTURE, 20, null, { effective_from: '2027-01-01T00:00:00.000Z' })

  it('lists the cards in force and starting later, and the ended and retired ones only when asked', async () => {
    const past = [...Array.from({ length: 11 }, (_, i) => ended(i + 1)), card(RETIRED, 12, '2026-06-01 00:00:00+00')]
    const w = mountPage([future, card(CURRENT, 19, null), ...past])
    await flushPromises()
    expect(listed(w)).toEqual([FUTURE, CURRENT])
    const toggle = w.get(`[data-testid="rate-card-earlier-${GROUP}"]`)
    expect(toggle.element.tagName).toBe('BUTTON')
    expect(toggle.text()).toBe('Show 12 earlier versions of Claude Code')
    expect(toggle.attributes('aria-expanded')).toBe('false')
    expect(document.getElementById(toggle.attributes('aria-controls')!)).not.toBeNull()

    await toggle.trigger('click')
    expect(listed(w)).toHaveLength(14)
    expect(toggle.text()).toBe('Hide earlier versions of Claude Code')
    expect(toggle.attributes('aria-expanded')).toBe('true')

    await w.get(`[data-testid="rate-card-lines-toggle-${RETIRED}"]`).trigger('click')
    await w.get(`[data-testid="rate-card-lines-toggle-${CURRENT}"]`).trigger('click')
    await toggle.trigger('click')
    expect(listed(w)).toEqual([FUTURE, CURRENT])
    expect(w.find(`[data-testid="lines-stub-${CURRENT}"]`).exists()).toBe(true)
  })

  it('says 1 earlier version, and nothing when there is none', async () => {
    const one = mountPage([card(CURRENT, 2, null), ended(1)])
    await flushPromises()
    expect(words(one, `rate-card-earlier-${GROUP}`)).toBe('Show 1 earlier version of Claude Code')
    const none = mountPage([card(CURRENT, 2, null)])
    await flushPromises()
    expect(none.find(`[data-testid="rate-card-earlier-${GROUP}"]`).exists()).toBe(false)
  })

  it('says so when a tool has only earlier versions', async () => {
    const w = mountPage([ended(1)])
    await flushPromises()
    expect(w.text()).toContain('No card in force or starting later.')
    await w.get(`[data-testid="rate-card-earlier-${GROUP}"]`).trigger('click')
    expect(listed(w)).toEqual([uuid(1)])
    expect(w.text()).not.toContain('No card in force or starting later.')
  })

  it("reads a card's status against the server's time, not this device's", async () => {
    const w = mountPage([card(CURRENT, 1, null, { effective_from: '2026-12-22T09:59:59.000Z', effective_to: '2026-12-22T10:00:01.000Z' })])
    await flushPromises()
    expect(w.get(`[data-testid="rate-card-row-${CURRENT}"]`).text()).toMatch(/current/i)
  })
})

describe('prices that need a look on Admin > Rate cards', () => {
  it("says how many beside the card's lines button, and opens the same lines", async () => {
    const w = mountPage([card(CURRENT, 2, null, { held_count: 1 }), card(uuid(1), 1, null, { scope_key: 'openai:codex', held_count: 3 })])
    await flushPromises()
    expect(words(w, `rate-card-held-${uuid(1)}`)).toBe('3 prices need a look on Codex for all regions, version 1')
    const look = w.get(`[data-testid="rate-card-held-${CURRENT}"]`)
    const lines = w.get(`[data-testid="rate-card-lines-toggle-${CURRENT}"]`)
    expect(look.element.tagName).toBe('BUTTON')
    expect(look.element.closest('td')).toBe(lines.element.closest('td'))
    expect(look.text()).toBe('1 price needs a look on Claude Code for all regions, version 2')
    expect(look.attributes('aria-controls')).toBe(lines.attributes('aria-controls'))
    expect(look.attributes('aria-expanded')).toBe('false')
    await look.trigger('click')
    expect(look.attributes('aria-expanded')).toBe('true')
    expect(w.find(`[data-testid="lines-stub-${CURRENT}"]`).exists()).toBe(true)
  })

  it('says nothing for a count of none, or for a person the server sends no count', async () => {
    const w = mountPage([card(CURRENT, 2, null, { held_count: 0 }), card(uuid(1), 1, null, { scope_key: 'openai:codex' })])
    await flushPromises()
    expect(listed(w)).toHaveLength(2)
    expect(w.find('[data-testid^="rate-card-held-"]').exists()).toBe(false)
  })

  it('reads the count again after a decision, and keeps the open lines when their card has since ended', async () => {
    const w = mountPage([card(CURRENT, 2, null, { held_count: 2 })], { ...STUBS, AdminDataTable })
    await flushPromises()
    await w.get(`[data-testid="rate-card-held-${CURRENT}"]`).trigger('click')
    const panel = w.get(`[data-testid="lines-stub-${CURRENT}"]`).element
    refreshed = () => {
      const old = card(CURRENT, 2, null, { effective_to: '2026-12-22T00:00:00.000Z', held_count: 0 })
      list.value = { now: NOW, rate_cards: [card(uuid(3), 3, null, { held_count: 1 }), old] }
    }
    await w.get(`[data-testid="lines-stub-${CURRENT}"]`).trigger('dblclick')
    await flushPromises()
    expect(listed(w)).toEqual([uuid(3), CURRENT])
    expect(w.get(`[data-testid="lines-stub-${CURRENT}"]`).element).toBe(panel)
    expect(w.find(`[data-testid="rate-card-held-${CURRENT}"]`).exists()).toBe(false)
    expect(w.get(`[data-testid="rate-card-held-${uuid(3)}"]`).text()).toContain('1 price needs a look')
    expect(w.find(`[data-testid="rate-card-earlier-${GROUP}"]`).exists()).toBe(false)
  })
})
