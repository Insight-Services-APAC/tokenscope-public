// @vitest-environment happy-dom
import { describe, it, expect } from 'vitest'
import { mount } from '@vue/test-utils'
import RegionalSignals from '../../../app/components/reporting/regional/RegionalSignals.vue'
import type { DrillGrants } from '../../../app/components/reporting/drill-contract'

const GRANTED: DrillGrants = { teammate: 'people-scope', project: 'member-in-scope' }
const FRAME = { src: 'region:r1', month: '2026-07' }

const stubs = {
  UiCard: { template: '<section><slot /></section>' },
  UiBadge: { template: '<span><slot /></span>' },
  NuxtLink: { props: ['to'], template: '<a><slot /></a>' },
}

interface Ex {
  teammateId: string
  name: string
  currentWeekUsd: number
  baselineMeanUsd: number
  deltaPct: number
  isActive?: boolean
  isProvisional?: boolean
}

const ex = (o: Partial<Ex> & { teammateId: string; name: string }): Ex => ({
  currentWeekUsd: 400,
  baselineMeanUsd: 100,
  deltaPct: 3,
  isActive: true,
  isProvisional: false,
  ...o,
})

const mountStrip = (exceptions: Ex[]) =>
  mount(RegionalSignals, {
    props: { exceptions, velocityThreshold: 0.25, drillGrants: GRANTED, drillFrame: FRAME },
    global: { stubs },
  })

const stateOf = (w: ReturnType<typeof mountStrip>, name: string): 'link' | 'plain' => {
  const row = w
    .findAll('[data-testid="regional-signal-row"]')
    .find((r) => r.text().includes(name))!
  expect(row, `no signal row for ${name}`).toBeTruthy()
  return row.find('[data-testid="drill-link"]').exists() ? 'link' : 'plain'
}

describe('RegionalSignals — link or plain text BY GRANT, never a dead name', () => {
  it('a PROVISIONAL shadow is named but is NOT a door (r5-H1)', () => {
    const w = mountStrip([
      ex({ teammateId: 't-real', name: 'Real Person' }),
      ex({ teammateId: 't-shadow', name: 'victim@corp.example', isProvisional: true }),
    ])
    expect(w.text()).toContain('victim@corp.example')
    expect(stateOf(w, 'victim@corp.example')).toBe('plain')
    expect(stateOf(w, 'Real Person')).toBe('link')
  })

  it('a DEACTIVATED subject is not a door either — the other conjunct still holds', () => {
    const w = mountStrip([ex({ teammateId: 't-gone', name: 'Left Last Month', isActive: false })])
    expect(stateOf(w, 'Left Last Month')).toBe('plain')
  })

  it('an OLD payload with neither fact fails CLOSED, not open', () => {
    const w = mountStrip([
      { teammateId: 't-old', name: 'Legacy Row', currentWeekUsd: 400, baselineMeanUsd: 100, deltaPct: 3 },
    ])
    expect(stateOf(w, 'Legacy Row')).toBe('plain')
  })

  it('with NO frame, nothing is a door — a link with no `src` is a bare teammate id', () => {
    const w = mount(RegionalSignals, {
      props: {
        exceptions: [ex({ teammateId: 't-real', name: 'Real Person' })],
        velocityThreshold: 0.25,
        drillGrants: GRANTED,
        drillFrame: { src: null },
      },
      global: { stubs },
    })
    expect(stateOf(w, 'Real Person')).toBe('plain')
  })
})
