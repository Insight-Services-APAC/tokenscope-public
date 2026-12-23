// @vitest-environment happy-dom
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { enableAutoUnmount, flushPromises, mount } from '@vue/test-utils'
import { defineComponent, h } from 'vue'
import UsageDayPanel from '../../../app/components/usage/DayPanel.vue'
import ChartsTrendArea from '../../../app/components/charts/TrendArea.vue'
import ChartsStackedBars from '../../../app/components/charts/StackedBars.vue'
import { useDayPanel } from '../../../app/composables/useDayPanel'
import DayHits from '../../../app/components/charts/DayHits.vue'
import type { UsageDayProjectPart, UsageDayResponse, UsageDaySession, UsageDayWindow } from '../../../shared/schemas/usage-day'

const DAY = '2026-12-01'
const sid = (n: number) => `9a1e0000-0000-4000-8000-00000000000${n}`

function part(code: string | null, name: string | null, cost: string): UsageDayProjectPart {
  return { project_code: code, project_display_name: name, cost_usd: cost }
}
const minutesOf = (hhmm: string) => Number(hhmm.slice(0, 2)) * 60 + Number(hhmm.slice(3, 5))
function spread(from: string, to: string, total: number): UsageDayWindow[] {
  const starts: number[] = []
  for (let m = Math.floor(minutesOf(from) / 15) * 15; m < minutesOf(to); m += 15) starts.push(m)
  return starts.map((m) => ({ start_min: m, cost_usd: (total / starts.length).toFixed(6) }))
}
function one(
  n: number,
  device: string | null,
  from: string,
  to: string,
  projects: UsageDayProjectPart[],
  windows?: UsageDayWindow[],
): UsageDaySession {
  const total = projects.reduce((a, p) => a + Number(p.cost_usd), 0)
  return {
    session_id: sid(n),
    device_name: device,
    first_at: `${DAY}T${from}:00.000Z`,
    last_at: `${DAY}T${to}:00.000Z`,
    cost_usd: total.toFixed(2),
    projects,
    windows: windows ?? (total > 0 ? spread(from, to, total) : []),
  }
}

const RESPONSE: UsageDayResponse = {
  day: DAY,
  still_filling: false,
  total_usd: '63.20', day_usd: '63.20', rest_usd: '0.00',
  truncated: false,
  sessions: [
    one(1, 'Work laptop', '14:10', '15:40', [part('HARBOUR', 'Harbour Portal', '20.00')]),
    one(2, null, '14:00', '15:50', [part('HARBOUR', 'Harbour Portal', '21.20')]),
    one(3, null, '13:00', '16:00', [part('ATLAS', 'Atlas Migration', '18.90')]),
    one(4, null, '17:00', '17:30', [part(null, null, '3.10')]),
  ],
}

const STUBS = { UiEyebrow: { template: '<div data-stub="eyebrow"><slot /></div>' } }

let fetchMock: ReturnType<typeof vi.fn>
beforeEach(() => {
  fetchMock = vi.fn(async () => RESPONSE)
  vi.stubGlobal('$fetch', fetchMock)
})
enableAutoUnmount(afterEach)
afterEach(() => {
  vi.unstubAllGlobals()
  document.body.innerHTML = ''
})

async function panel(props: Record<string, unknown> = {}) {
  const w = mount(UsageDayPanel, { props: { day: DAY, ...props }, global: { stubs: STUBS }, attachTo: document.body })
  await flushPromises()
  return w
}

