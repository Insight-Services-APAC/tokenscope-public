// @vitest-environment happy-dom
import { describe, it, expect, vi, afterEach } from 'vitest'
import { ref } from 'vue'
import { mount, flushPromises } from '@vue/test-utils'
import ProjectStatement from '../../../app/components/projects/ProjectStatement.vue'

const STATEMENT = {
  project: { id: '9a1e0000-0000-4000-8000-000000000001', code: 'ATLAS', display_name: 'Atlas', type: 'billable', wbs_code: null, end_date: null },
  window: { from: '2026-08-01', to: '2026-08-10', days: 10, last_spend_day: '2026-08-09', settled_through: '2026-08-10', left_out_day: '2026-08-11' },
  spend: { total_usd: '300.00', people_usd: '300.00', agent_run_usd: '0.00', tokens: 900, budget_usd: '400.00', used_pct: 75, sentence: 'Atlas spent $300 from Aug 1, 2026 to Aug 10, 2026.' },
  people: { contributors: 1, assigned_people: 0, sessions: 4 },
  untagged: { conversations: 2, cost_usd: '12.50', tokens: 10 },
  by_kind: [],
  by_model: [],
  members: [],
  assigned_usd: '0.00',
  viewer: { names_visible: true },
}

const STUBS = {
  UiButton: { props: ['disabled'], emits: ['click'], template: '<button :disabled="disabled" @click="$emit(\'click\')"><slot /></button>' },
  UiCard: { template: '<div><slot /></div>' },
  UiEyebrow: { template: '<span><slot /></span>' },
}

function mountIt(todayUtc: string | null = '2026-08-11', statement: unknown = STATEMENT) {
  const calls: { url: string; opts: Record<string, unknown> }[] = []
  vi.stubGlobal('useFetch', (url: unknown, opts: Record<string, unknown>) => {
    calls.push({ url: typeof url === 'object' ? (url as { value: string }).value : String(url), opts })
    return { data: ref(statement), error: ref(null), refresh: vi.fn() }
  })
  const w = mount(ProjectStatement, { props: { code: 'ATLAS', todayUtc }, global: { stubs: STUBS } })
  return { w, calls }
}

afterEach(() => vi.unstubAllGlobals())

describe('Statement tab of a running project', () => {
  it('names models by their display name, not the raw id', async () => {
    const withModel = { ...STATEMENT, by_model: [{ key: 'k', label: 'claude-opus-5-5', cost_usd: '300.00', tokens: 900, gap_reason: null }] }
    const { w } = mountIt('2026-08-11', withModel)
    await w.find('[data-testid="statement-show"]').trigger('click')
    await flushPromises()
    const models = w.find('[data-testid="close-out-models"]')
    expect(models.text()).toContain('Opus 5.5')
    expect(models.text()).not.toContain('claude-opus-5-5')
  })

  it('offers the dates, starting from the first of the month to today, and reads nothing until asked', () => {
    const { w, calls } = mountIt()
    expect((w.find('[data-testid="statement-from"]').element as HTMLInputElement).value).toBe('2026-08-01')
    expect((w.find('[data-testid="statement-to"]').element as HTMLInputElement).value).toBe('2026-08-11')
    expect(calls).toEqual([])
    expect(w.find('[data-testid="statement"]').exists()).toBe(false)
  })

  it('on the first of a month starts from the month before, so there is a settled day', () => {
    const { w } = mountIt('2026-09-01')
    expect((w.find('[data-testid="statement-from"]').element as HTMLInputElement).value).toBe('2026-08-01')
  })

  it('reads the picked UTC days from the statement route and shows the figures', async () => {
    const { w, calls } = mountIt()
    await w.find('[data-testid="statement-from"]').setValue('2026-08-03')
    await w.find('[data-testid="statement-to"]').setValue('2026-08-09')
    await w.find('[data-testid="statement-show"]').trigger('click')
    await flushPromises()
    expect(calls).toHaveLength(1)
    expect(calls[0]!.url).toBe('/api/v1/me/projects/ATLAS/statement')
    expect(calls[0]!.opts.query).toEqual({ from: '2026-08-03', to: '2026-08-09' })
    expect(w.find('[data-testid="statement"]').exists()).toBe(true)
    expect(w.find('[data-testid="close-out-sentence"]').text()).toContain('Atlas spent $300')
    expect(w.find('[data-testid="close-out-total"]').text()).toContain('300')
  })

  it('says the filling day is left out, in UTC days', async () => {
    const { w } = mountIt()
    await w.find('[data-testid="statement-show"]').trigger('click')
    await flushPromises()
    const note = w.find('[data-testid="statement-settled"]').text()
    expect(note).toContain('settled only')
    expect(note).toContain('10 Aug 2026')
    expect(note).toContain('11 Aug 2026 is still filling and is left out')
  })

  it('has print and CSV for the picked dates, and printing marks the page for the statement', async () => {
    const { w } = mountIt()
    await w.find('[data-testid="statement-show"]').trigger('click')
    await flushPromises()
    const csv = w.findComponent({ name: 'ExportCsvButton' })
    expect(csv.props()).toMatchObject({
      endpoint: '/api/v1/me/projects/ATLAS/statement/export',
      params: { from: '2026-08-01', to: '2026-08-11' },
      filename: 'tokenscope-project-ATLAS-statement-2026-08-01-to-2026-08-10.csv',
    })
    const print = vi.fn()
    vi.stubGlobal('print', print)
    window.print = print
    await w.find('[data-testid="close-out-print"]').trigger('click')
    expect(print).toHaveBeenCalledOnce()
    expect(document.body.classList.contains('print-statement')).toBe(true)
    window.dispatchEvent(new Event('afterprint'))
    expect(document.body.classList.contains('print-statement')).toBe(false)
  })

  it('refuses a start on or after today, or a reversed range, and says why', async () => {
    const { w, calls } = mountIt()
    await w.find('[data-testid="statement-from"]').setValue('2026-08-11')
    expect(w.find('[data-testid="statement-problem"]').text()).toContain('before today')
    expect(w.find('[data-testid="statement-show"]').attributes('disabled')).toBeDefined()
    await w.find('[data-testid="statement-from"]').setValue('2026-08-05')
    await w.find('[data-testid="statement-to"]').setValue('2026-08-04')
    expect(w.find('[data-testid="statement-problem"]').text()).toContain('after the end day')
    await w.find('[data-testid="statement-show"]').trigger('click')
    expect(calls).toEqual([])
  })
})
