// @vitest-environment happy-dom
import { describe, it, expect, vi } from 'vitest'
import { ref } from 'vue'
import { mount } from '@vue/test-utils'
import FinanceTrust from '../../../app/components/reporting/finance/FinanceTrust.vue'
import type { FinanceTrust as Trust } from '../../../shared/reports/finance-trust'

const TRUST: Trust = {
  headline: 'TokenScope explains 94% of what the providers billed in November 2026. The gap is GitHub Copilot: $2,100 not matched to a person.',
  explainedPct: 94,
  nothingMissing: false,
  rows: [
    { source: 'anthropic', label: 'Claude Code and Anthropic', preview: false, countedUpTo: 'yesterday', delayNote: null, explained: '100%', missing: null, action: null },
    {
      source: 'github',
      label: 'GitHub Copilot',
      preview: false,
      countedUpTo: '2 days ago',
      delayNote: null,
      explained: '94%',
      missing: '$2,100 from 9 Copilot accounts with no person.',
      action: { label: 'Match them', href: '/admin/reconciliation?tab=providers&unresolved=x' },
    },
    { source: 'm365-credits', label: 'Microsoft 365 Copilot credits', preview: true, countedUpTo: '2 days ago', delayNote: "Microsoft's delay", explained: '100% of credits, priced by you', missing: null, action: null },
  ],
  givingBack: { text: 'Project cost can be pulled.', adminNote: null, systemAccess: { label: 'Set up the project cost feed', href: '/admin/system-access' } },
}

function mountWith(state: { data?: Trust | null; pending?: boolean; error?: unknown }) {
  const execute = vi.fn()
  vi.stubGlobal('useFetch', () => ({
    data: ref(state.data ?? null),
    pending: ref(state.pending ?? false),
    error: ref(state.error ?? null),
    execute,
  }))
  const w = mount(FinanceTrust, {
    props: { query: { month: '2026-11' }, enabled: true },
    global: { stubs: { NuxtLink: { props: ['to'], template: '<a :href="to"><slot /></a>' }, PreviewBadge: { template: '<span data-testid="preview" />' } } },
  })
  return { w, execute }
}

describe('FinanceTrust', () => {
  it('asks for the figures once the window is known', () => {
    expect(mountWith({ pending: true }).execute).toHaveBeenCalledTimes(1)
  })

  it('shows the loading line while nothing has arrived', () => {
    const { w } = mountWith({ pending: true })
    expect(w.find('[data-testid="finance-trust-loading"]').exists()).toBe(true)
    expect(w.find('[data-testid="finance-trust-table"]').exists()).toBe(false)
  })

  it('shows the error banner with a retry when the read fails', () => {
    const { w } = mountWith({ error: new Error('boom') })
    expect(w.find('[data-testid="fetch-error-banner"]').exists()).toBe(true)
  })

  it('shows the server sentence, one row per source and the preview mark on Microsoft', () => {
    const { w } = mountWith({ data: TRUST })
    expect(w.get('[data-testid="finance-trust-headline"]').text()).toBe(TRUST.headline)
    expect(w.findAll('tbody tr')).toHaveLength(3)
    expect(w.get('[data-testid="finance-trust-row-m365-credits"]').find('[data-testid="preview"]').exists()).toBe(true)
    expect(w.get('[data-testid="finance-trust-row-m365-credits"]').text()).toContain("Microsoft's delay")
    expect(w.get('[data-testid="finance-trust-row-anthropic"]').text()).toContain('Nothing to do')
  })

  it('links Match them and the feed setup only when the server sent them,', () => {
    const { w } = mountWith({ data: TRUST })
    expect(w.get('[data-testid="finance-trust-action-github"]').attributes('href')).toBe('/admin/reconciliation?tab=providers&unresolved=x')
    expect(w.get('[data-testid="finance-trust-system-access"]').attributes('href')).toBe('/admin/system-access')
  })

  it('draws no admin link for a finance reader', () => {
    const readerView: Trust = {
      ...TRUST,
      rows: TRUST.rows.map((r) => ({ ...r, action: null })),
      givingBack: { ...TRUST.givingBack, systemAccess: null, adminNote: 'An admin can set up the project cost feed under Admin, System access.' },
    }
    const { w } = mountWith({ data: readerView })
    expect(w.find('[data-testid="finance-trust-action-github"]').exists()).toBe(false)
    expect(w.find('[data-testid="finance-trust-system-access"]').exists()).toBe(false)
    expect(w.get('[data-testid="finance-trust-admin-note"]').text()).toContain('An admin can set up')
  })
})
