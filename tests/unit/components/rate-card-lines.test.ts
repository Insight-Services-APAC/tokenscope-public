// @vitest-environment happy-dom
import { describe, it, expect, vi, afterEach } from 'vitest'
import { mount, flushPromises } from '@vue/test-utils'
import RateCardLines from '../../../app/components/admin/RateCardLines.vue'
import type { RateCardLine } from '../../../shared/admin/rate-card-line-table'

const CARD = '9a1e0000-0000-4000-8000-0000000000d1'
const UNITS = ['input', 'output', 'cache-read', 'cache-write']
const OPUS = ['4.00000000', '20.00000000', '0.20000000', '5.00000000']
const FALLBACK = ['3.00000000', '15.00000000', '0.30000000', '3.75000000']
const lines = (model: string | null, costs: string[]): RateCardLine[] =>
  UNITS.map((unit, i) => ({ unit, unit_qty: '1000000', unit_cost_usd: costs[i]!, model }))

function mountWith(fetcher: (url: string) => Promise<unknown>) {
  const fetchMock = vi.fn(fetcher)
  vi.stubGlobal('$fetch', fetchMock)
  const w = mount(RateCardLines, { props: { cardId: CARD, caption: 'Lines of Claude Code for all regions, version 1' } })
  return { w, fetchMock }
}

afterEach(() => {
  vi.unstubAllGlobals()
})

