// @vitest-environment happy-dom
import { describe, it, expect } from 'vitest'
import { mount } from '@vue/test-utils'
import SettlingStateChip from '../../../app/components/reporting/SettlingStateChip.vue'
import ProviderFreshnessBar from '../../../app/components/reporting/ProviderFreshnessBar.vue'
import ExportCsvButton from '../../../app/components/reporting/ExportCsvButton.vue'
import ReportEmpty from '../../../app/components/reporting/ReportEmpty.vue'
import ReportSkeleton from '../../../app/components/reporting/ReportSkeleton.vue'
import type { ProviderState } from '#shared/reports/types'

describe('SettlingStateChip', () => {
  it('renders the exact provisional copy for `settled` and NEVER "finalised"', () => {
    const w = mount(SettlingStateChip, { props: { state: 'settled' } })
    expect(w.text()).toContain('past settling horizon — provisional (no close run)')
    expect(w.text().toLowerCase()).not.toContain('finalised')
  })

  it('labels estimated / settling states without "finalised"', () => {
    const est = mount(SettlingStateChip, { props: { state: 'estimated' } })
    expect(est.text()).toContain('month in progress')
    const settling = mount(SettlingStateChip, {
      props: { state: 'settling', horizonDate: '2026-05-31', vendor: 'anthropic' },
    })
    expect(settling.text()).toContain('provisional until 31 May 2026')
    expect(settling.text()).toContain('Anthropic')
    for (const w of [est, settling]) expect(w.text().toLowerCase()).not.toContain('finalised')
  })

  it('writes a raw settlesAt instant as a UTC day, never the ISO string (#605)', () => {
    const w = mount(SettlingStateChip, { props: { state: 'settling', horizonDate: '2026-12-01T00:00:00.000Z' } })
    expect(w.text()).toContain('provisional until 1 Dec 2026')
    expect(w.text()).not.toContain('T00:00')
  })

  it('says only "provisional" when the settling date is not a real day', () => {
    const w = mount(SettlingStateChip, { props: { state: 'settling', horizonDate: '2026-02-31' } })
    expect(w.text()).toContain('provisional')
    expect(w.text()).not.toContain('until')
  })
})

describe('ProviderFreshnessBar', () => {
  const providers: ProviderState[] = [
    { vendor: 'anthropic', state: 'settling', settlesAt: '2026-05-31', asOfDate: '2026-05-20', closeRun: false },
    { vendor: 'github', state: 'estimated', invoiceReconciled: false, closeRun: false },
  ]

  it('renders per-vendor provenance incl. the unreconciled-invoice honesty flag', () => {
    const w = mount(ProviderFreshnessBar, { props: { providers } })
    expect(w.text()).toContain('Anthropic')
    expect(w.text()).toContain('GitHub Copilot')
    expect(w.text()).toContain('as of 2026-05-20')
    expect(w.find('[data-testid="invoice-unreconciled"]').exists()).toBe(true)
    expect(w.text().toLowerCase()).not.toContain('finalised')
  })

  it('renders nothing when there is no provider data', () => {
    const w = mount(ProviderFreshnessBar, { props: { providers: [] } })
    expect(w.find('[data-testid="provider-freshness-bar"]').exists()).toBe(false)
  })
})

describe('ExportCsvButton', () => {
  it('labels the action "Export CSV" — never "Excel"', () => {
    const w = mount(ExportCsvButton, {
      props: {
        endpoint: '/api/v1/reports/export',
        params: { scope: 'finance', month: '2026-05' },
        filename: 'tokenscope-finance-2026-05.csv',
      },
    })
    expect(w.text()).toBe('Export CSV')
    expect(w.text().toLowerCase()).not.toContain('excel')
    expect(w.find('[data-testid="export-csv-button"]').attributes('title')).toContain(
      'tokenscope-finance-2026-05.csv',
    )
  })
})

describe('ReportEmpty / ReportSkeleton', () => {
  it('ReportEmpty renders a default headline', () => {
    const w = mount(ReportEmpty)
    expect(w.text()).toContain('Nothing to report for this month yet.')
  })

  it('ReportSkeleton announces a busy loading state to AT', () => {
    const w = mount(ReportSkeleton)
    const root = w.find('[data-testid="report-skeleton"]')
    expect(root.attributes('aria-busy')).toBe('true')
    expect(root.attributes('role')).toBe('status')
    expect(w.text()).toContain('Loading report…')
  })
})