describe('day panel', () => {
  it('a session with unpriced usage makes its cost and the day a floor, and says so', async () => {
    fetchMock.mockResolvedValue({ ...RESPONSE, sessions: RESPONSE.sessions.map((s, i) => (i === 3 ? { ...s, incomplete: true } : s)) })
    const w = await panel()
    expect(w.get('[data-testid="day-incomplete"]').text()).toContain('no price yet')
    await w.get('[data-testid="day-view-toggle"]').trigger('click')
    expect(w.get('[data-testid="day-table-total"]').text()).toBe('at least $63.20')
    expect(w.findAll('[data-testid="day-table-row"]').filter((r) => r.text().includes('at least'))).toHaveLength(1)
  })

  it('asks for the one day and shows the eyebrow with the UTC day and who sees it', async () => {
    const w = await panel()
    expect(fetchMock).toHaveBeenCalledWith('/api/v1/me/usage/day', { query: { day: DAY } })
    expect(w.get('[data-testid="day-panel-eyebrow"]').text()).toBe('Your day · Tue 1 Dec (UTC) · only you see this')
  })

  it('leads with the peak, the stretch and the commonest project', async () => {
    const w = await panel()
    expect(w.get('[data-testid="day-panel-lead"]').text()).toBe(
      'You ran up to 3 sessions at once between 14:00 and 15:45. Two were on Harbour Portal.',
    )
    expect(w.get('[data-testid="day-panel-lead"] b').text()).toBe('3 sessions at once')
  })

  it('draws one bar per session, a dashed busiest-stretch box and a described image', async () => {
    const w = await panel()
    expect(w.findAll('[data-testid="day-bar"]')).toHaveLength(4)
    expect(w.find('[data-testid="day-busiest-box"]').exists()).toBe(true)
    const svg = w.get('[data-testid="day-lanes"]')
    expect(svg.attributes('role')).toBe('img')
    expect(svg.attributes('aria-label')).toContain('Tue 1 Dec (UTC)')
    expect(svg.attributes('aria-label')).toContain('3 sessions at once')
    expect(w.findAll('svg text').map((t) => t.text())).toEqual(['00', '06', '12', '18', '24'])
  })

  it('packs the later session into lane 1 beside the earlier ones', async () => {
    const w = await panel()
    const ys = w.findAll('[data-testid="day-bar"]').map((b) => Number(b.attributes('y')))
    expect(new Set(ys).size).toBe(3)
    const last = w.findAll('[data-testid="day-bar"]')[3]!
    expect(Number(last.attributes('y'))).toBe(Math.min(...ys))
  })

  it('names each project with its cost for the day, and No project in grey', async () => {
    const w = await panel()
    const legend = w.get('[data-testid="day-legend"]').text()
    expect(legend).toContain('Harbour Portal $41.20')
    expect(legend).toContain('Atlas Migration $18.90')
    expect(legend).toContain('No project $3.10')
    expect(legend).toContain('dashed box: the busiest stretch')
  })

  it('swaps to a real table and back with the link-style toggle', async () => {
    const w = await panel()
    const toggle = w.get('[data-testid="day-view-toggle"]')
    expect(toggle.text()).toBe('Show the day as a table')
    await toggle.trigger('click')
    expect(w.find('[data-testid="day-lanes"]').exists()).toBe(false)
    const table = w.get('table')
    expect(table.findAll('thead th').map((t) => t.text())).toEqual(['Session', 'Project', 'Start (UTC)', 'End (UTC)', 'Active', 'Cost'])
    expect(w.findAll('[data-testid="day-table-row"]')).toHaveLength(4)
    expect(w.get('[data-testid="day-table-total"]').text()).toBe('$63.20')
    expect(w.get('tbody tr th').text()).toContain('9a1e0000')
    expect(w.text()).toContain('Work laptop')
    expect(w.get('[data-testid="day-midnight-note"]').text()).toContain('across midnight')
    expect(w.get('[data-testid="day-view-toggle"]').text()).toBe('Show the day as lanes')
    await w.get('[data-testid="day-view-toggle"]').trigger('click')
    expect(w.find('[data-testid="day-lanes"]').exists()).toBe(true)
  })

  it('colours a session on two projects by its largest part and counts both parts in the legend and the table', async () => {
    fetchMock.mockResolvedValueOnce({
      ...RESPONSE,
      total_usd: '30.00', day_usd: '30.00',
      sessions: [
        one(1, null, '09:00', '10:00', [part('HARBOUR', 'Harbour Portal', '10.000000'), part('ATLAS', 'Atlas Migration', '20.000000')]),
      ],
    })
    const w = await panel()
    const legend = w.get('[data-testid="day-legend"]').text()
    expect(legend).toContain('Atlas Migration $20.00')
    expect(legend).toContain('Harbour Portal $10.00')
    expect(w.get('[data-testid="day-bar"]').attributes('fill')).toBe('var(--brand-harmony)')
    expect(w.get('[data-testid="day-mark"]').attributes('fill')).toBe('var(--brand-harmony)')
    await w.get('[data-testid="day-view-toggle"]').trigger('click')
    expect(w.get('[data-testid="day-table-project"]').text()).toBe('Several projects: Atlas Migration $20.00, Harbour Portal $10.00')
  })

  it('clips a session that crossed midnight to the day on its lane and in the table', async () => {
    fetchMock.mockResolvedValueOnce({
      ...RESPONSE,
      sessions: [
        { ...one(1, null, '00:00', '00:00', [part('HARBOUR', 'Harbour Portal', '5.00')]), first_at: '2026-11-30T22:00:00.000Z', last_at: '2026-12-02T03:00:00.000Z' },
      ],
    })
    const w = await panel()
    const bar = w.get('[data-testid="day-bar"]')
    expect(Number(bar.attributes('x'))).toBe(8)
    expect(Number(bar.attributes('x')) + Number(bar.attributes('width'))).toBeCloseTo(712)
    await w.get('[data-testid="day-view-toggle"]').trigger('click')
    const cells = w.findAll('[data-testid="day-table-row"] td').map((c) => c.text())
    expect(cells.slice(1, 3)).toEqual(['00:00', '24:00'])
  })

  it('says plainly when the day is still filling', async () => {
    fetchMock.mockResolvedValueOnce({ ...RESPONSE, still_filling: true })
    const w = await panel({ stillFilling: true })
    expect(w.get('[data-testid="day-panel-filling"]').text()).toContain('still filling')
    const done = await panel()
    expect(done.find('[data-testid="day-panel-filling"]').exists()).toBe(false)
  })

  it('moves focus to the panel heading when it opens', async () => {
    await panel()
    expect(document.activeElement?.getAttribute('data-testid')).toBe('day-panel-eyebrow')
  })

  it('asks to close from the Close button and from Escape', async () => {
    const w = await panel()
    await w.get('[data-testid="day-panel-close"]').trigger('click')
    await w.get('[data-testid="day-panel"]').trigger('keydown', { key: 'Escape' })
    expect(w.emitted('close')).toHaveLength(2)
  })

  it('shows an error with a retry instead of an empty day when the read fails', async () => {
    fetchMock.mockRejectedValueOnce(new Error('boom'))
    const w = await panel()
    expect(w.get('[data-testid="day-panel-error"]').text()).toContain('could not be loaded')
    await w.get('[data-testid="day-panel-error"] button').trigger('click')
    await flushPromises()
    expect(w.find('[data-testid="day-panel-lead"]').exists()).toBe(true)
  })

  it('marks a session that ran across the day without usage on it, not as unallocated', async () => {
    fetchMock.mockResolvedValueOnce({
      ...RESPONSE,
      sessions: [{ ...one(5, null, '09:00', '11:00', []), cost_usd: '0' }],
      total_usd: '0.00', day_usd: '0.00',
    })
    const w = await panel()
    await w.get('[data-testid="day-view-toggle"]').trigger('click')
    expect(w.get('[data-testid="day-table-project"]').text()).toBe('No usage this day')
    expect(w.get('[data-testid="day-panel"]').text()).not.toContain('No project')
  })

  it('draws the open span faint and solid marks only where the session had usage, each labelled with its cost', async () => {
    fetchMock.mockResolvedValueOnce({
      ...RESPONSE,
      total_usd: '3.00', day_usd: '3.00',
      sessions: [
        one(1, null, '00:00', '23:59', [part('HARBOUR', 'Harbour Portal', '3.00')], [
          { start_min: 540, cost_usd: '1.000000' },
          { start_min: 555, cost_usd: '2.000000' },
        ]),
      ],
    })
    const w = await panel()
    const bar = w.get('[data-testid="day-bar"]')
    expect(bar.attributes('fill-opacity')).toBe('0.22')
    const marks = w.findAll('[data-testid="day-mark"]')
    expect(marks).toHaveLength(2)
    expect(marks[0]!.get('title').text()).toBe('09:00 to 09:15 UTC, $1.00')
    expect(marks[1]!.get('title').text()).toBe('09:15 to 09:30 UTC, $2.00')
    expect(Number(marks[0]!.attributes('x'))).toBeCloseTo(8 + (540 / 1440) * 704)
    expect(Number(marks[0]!.attributes('width'))).toBeCloseTo((15 / 1440) * 704)
    expect(w.get('[data-testid="day-lanes"]').attributes('aria-label')).toContain('1 with usage')
  })

  it('shares the session cents out across its marks, so the marks add up to the session figure', async () => {
    fetchMock.mockResolvedValueOnce({
      ...RESPONSE,
      total_usd: '0.01', day_usd: '0.01',
      sessions: [
        one(1, null, '09:00', '09:50', [part('HARBOUR', 'Harbour Portal', '0.012')], [
          { start_min: 540, cost_usd: '0.004000' },
          { start_min: 555, cost_usd: '0.004000' },
          { start_min: 570, cost_usd: '0.004000' },
        ]),
      ],
    })
    const w = await panel()
    const shown = w.findAll('[data-testid="day-mark"]').map((m) => m.get('title').text().split(', $')[1])
    expect(shown).toHaveLength(3)
    expect(shown.filter((v) => v === '0.01')).toHaveLength(1)
    expect(shown.filter((v) => v === '0.00')).toHaveLength(2)
  })

  it('counts only sessions with usage in the peak, and never gives the stretch no length', async () => {
    fetchMock.mockResolvedValueOnce({
      ...RESPONSE,
      sessions: [
        one(1, null, '00:00', '23:59', [part('HARBOUR', 'Harbour Portal', '1.00')], [{ start_min: 15, cost_usd: '0.500000' }, { start_min: 30, cost_usd: '0.500000' }]),
        one(2, null, '00:00', '23:59', [part('HARBOUR', 'Harbour Portal', '1.00')], [{ start_min: 15, cost_usd: '0.500000' }, { start_min: 30, cost_usd: '0.500000' }]),
        one(3, null, '00:00', '23:59', []),
        one(4, null, '00:00', '23:59', []),
      ],
    })
    const w = await panel()
    expect(w.get('[data-testid="day-panel-lead"]').text()).toBe(
      'You ran up to 2 sessions at once between 00:15 and 00:45. All two were on Harbour Portal.',
    )
    expect(w.findAll('[data-testid="day-mark"]')).toHaveLength(4)
    expect(w.findAll('[data-testid="day-bar"]')).toHaveLength(4)
  })

  it('adds an Active column that sums the 15-minute windows with usage, and a dash for no usage', async () => {
    fetchMock.mockResolvedValueOnce({
      ...RESPONSE,
      sessions: [
        one(1, null, '08:00', '12:00', [part('HARBOUR', 'Harbour Portal', '9.00')], Array.from({ length: 9 }, (_, i) => ({ start_min: 480 + i * 15, cost_usd: '1.000000' }))),
        one(2, null, '09:00', '11:00', []),
      ],
    })
    const w = await panel()
    await w.get('[data-testid="day-view-toggle"]').trigger('click')
    const cells = w.findAll('[data-testid="day-table-active"]')
    expect(cells[0]!.get('summary').text()).toBe('2 h 15 m')
    expect(cells[1]!.text()).toBe('–')
    const windows = cells[0]!.findAll('li').map((l) => l.text())
    expect(windows).toHaveLength(9)
    expect(windows[0]).toBe('08:00 to 08:15 UTC, $1.00')
  })

  it('a session with no price for part of it states its parts as floors, rounded down', async () => {
    const s = { ...one(1, null, '14:00', '14:30', [part('HARBOUR', 'Harbour', '1.006'), part(null, null, '0')], [{ start_min: 840, cost_usd: '1.006000' }, { start_min: 855, cost_usd: '0.000000' }]), cost_usd: '1.00', incomplete: true as const }
    fetchMock.mockResolvedValue({ ...RESPONSE, sessions: [s, one(4, null, '17:00', '17:30', [part('ATLAS', 'Atlas', '3.10')])], total_usd: '4.10', day_usd: '4.10', day_incomplete: true })
    const w = await panel()
    const legend = w.get('[data-testid="day-legend"]').text().replace(/\s+/g, ' ')
    expect(legend).toContain('Harbour at least $1.00')
    expect(legend).toContain('Atlas $3.10')
    expect(legend).toContain('Unknown')
    expect(legend).not.toContain('$0.00')
    await w.get('[data-testid="day-view-toggle"]').trigger('click')
    expect(w.get('[data-testid="day-table-project"]').text()).toBe('Several projects: Harbour at least $1.00, No project Unknown')
    expect(w.findAll('[data-testid="day-table-windows"] li').map((l) => l.text().split('UTC, ')[1])).toEqual(['at least $1.00', 'Unknown', '$1.55', '$1.55'])
  })

  it('says so when sessions were open but none recorded usage', async () => {
    fetchMock.mockResolvedValueOnce({ ...RESPONSE, sessions: [one(1, null, '00:00', '23:59', [])], total_usd: '0.00', day_usd: '0.00' })
    const w = await panel()
    expect(w.get('[data-testid="day-panel-lead"]').text()).toBe('No session recorded usage on this day.')
    expect(w.findAll('[data-testid="day-mark"]')).toHaveLength(0)
    expect(w.findAll('[data-testid="day-bar"]')).toHaveLength(1)
  })

  it("adds up to the chart's amount: what no session holds is said to come from a provider's record", async () => {
    fetchMock.mockResolvedValueOnce({ ...RESPONSE, day_usd: '77.46', rest_usd: '14.26' })
    const w = await panel()
    expect(w.get('[data-testid="day-rest"]').text()).toBe("$77.46 on this day: $63.20 in these sessions and $14.26 from a provider's own record, not from a session on a device.")
    await w.get('[data-testid="day-view-toggle"]').trigger('click')
    expect(w.get('[data-testid="day-table"] tfoot').text()).toContain('These sessions')
  })

  it.each([
    ['no session at all', { sessions: [], total_usd: '0.00', day_usd: '4.50', rest_usd: '4.50' }, "$4.50 on this day, all from a provider's own record and not from a session on a device."],
    ['sessions left out of a long day', { truncated: true, day_usd: '70.20', rest_usd: '7.00' }, "$70.20 on this day: $7.00 of it is in sessions not shown here or in a provider's own record."],
    ['usage with no price', { day_incomplete: true, day_usd: '65.20', rest_usd: '1.99' }, "at least $65.20 on this day: $63.20 in these sessions and at least $1.99 from a provider's own record, not from a session on a device."],
  ])('states the rest of a day with %s', async (_n, over, want) => {
    fetchMock.mockResolvedValueOnce({ ...RESPONSE, ...over })
    expect((await panel()).get('[data-testid="day-rest"]').text().toLowerCase()).toBe(want.toLowerCase())
  })

  it('reads the day again when the person comes back to the tab, and keeps it on screen if that fails', async () => {
    fetchMock.mockResolvedValueOnce(RESPONSE)
    const w = await panel()
    fetchMock.mockResolvedValueOnce({ ...RESPONSE, day_usd: '77.46', rest_usd: '14.26' })
    document.dispatchEvent(new Event('visibilitychange'))
    await flushPromises()
    expect(w.get('[data-testid="day-rest"]').text()).toContain('$77.46')
    fetchMock.mockRejectedValueOnce(new Error('down'))
    document.dispatchEvent(new Event('visibilitychange'))
    await flushPromises()
    expect(w.find('[data-testid="day-panel-error"]').exists()).toBe(false)
    expect(w.get('[data-testid="day-rest"]').text()).toContain('$77.46')
  })

  it('says that a provider recorded usage with no price, though it adds no amount', async () => {
    fetchMock.mockResolvedValueOnce({ ...RESPONSE, day_incomplete: true })
    const w = await panel()
    expect(w.find('[data-testid="day-rest"]').exists()).toBe(false)
    expect(w.get('[data-testid="day-unpriced"]').text()).toContain('has no price yet')
  })

  it("shares out the projects' cents from the sessions' total, so they add up to it", async () => {
    fetchMock.mockResolvedValueOnce({
      ...RESPONSE,
      sessions: [
        one(1, null, '09:00', '10:00', [part('HARBOUR', 'Harbour Portal', '10.004')]),
        one(2, null, '11:00', '12:00', [part('ATLAS', 'Atlas Migration', '5.004')]),
        one(3, null, '13:00', '14:00', [part(null, null, '1.004')]),
      ],
      total_usd: '16.01',
      day_usd: '16.01',
    })
    const shown = (await panel()).get('[data-testid="day-legend"]').text().match(/\d+\.\d\d/g)!.map(Number)
    expect(shown).toHaveLength(3)
    expect(shown.reduce((a, n) => a + Math.round(n * 100), 0)).toBe(1601)
  })

  it('says nothing of a rest when the sessions are the whole day', async () => {
    expect((await panel()).find('[data-testid="day-rest"]').exists()).toBe(false)
  })

  it('says so for a day with no sessions and draws no lanes', async () => {
    fetchMock.mockResolvedValueOnce({ ...RESPONSE, sessions: [], total_usd: '0.00', day_usd: '0.00' })
    const w = await panel()
    expect(w.get('[data-testid="day-panel-lead"]').text()).toBe('No sessions were recorded on this day.')
    expect(w.find('[data-testid="day-lanes"]').exists()).toBe(false)
  })
})

