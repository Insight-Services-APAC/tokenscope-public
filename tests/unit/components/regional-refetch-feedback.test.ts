// @vitest-environment happy-dom
import { describe, it, expect } from 'vitest'
import { mount } from '@vue/test-utils'
import ScopeRegionalView from '../../../app/components/reporting/ScopeRegionalView.vue'
import { makeReport, regionalViewGlobal } from './helpers/regional-report-fixture'

const global = regionalViewGlobal


const base = {
  drivers: null,
  modelDrivers: null,
  concentration: null,
  trend: null,
  activeTrend: null,
  seasonality: null,
  momDeltaPct: null,
  driversAxis: 'project',
  exportParams: {},
  exportFilename: 'x.csv',
}

describe('refetch is visibly a refetch', () => {
  it('shows the skeleton on a FIRST load, when there is nothing to mislead with', () => {
    const w = mount(ScopeRegionalView, {
      props: { ...base, report: null, pending: true, refetching: false },
      global,
    })
    expect(w.find('[data-testid="regional-data"]').exists()).toBe(false)
    expect(w.find('[data-testid="regional-refetching"]').exists()).toBe(false)
  })

  it('marks the body provisional while a refetch is in flight over old figures', () => {
    const w = mount(ScopeRegionalView, {
      props: { ...base, report: makeReport(), pending: false, refetching: true },
      global,
    })
    const body = w.find('[data-testid="regional-data"]')
    expect(body.exists()).toBe(true)
    expect(body.attributes('aria-busy')).toBe('true')
    expect(body.classes()).toContain('opacity-50')
  })

  it('NAMES the refetch rather than only dimming, so the state is readable', () => {
    const w = mount(ScopeRegionalView, {
      props: { ...base, report: makeReport(), pending: false, refetching: true },
      global,
    })
    const chip = w.find('[data-testid="regional-refetching"]')
    expect(chip.exists()).toBe(true)
    expect(chip.text()).toMatch(/updating/i)
    expect(chip.attributes('role')).toBe('status')
  })

  it('presents settled figures as settled once every request has landed', () => {
    const w = mount(ScopeRegionalView, {
      props: { ...base, report: makeReport(), pending: false, refetching: false },
      global,
    })
    const body = w.find('[data-testid="regional-data"]')
    expect(body.attributes('aria-busy')).toBe('false')
    expect(body.classes()).not.toContain('opacity-50')
    expect(w.find('[data-testid="regional-refetching"]').exists()).toBe(false)
  })

  it('does not mark a refetch while the error state is showing', () => {
    const w = mount(ScopeRegionalView, {
      props: { ...base, report: makeReport(), pending: false, refetching: true, error: new Error('x') },
      global,
    })
    expect(w.find('[data-testid="regional-data"]').exists()).toBe(false)
    expect(w.find('[data-testid="regional-refetching"]').exists()).toBe(false)
  })

  it('does not claim to be updating figures over the EMPTY state', () => {
    const empty = makeReport({
      kpis: {
        genuineUsd: 0,
        chargeableUsd: 0,
        anthropicChargeableUsd: 0,
        tokens: 0,
        activeUsers: 0,
        chargeMomDeltaPct: null,
        billedTeammates: 0,
        billedTokens: 0,
        avgChargePerBilledUser: 0,
      },
    })
    const w = mount(ScopeRegionalView, {
      props: { ...base, report: empty, pending: false, refetching: true },
      global,
    })
    expect(w.find('[data-testid="regional-data"]').exists()).toBe(false)
    expect(w.find('[data-testid="regional-refetching"]').exists()).toBe(false)
  })
})