describe('RateCardLines', () => {
  it('reads one row per model, the model-less lines as the fallback, with the four units per 1M tokens', async () => {
    const { w, fetchMock } = mountWith(async () => ({
      rate_card_id: CARD,
      lines: [...lines(null, FALLBACK), ...lines('claude-opus-5-5', OPUS)],
    }))
    expect(w.text()).toContain('Loading the lines')
    await flushPromises()
    expect(fetchMock).toHaveBeenCalledWith(`/api/v1/admin/rate-cards/${CARD}/lines`)
    expect(w.text()).toContain('US dollars per 1M tokens, as stored on the card.')
    expect(w.get('caption').text()).toBe('Lines of Claude Code for all regions, version 1')
    expect(w.findAll('th[scope="col"]').map((h) => h.text())).toEqual(['Model', 'Input', 'Output', 'Cache read', 'Cache write'])
    const opus = w.get('[data-testid="rate-card-line-row-claude-opus-5-5"]')
    expect(opus.get('th[scope="row"]').text().replace(/\s+/g, ' ')).toBe('Opus 5.5 claude-opus-5-5')
    expect(opus.findAll('td').map((c) => c.text())).toEqual(['$4.00', '$20.00', '$0.20', '$5.00'])
    const rows = w.findAll('tbody tr')
    expect(rows.at(-1)!.get('th').text()).toBe('Fallback for other models and units')
    expect(rows.at(-1)!.findAll('td').map((c) => c.text())).toEqual(['$3.00', '$15.00', '$0.30', '$3.75'])
  })

  it('says Fallback where the fallback line prices a unit a model has no line for', async () => {
    const { w } = mountWith(async () => ({
      rate_card_id: CARD,
      lines: [{ unit: 'input', unit_qty: '1000000', unit_cost_usd: '0.10000000', model: 'claude-haiku-5-5' }, ...lines(null, FALLBACK)],
    }))
    await flushPromises()
    const haiku = w.get('[data-testid="rate-card-line-row-claude-haiku-5-5"]')
    expect(haiku.findAll('td').map((c) => c.text())).toEqual(['$0.10', 'Fallback', 'Fallback', 'Fallback'])
  })

  it('says No line where neither the model nor the fallback prices a unit', async () => {
    const { w } = mountWith(async () => ({
      rate_card_id: CARD,
      lines: [
        { unit: 'input', unit_qty: '1000000', unit_cost_usd: '0.10000000', model: 'claude-haiku-5-5' },
        { unit: 'cache-read', unit_qty: '1000000', unit_cost_usd: '0.20000000', model: 'claude-opus-5-5' },
        { unit: 'output', unit_qty: '1000000', unit_cost_usd: '15.00000000', model: null },
      ],
    }))
    await flushPromises()
    const haiku = w.get('[data-testid="rate-card-line-row-claude-haiku-5-5"]')
    expect(haiku.findAll('td').map((c) => c.text())).toEqual(['$0.10', 'Fallback', 'No line'])
  })

  const refreshed = (over: Record<string, unknown> = {}) => ({
    reference_only: false,
    status: { kind: 'refreshed', at: '2026-12-22T05:50:00.000Z' },
    list: null,
    held: [],
    ...over,
  })
  const set = (ls: RateCardLine[], hand: string | null) => ls.map((l) => ({ ...l, hand_set_at: hand }))
  const SONNET = 'claude-sonnet-5-5'

  it('says when prices were refreshed, tags a wholly Auto model, and names a hand-set one that differs', async () => {
    const { w } = mountWith(async () => ({
      rate_card_id: CARD,
      lines: [
        ...set(lines('claude-opus-5-5', OPUS), null),
        ...set(lines(SONNET, OPUS).slice(0, 1), '2026-12-03'),
        ...set(lines(SONNET, OPUS).slice(1), null),
        ...set(lines(null, FALLBACK), '2026-01-01'),
      ],
      refresh: refreshed({ list: { current: true, as_of: '2026-12-22T05:50:00.000Z', prices: [{ model: SONNET, unit: 'input', cost: '2' }] } }),
    }))
    await flushPromises()
    const status = w.get(`[data-testid="rate-refresh-status-${CARD}"]`)
    expect(status.text()).toBe('Prices last refreshed 22 Dec 2026 05:50 UTC')
    expect(status.classes()).not.toContain('text-rag-red')
    expect(w.get('[data-testid="rate-card-line-row-claude-opus-5-5"] th').text()).toContain('Auto')
    expect(w.get(`[data-testid="rate-card-line-row-${SONNET}"] th`).text()).not.toContain('Auto')
    expect(w.get('[data-testid="rate-card-line-row-any"] th').text()).not.toContain('Auto')
    expect(w.get(`[data-testid="rate-card-hand-set-${SONNET}"]`).text()).toBe(
      'Rates differ from the list price: input $4.00 (set by hand 3 Dec 2026). List price now: input $2.00',
    )
    expect(w.findAll('button')).toHaveLength(0)
  })

  it('shows a failure in the failure style, and the Copilot line on the Copilot card only', async () => {
    const { w } = mountWith(async () => ({
      rate_card_id: CARD,
      lines: [],
      refresh: refreshed({ reference_only: true, status: { kind: 'failed', at: '2026-12-22T05:50:00.000Z', reason: 'invalid', refreshed_before: false } }),
    }))
    await flushPromises()
    const status = w.get(`[data-testid="rate-refresh-status-${CARD}"]`)
    expect(status.text()).toBe("Last refresh failed 22 Dec 2026: the file didn't have the prices we expect. Using the prices already on the card")
    expect(status.classes()).toContain('text-rag-red')
    expect(w.get(`[data-testid="rate-refresh-reference-${CARD}"]`).text()).toBe(
      "Reference prices. Copilot usage is costed from GitHub's billed credits, not from these lines.",
    )
  })

  it('shows a region admin none of the refresh parts', async () => {
    const { w } = mountWith(async () => ({ rate_card_id: CARD, lines: lines('claude-opus-5-5', OPUS) }))
    await flushPromises()
    expect(w.html()).not.toContain('rate-refresh')
    expect(w.text()).not.toContain('Auto')
  })

  const HELD = { id: '9a1e0000-0000-4000-8000-0000000000e1', model: 'claude-opus-5-5', unit: 'output', old_cost_usd: '20.00000000', proposed_cost_usd: '100.00000000', reason: 'moved' }
  const ZERO = { id: '9a1e0000-0000-4000-8000-0000000000e2', model: 'claude-new-1', unit: 'input', old_cost_usd: null, proposed_cost_usd: '0.00000000', reason: 'not-positive' }
  const BELOW = { ...ZERO, id: '9a1e0000-0000-4000-8000-0000000000e3', unit: 'output', proposed_cost_usd: '-1.00000000' }
  const withHeld = (held: unknown[], ls: RateCardLine[] = lines('claude-opus-5-5', OPUS)) => ({ rate_card_id: CARD, lines: set(ls, null), refresh: refreshed({ held }) })

  it('lists each held change with the old and proposed price and why, and never offers to accept a price below zero', async () => {
    const { w } = mountWith(async () => withHeld([HELD, ZERO, BELOW]))
    await flushPromises()
    const text = (id: string) => w.get(`[data-testid="rate-refresh-held-row-${id}"]`).text().replace(/\s+/g, ' ')
    expect(text(HELD.id)).toContain('Opus 5.5, output claude-opus-5-5 Now $20.00, proposed $100.00')
    expect(text(HELD.id)).toContain('More than doubled or halved')
    expect(text(ZERO.id)).toContain('Now Not priced, proposed $0.00')
    expect(text(ZERO.id)).toContain('Zero or less')
    expect(text(BELOW.id)).toContain('proposed -$1.00')
    expect(w.find(`[data-testid="rate-refresh-accept-${BELOW.id}"]`).exists()).toBe(false)
    expect(w.find(`[data-testid="rate-refresh-dismiss-${BELOW.id}"]`).exists()).toBe(true)
  })

  it('tells two held models with the same display name apart, on the row and on both buttons', async () => {
    const TWINS = ['gpt-4', 'gpt-4-0613'].map((model, i) => ({ ...HELD, id: `9a1e0000-0000-4000-8000-0000000000f${i}`, model }))
    const { w } = mountWith(async () => withHeld(TWINS))
    await flushPromises()
    for (const part of ['held-row', 'accept', 'dismiss']) {
      const [a, b] = TWINS.map((h) => w.get(`[data-testid="rate-refresh-${part}-${h.id}"]`).text())
      expect(a, part).toMatch(/gpt-4(?!-)/)
      expect(b, part).toContain('gpt-4-0613')
    }
  })

  it('says Fallback, not Not priced, for a held new model the fallback line prices', async () => {
    const { w } = mountWith(async () => withHeld([ZERO], lines(null, FALLBACK)))
    await flushPromises()
    expect(w.get(`[data-testid="rate-refresh-held-row-${ZERO.id}"]`).text().replace(/\s+/g, ' ')).toContain('Now Fallback, proposed $0.00')
  })

  it('accepts a held change and hands the page the new card', async () => {
    const NEW = '9a1e0000-0000-4000-8000-0000000000d9'
    const { w, fetchMock } = mountWith(async (url) => (url.includes('/held/') ? { rate_card_id: NEW } : withHeld([HELD])))
    await flushPromises()
    await w.get(`[data-testid="rate-refresh-accept-${HELD.id}"]`).trigger('click')
    await flushPromises()
    expect(fetchMock).toHaveBeenCalledWith(`/api/v1/admin/rate-cards/held/${HELD.id}`, { method: 'POST', body: { action: 'accept' } })
    expect(w.emitted('replaced')).toEqual([[NEW]])
    expect(w.emitted('decided')).toBeUndefined()
  })

  it('reads the card again after a dismissal, and after a refusal, whose reason it keeps on screen', async () => {
    let refuse = false
    let held: unknown[] = [HELD, ZERO]
    const { w } = mountWith(async (url) => {
      if (!url.includes('/held/')) return withHeld(held)
      if (refuse) throw { data: { data: { detail: 'This change is no longer waiting.' } } }
      held = [ZERO]
      return { rate_card_id: null }
    })
    await flushPromises()
    await w.get(`[data-testid="rate-refresh-dismiss-${HELD.id}"]`).trigger('click')
    await flushPromises()
    expect(w.find(`[data-testid="rate-refresh-held-row-${HELD.id}"]`).exists()).toBe(false)
    expect(w.emitted('decided')).toHaveLength(1)
    refuse = true
    held = []
    await w.get(`[data-testid="rate-refresh-accept-${ZERO.id}"]`).trigger('click')
    await flushPromises()
    expect(w.get('[role="alert"]').text()).toBe('This change is no longer waiting.')
    expect(w.find(`[data-testid="rate-refresh-held-${CARD}"]`).exists()).toBe(false)
    expect(w.emitted('replaced')).toBeUndefined()
    expect(w.emitted('decided')).toHaveLength(2)
  })

  const model = (n: number) => `gpt-${String(n).padStart(3, '0')}`
  const manyModels = (n: number, hand: (i: number) => string | null = () => null): RateCardLine[] =>
    Array.from({ length: n }, (_, i) => ({ unit: 'input', unit_qty: '1000000', unit_cost_usd: '1.00000000', model: model(i), hand_set_at: hand(i) }))
  const rowKeys = (w: ReturnType<typeof mountWith>['w']) =>
    w.findAll('[data-testid^="rate-card-line-row-"]').map((r) => r.attributes('data-testid')!.replace('rate-card-line-row-', ''))

  it('shows the first ten of many models, a hand-set one first and the fallback always, until Show all', async () => {
    const { w } = mountWith(async () => ({
      rate_card_id: CARD,
      lines: [...manyModels(121, (i) => (i === 120 ? '2026-12-03' : null)), ...set(lines(null, FALLBACK), '2026-01-01')],
      refresh: refreshed(),
    }))
    await flushPromises()
    const firstTen = [model(120), ...Array.from({ length: 9 }, (_, i) => model(i)), 'any']
    expect(rowKeys(w)).toEqual(firstTen)
    expect(w.text()).toContain('Showing 10 of 121 models.')
    const more = w.get(`[data-testid="rate-card-lines-more-${CARD}"]`)
    expect(more.element.tagName).toBe('BUTTON')
    expect(more.text()).toBe('Show all (121)')
    expect(more.attributes('aria-expanded')).toBe('false')
    expect(w.get(`#${more.attributes('aria-controls')}`).element.tagName).toBe('TABLE')

    await more.trigger('click')
    expect(rowKeys(w)).toHaveLength(122)
    expect(more.text()).toBe('Show fewer')
    expect(more.attributes('aria-expanded')).toBe('true')
    await more.trigger('click')
    expect(rowKeys(w)).toEqual(firstTen)
  })

  it('has no Show all with ten models', async () => {
    const { w } = mountWith(async () => ({ rate_card_id: CARD, lines: [...manyModels(10), ...lines(null, FALLBACK)] }))
    await flushPromises()
    expect(rowKeys(w)).toHaveLength(11)
    expect(w.find(`[data-testid="rate-card-lines-more-${CARD}"]`).exists()).toBe(false)
  })

  it('says so when the card has no lines', async () => {
    const { w } = mountWith(async () => ({ rate_card_id: CARD, lines: [] }))
    await flushPromises()
    expect(w.get(`[data-testid="rate-card-lines-empty-${CARD}"]`).text()).toBe('This card has no lines, so it prices nothing.')
    expect(w.find('table').exists()).toBe(false)
  })

  it('shows the error with a Retry that loads the lines again', async () => {
    let fail = true
    const { w, fetchMock } = mountWith(async () => {
      if (fail) throw new Error('boom')
      return { rate_card_id: CARD, lines: lines('claude-opus-5-5', OPUS) }
    })
    await flushPromises()
    const err = w.get(`[data-testid="rate-card-lines-error-${CARD}"]`)
    expect(err.attributes('role')).toBe('alert')
    expect(err.text()).toContain("Couldn't load this card's lines")
    expect(w.find('table').exists()).toBe(false)
    fail = false
    await w.get(`[data-testid="rate-card-lines-error-${CARD}-retry"]`).trigger('click')
    await flushPromises()
    expect(fetchMock).toHaveBeenCalledTimes(2)
    expect(w.find(`[data-testid="rate-card-lines-error-${CARD}"]`).exists()).toBe(false)
    expect(w.findAll('tbody tr')).toHaveLength(1)
  })
})