const END = '2026-12-02'
const series = [
  { day: '2026-12-01', cost_usd: '63.20' },
  { day: END, cost_usd: '4.00' },
]

const Harness = defineComponent({
  props: { stacked: Boolean },
  setup(props) {
    const { openDay, chartEl, open, close } = useDayPanel()
    return () =>
      h('div', [
        h('div', { ref: chartEl }, [
          props.stacked
            ? h(ChartsStackedBars, {
                rows: [{ day: '2026-12-01', key: 'opus', value: 63.2 }],
                windowDays: 2,
                endDay: END,
                selectable: true,
                openDay: openDay.value,
                onSelectDay: open,
              })
            : h(ChartsTrendArea, { series, windowDays: 2, endDay: END, selectable: true, openDay: openDay.value, onSelectDay: open }),
        ]),
        openDay.value ? h(UsageDayPanel, { day: openDay.value, onClose: close }) : null,
      ])
  },
})

// why(invariant): the hit rects ignore the pointer, so a click is the svg's, placed by where it lands
async function clickDay(w: ReturnType<typeof mount>, day: string) {
  const svg = w.get('svg')
  vi.spyOn(svg.element, 'getBoundingClientRect').mockReturnValue({ left: 100, width: 720, top: 0, height: 100, right: 820, bottom: 100, x: 100, y: 0, toJSON: () => ({}) })
  const rect = w.get(`[data-testid="day-hit-${day}"]`)
  const x = Number(rect.attributes('x')) + Number(rect.attributes('width')) / 2
  await svg.trigger('click', { clientX: 100 + x })
}

