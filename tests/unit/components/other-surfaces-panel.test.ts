// @vitest-environment happy-dom
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { mount } from '@vue/test-utils'
import { ref } from 'vue'
import OtherSurfacesPanel, { type SurfaceRow } from '../../../app/components/home/OtherSurfacesPanel.vue'

const global = {
  stubs: {
    UiCard: { template: '<div><slot /></div>' },
  },
}

function surface(tool: string, label: string, mtd: number, days: Array<[string, number]>): SurfaceRow {
  return { tool, label, mtd_usd: String(mtd), days: days.map(([day, usd]) => ({ day, usd: String(usd) })) }
}

const MONTH = '2026-05'

let serverToday = '2026-12-04'
beforeEach(() => {
  vi.stubGlobal('useFetch', () => ({
    data: ref({ now: `${serverToday}T08:00:00.000Z`, today: serverToday, settledThrough: '2026-12-03' }),
    error: ref(null),
    refresh: async () => {},
  }))
})
afterEach(() => {
  vi.unstubAllGlobals()
  serverToday = '2026-12-04'
})

describe('HomeOtherSurfacesPanel: the day axis follows the server clock', () => {
  it("ends the current month on the server's today, whatever the browser clock says", () => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date('2026-12-28T12:00:00Z'))
    try {
      const w = mount(OtherSurfacesPanel, {
        props: {
          monthToDate: '2026-12',
          surfaces: [
            surface('claude-ai', 'Claude Chat', 60, [['2026-12-01', 30], ['2026-12-03', 30]]),
            surface('claude-slack', 'Claude in Slack', 40, [['2026-12-02', 40]]),
          ],
        },
        global,
      })
      expect(w.findAll('[data-testid="other-surfaces-stack"] [role="img"] > div')).toHaveLength(4)
    } finally {
      vi.useRealTimers()
    }
  })

  it('draws no day past the last one with spend until the server clock answers', () => {
    vi.stubGlobal('useFetch', () => ({ data: ref(null), error: ref({ statusCode: 503 }), refresh: async () => {} }))
    const w = mount(OtherSurfacesPanel, {
      props: {
        monthToDate: '2026-12',
        surfaces: [
          surface('claude-ai', 'Claude Chat', 60, [['2026-12-01', 30], ['2026-12-03', 30]]),
          surface('claude-slack', 'Claude in Slack', 40, [['2026-12-02', 40]]),
        ],
      },
      global,
    })
    expect(w.findAll('[data-testid="other-surfaces-stack"] [role="img"] > div')).toHaveLength(3)
  })

  it('still draws spend refreshed after UTC midnight while the clock read is from the day before', () => {
    serverToday = '2026-12-04'
    const w = mount(OtherSurfacesPanel, {
      props: {
        monthToDate: '2026-12',
        surfaces: [
          surface('claude-ai', 'Claude Chat', 60, [['2026-12-01', 30], ['2026-12-05', 30]]),
          surface('claude-slack', 'Claude in Slack', 40, [['2026-12-02', 40]]),
        ],
      },
      global,
    })
    expect(w.findAll('[data-testid="other-surfaces-stack"] [role="img"] > div')).toHaveLength(5)
  })

  it('draws only the days with spend of a month that began after the clock was read', () => {
    serverToday = '2026-11-30'
    const w = mount(OtherSurfacesPanel, {
      props: {
        monthToDate: '2026-12',
        surfaces: [
          surface('claude-ai', 'Claude Chat', 60, [['2026-12-01', 60]]),
          surface('claude-slack', 'Claude in Slack', 40, [['2026-12-01', 40]]),
        ],
      },
      global,
    })
    expect(w.findAll('[data-testid="other-surfaces-stack"] [role="img"] > div')).toHaveLength(1)
  })

  it('draws every day of a past month', () => {
    const w = mount(OtherSurfacesPanel, {
      props: {
        monthToDate: '2026-11',
        surfaces: [
          surface('claude-ai', 'Claude Chat', 60, [['2026-11-01', 60]]),
          surface('claude-slack', 'Claude in Slack', 40, [['2026-11-02', 40]]),
        ],
      },
      global,
    })
    expect(w.findAll('[data-testid="other-surfaces-stack"] [role="img"] > div')).toHaveLength(30)
  })
})

describe('HomeOtherSurfacesPanel — the r1-F8 multi-lane threshold', () => {
  it('BELOW threshold (one dominant lane): per-surface rows UNCHANGED — sparklines, no stack, no shares', () => {
    const w = mount(OtherSurfacesPanel, {
      props: {
        monthToDate: MONTH,
        surfaces: [
          surface('claude-ai', 'Claude Chat', 96, [['2026-05-02', 96]]),
          surface('claude-slack', 'Claude in Slack', 4, [['2026-05-03', 4]]),
        ],
      },
      global,
    })
    expect(w.find('[data-testid="other-surfaces-stack"]').exists()).toBe(false)
    expect(w.find('[data-testid="surface-claude-ai-share"]').exists()).toBe(false)
    expect(w.find('[data-testid="surface-claude-ai"] [role="img"]').exists()).toBe(true)
    expect(w.find('[data-testid="other-surfaces-total"]').text()).toContain('$100.00')
  })

  it('AT/ABOVE threshold (≥2 lanes ≥5%): ONE stacked per-day bar + per-row share-of-total, sparklines retired', () => {
    const w = mount(OtherSurfacesPanel, {
      props: {
        monthToDate: MONTH,
        surfaces: [
          surface('claude-ai', 'Claude Chat', 95, [['2026-05-02', 60], ['2026-05-03', 35]]),
          surface('claude-slack', 'Claude in Slack', 5, [['2026-05-02', 5]]),
        ],
      },
      global,
    })
    const stack = w.find('[data-testid="other-surfaces-stack"]')
    expect(stack.exists()).toBe(true)
    const cols = stack.findAll('[title]')
    expect(cols.length).toBe(31)
    const may2 = cols.find((c) => c.attributes('title')!.startsWith('2026-05-02'))!
    expect(may2.attributes('title')).toContain('Claude Chat $60.00')
    expect(may2.attributes('title')).toContain('Claude in Slack $5.00')
    expect(w.find('[data-testid="surface-claude-ai-share"]').text()).toContain('95%')
    expect(w.find('[data-testid="surface-claude-slack-share"]').text()).toContain('5%')
    expect(w.find('[data-testid="surface-claude-ai"] [role="img"]').exists()).toBe(false)
    expect(w.find('[data-testid="surface-claude-ai-mtd"]').text()).toContain('$95.00')
  })

  it('stays read-only in BOTH modes — no Tag affordance anywhere', () => {
    for (const surfaces of [
      [surface('claude-ai', 'Claude Chat', 100, [['2026-05-02', 100] as [string, number]])],
      [
        surface('claude-ai', 'Claude Chat', 50, [['2026-05-02', 50]]),
        surface('claude-slack', 'Claude in Slack', 50, [['2026-05-03', 50]]),
      ],
    ]) {
      const w = mount(OtherSurfacesPanel, { props: { monthToDate: MONTH, surfaces }, global })
      expect(w.findAll('button').length).toBe(0)
      expect(w.findAll('a').length).toBe(0)
    }
  })
})
