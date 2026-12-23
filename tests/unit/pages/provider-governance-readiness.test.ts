// @vitest-environment happy-dom
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { ref } from 'vue'
import { mount, flushPromises } from '@vue/test-utils'
import ProviderGovernancePage from '../../../app/pages/admin/policies/provider-governance.vue'

const CHECKS = [
  { id: 'days-settled', ok: true, title: 'Every day of the month is settled', detail: null, link: { href: '/reporting?scope=finance&month=2026-11', text: 'See the month on Finance' } },
  { id: 'anthropic-bill', ok: true, title: 'The Anthropic bill for the month has arrived', detail: null, link: { href: '/admin/reconciliation?tab=providers', text: 'Open Providers and reconciliation' } },
  { id: 'copilot-bill', ok: false, title: 'No Copilot bill yet', detail: 'Recording now writes Copilot down as pending.', link: { href: '/admin/reconciliation?tab=providers', text: 'Open Providers and reconciliation' } },
  { id: 'unmatched-spend', ok: false, title: '$11.34 is not charged to a Business Unit', detail: null, link: { href: '/reporting?scope=finance&month=2026-11', text: 'See the unmatched spend' } },
  { id: 'placement', ok: true, title: 'No placement is waiting for a decision', detail: null, link: { href: '/admin/org-setup', text: 'Open Org setup' } },
]

type Mode = 'ok' | 'error' | 'loading'
let mode: Mode = 'ok'
let delta: unknown = null

function fakeAsyncData(key: string, _handler: () => Promise<unknown>, options: { default?: () => unknown } = {}) {
  const isReadiness = key === 'provider-governance-readiness'
  const data = ref<unknown>(
    isReadiness
      ? mode === 'ok'
        ? { month: '2026-11', checks: CHECKS }
        : null
      : options.default
        ? options.default()
        : null,
  )
  const error = ref<unknown>(isReadiness && mode === 'error' ? new Error('boom') : null)
  if (!isReadiness) data.value = { delta }
  return {
    data,
    error,
    pending: ref(isReadiness && mode === 'loading'),
    status: ref('idle'),
    refresh: vi.fn(async () => {}),
    execute: vi.fn(async () => {}),
    clear: () => {},
  }
}

function fakeLazyFetch(_url: string, options: { default?: () => unknown } = {}) {
  return {
    data: ref<unknown>(options.default ? options.default() : null),
    error: ref<unknown>(null),
    pending: ref(false),
    status: ref('idle'),
    refresh: vi.fn(async () => {}),
    execute: vi.fn(async () => {}),
    clear: () => {},
  }
}

const passThrough = (tag: string) => ({ template: `<div data-stub="${tag}"><slot /></div>` })
const STUBS = {
  UiPageHead: passThrough('page-head'),
  UiCard: passThrough('card'),
  UiEyebrow: passThrough('eyebrow'),
  UiBadge: passThrough('badge'),
  UiButton: { inheritAttrs: true, template: '<button type="button"><slot /></button>' },
  UiFetchErrorBanner: { props: ['error', 'label'], template: '<div v-if="error" />' },
  AdminPageSkeleton: { template: '<div />' },
  NuxtLink: { props: ['to'], template: '<a :href="to"><slot /></a>' },
}

async function mountPage() {
  vi.stubGlobal('definePageMeta', () => {})
  vi.stubGlobal('useSession', () => ({ session: ref({ role: 'platform-admin' }), ensure: async () => {} }))
  vi.stubGlobal('useLazyFetch', fakeLazyFetch)
  vi.stubGlobal('useLazyAsyncData', fakeAsyncData)
  vi.stubGlobal('$fetch', () => new Promise(() => {}))
  const w = mount(ProviderGovernancePage, { global: { stubs: STUBS } })
  await flushPromises()
  return w
}

beforeEach(() => {
  mode = 'ok'
  delta = null
  vi.useFakeTimers({ toFake: ['Date'] })
  vi.setSystemTime(new Date('2026-12-08T10:00:00Z'))
})
afterEach(() => {
  vi.useRealTimers()
  vi.unstubAllGlobals()
})

describe('a recorded month OpenAI gave no price for part of', () => {
  it('says at least, or Unknown, and names no difference', async () => {
    delta = {
      periodMonth: '2026-11-01', closedAt: '2026-12-02T00:00:00Z', snapshotVersion: 2, incomparableReason: null, chargeableUnchanged: false, attributedMoved: false,
      snapshot: { attributedUsd: 20, chargeableUsd: null, chargeableIncomplete: true, exemptUsd: 0 },
      current: { attributedUsd: 20, chargeableUsd: 24, chargeableIncomplete: true, exemptUsd: 0 },
      deltaUsd: { attributed: 0, chargeable: null, exempt: 0 },
    }
    const text = (await mountPage()).get('[data-testid="period-delta"]').text().replace(/\s+/g, ' ')
    expect(text).toContain('chargeable Unknown')
    expect(text).toContain("chargeable now reads at least $24.00 (the difference isn't known, because OpenAI gave no price for some of it)")
  })
})

describe('Ready to record? panel', () => {
  it('names the month in the eyebrow and counts the passing checks', async () => {
    const w = await mountPage()
    expect(w.find('[data-testid="period-eyebrow"]').text()).toBe('Reporting snapshots · November 2026')
    expect(w.find('[data-testid="ready-to-record"]').text()).toContain('Ready to record?')
    expect(w.find('[data-testid="ready-summary"]').text()).toBe('3 of 5 checks pass.')
  })

  it('says each status in text, with the second line and the link', async () => {
    const w = await mountPage()
    const warn = w.find('[data-testid="ready-check-copilot-bill"]')
    expect(warn.attributes('data-ok')).toBe('false')
    expect(warn.text()).toContain('Needs attention:')
    expect(warn.text()).toContain('Recording now writes Copilot down as pending.')
    const ok = w.find('[data-testid="ready-check-days-settled"]')
    expect(ok.text()).toContain('Passes:')
    const link = w.find('[data-testid="ready-check-unmatched-spend"] a')
    expect(link.text()).toBe('See the unmatched spend')
    expect(link.attributes('href')).toBe('/reporting?scope=finance&month=2026-11')
  })

  it('keeps the button enabled whatever the checks say, and shows the advice line', async () => {
    const w = await mountPage()
    const button = w.find('[data-testid="close-period"]')
    expect(button.attributes('disabled')).toBeUndefined()
    expect(w.find('[data-testid="ready-advice"]').text()).toBe('The checks advise. They never stop you recording.')
  })

  it('shows a loading line while the checks are read', async () => {
    mode = 'loading'
    const w = await mountPage()
    expect(w.find('[data-testid="ready-loading"]').exists()).toBe(true)
    expect(w.find('[data-testid="ready-checks"]').exists()).toBe(false)
  })

  it('an error in the checks shows a message and never hides or disables the button', async () => {
    mode = 'error'
    const w = await mountPage()
    expect(w.find('[data-testid="ready-error"]').text()).toContain('You can still record the month')
    expect(w.find('[data-testid="ready-checks"]').exists()).toBe(false)
    expect(w.find('[data-testid="close-period"]').exists()).toBe(true)
    expect(w.find('[data-testid="close-period"]').attributes('disabled')).toBeUndefined()
  })
})