describe.each([
  ['the area chart', false],
  ['the by-model bars', true],
])('opening a day from %s', (_name, stacked) => {
  const mountIt = async () => {
    const w = mount(Harness, { props: { stacked }, global: { stubs: STUBS }, attachTo: document.body })
    await flushPromises()
    return w
  }

  it('every day is a named button, reachable by keyboard, with one tab stop', async () => {
    const w = await mountIt()
    const hits = w.findAll('[data-testid^="day-hit-"]')
    expect(hits.map((x) => x.attributes('data-day'))).toEqual(['2026-12-01', END])
    expect(hits[0]!.attributes('role')).toBe('button')
    expect(hits[0]!.attributes('aria-label')).toContain('(UTC)')
    expect(hits[0]!.attributes('aria-label')).toContain('$63.20')
    expect(hits.filter((x) => x.attributes('tabindex') === '0')).toHaveLength(1)
    expect(w.get('svg').attributes('role')).toBe('group')
  })

  it('gridlines and axis labels take no clicks, so a click on one still opens its day column', async () => {
    const w = await mountIt()
    if (!stacked) {
      const furniture = w.findAll('svg line, svg text')
      expect(furniture.length).toBeGreaterThan(0)
      for (const el of furniture) expect(el.attributes('pointer-events')).toBe('none')
      const svg = w.get('svg')
      vi.spyOn(svg.element, 'getBoundingClientRect').mockReturnValue({ left: 100, width: 720, top: 0, height: 100, right: 820, bottom: 100, x: 100, y: 0, toJSON: () => ({}) })
      const rect = w.get('[data-testid="day-hit-2026-12-01"]')
      const x = Number(rect.attributes('x')) + Number(rect.attributes('width')) / 2
      await w.get('svg line').trigger('click', { clientX: 100 + x })
      expect(w.find('[data-testid="day-panel"]').exists()).toBe(true)
    }
  })

  it('the hit rects ignore the pointer so a segment keeps its hover title', async () => {
    const w = await mountIt()
    for (const r of w.findAll('[data-testid^="day-hit-"]')) expect(r.attributes('style')).toContain('pointer-events: none')
    if (stacked) expect(w.find('svg rect:not([data-day]) title').text()).toContain('opus')
  })

  it('a click on the chart opens the day under the pointer', async () => {
    const w = await mountIt()
    await clickDay(w, END)
    await flushPromises()
    expect(fetchMock).toHaveBeenLastCalledWith('/api/v1/me/usage/day', { query: { day: END } })
  })

  it('a click that comes from a day button itself opens that day once, wherever its coordinates say', async () => {
    const w = await mountIt()
    const svg = w.get('svg')
    vi.spyOn(svg.element, 'getBoundingClientRect').mockReturnValue({ left: 0, width: 720, top: 0, height: 100, right: 720, bottom: 100, x: 0, y: 0, toJSON: () => ({}) })
    fetchMock.mockClear()
    await w.get(`[data-testid="day-hit-${END}"]`).trigger('click', { clientX: 0 })
    await flushPromises()
    expect(fetchMock).toHaveBeenCalledTimes(1)
    expect(fetchMock).toHaveBeenCalledWith('/api/v1/me/usage/day', { query: { day: END } })
  })

  it('opens the nearer day on either side of the middle of a two-day chart', async () => {
    const w = await mountIt()
    const svg = w.get('svg')
    vi.spyOn(svg.element, 'getBoundingClientRect').mockReturnValue({ left: 0, width: 720, top: 0, height: 100, right: 720, bottom: 100, x: 0, y: 0, toJSON: () => ({}) })
    const first = w.get('[data-testid="day-hit-2026-12-01"]')
    const second = w.get(`[data-testid="day-hit-${END}"]`)
    const mid = Number(second.attributes('x'))
    await svg.trigger('click', { clientX: mid + 20 })
    await flushPromises()
    expect(fetchMock).toHaveBeenLastCalledWith('/api/v1/me/usage/day', { query: { day: END } })
    await svg.trigger('click', { clientX: mid - 20 })
    await flushPromises()
    expect(fetchMock).toHaveBeenLastCalledWith('/api/v1/me/usage/day', { query: { day: '2026-12-01' } })
    expect(Number(first.attributes('x')) + Number(first.attributes('width'))).toBeLessThanOrEqual(mid + 0.001)
  })

  it('Enter opens the day, and closing puts focus back on that day', async () => {
    const w = await mountIt()
    const hit = w.get('[data-testid="day-hit-2026-12-01"]')
    ;(hit.element as unknown as HTMLElement).focus()
    await hit.trigger('keydown', { key: 'Enter' })
    await flushPromises()
    expect(w.find('[data-testid="day-panel"]').exists()).toBe(true)
    expect(fetchMock).toHaveBeenCalledWith('/api/v1/me/usage/day', { query: { day: '2026-12-01' } })
    await w.get('[data-testid="day-panel-close"]').trigger('click')
    await flushPromises()
    expect(w.find('[data-testid="day-panel"]').exists()).toBe(false)
    expect(document.activeElement?.getAttribute('data-day')).toBe('2026-12-01')
  })

  it('Escape closes it and a click opens another day; the arrow keys move between days', async () => {
    const w = await mountIt()
    await clickDay(w, '2026-12-01')
    await flushPromises()
    await w.get('[data-testid="day-panel"]').trigger('keydown', { key: 'Escape' })
    await flushPromises()
    expect(w.find('[data-testid="day-panel"]').exists()).toBe(false)
    const first = w.get('[data-testid="day-hit-2026-12-01"]')
    ;(first.element as unknown as HTMLElement).focus()
    await first.trigger('keydown', { key: 'ArrowRight' })
    expect(document.activeElement?.getAttribute('data-day')).toBe(END)
    await clickDay(w, END)
    await flushPromises()
    expect(fetchMock).toHaveBeenLastCalledWith('/api/v1/me/usage/day', { query: { day: END } })
  })
})

describe('charts that are not selectable', () => {
  it('stay a plain image with no day buttons', () => {
    const w = mount(ChartsTrendArea, { props: { series, windowDays: 2, endDay: END } })
    expect(w.find('[data-testid^="day-hit-"]').exists()).toBe(false)
    expect(w.get('svg').attributes('role')).toBe('img')
  })
})

describe('the chart table view', () => {
  it.each([
    ['area chart', ChartsTrendArea, { series, windowDays: 2, endDay: END }],
    ['by-model bars', ChartsStackedBars, { rows: [{ day: '2026-12-01', key: 'opus', value: 63.2 }], windowDays: 2, endDay: END }],
  ])('opens a day from a button in the day cell of the %s', async (_n, comp, props) => {
    const w = mount(comp as typeof ChartsTrendArea, { props: { ...props, selectable: true, offerTable: true } as never })
    await w.get('[data-testid="chart-view-table"]').trigger('click')
    const open = w.get('[data-testid="chart-day-open-2026-12-01"]')
    expect(open.element.tagName).toBe('BUTTON')
    expect(open.attributes('aria-label')).toContain('(UTC)')
    await open.trigger('click')
    expect(w.emitted('select-day')).toEqual([['2026-12-01']])
  })

  it('keeps plain day labels when the chart is not selectable', async () => {
    const w = mount(ChartsTrendArea, { props: { series, windowDays: 2, endDay: END, offerTable: true } })
    await w.get('[data-testid="chart-view-table"]').trigger('click')
    expect(w.find('[data-testid^="chart-day-open-"]').exists()).toBe(false)
  })
})

describe('day buttons when the window changes', () => {
  const hit = (day: string, x: number) => ({ day, label: day, x, width: 10 })

  it('keeps exactly one tab stop after the active day leaves the chart', async () => {
    const w = mount(DayHits, { props: { hits: [hit('2026-11-01', 0), hit('2026-11-02', 10), hit('2026-11-03', 20)], y: 0, height: 10 }, attachTo: document.body })
    await w.get('[data-testid="day-hit-2026-11-01"]').trigger('focus')
    expect(w.findAll('[tabindex="0"]').map((x) => x.attributes('data-day'))).toEqual(['2026-11-01'])
    await w.setProps({ hits: [hit('2026-11-02', 0), hit('2026-11-03', 10)] })
    expect(w.findAll('[tabindex="0"]').map((x) => x.attributes('data-day'))).toEqual(['2026-11-03'])
  })
})
