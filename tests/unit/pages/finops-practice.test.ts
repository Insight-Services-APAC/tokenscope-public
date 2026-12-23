// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { reactive, ref } from 'vue'
import { mount } from '@vue/test-utils'
import PracticePage from '../../../app/pages/finops/practice.vue'
import { HABIT_DEFINITIONS, PRACTICE_HABITS, PRACTICE_TOOLS, type PracticeBody } from '../../../shared/finops/practice'
import { NO_POINTS, REGION, WEEKS, practiceBody } from '../finops/practice-fixture'

const route = reactive<{ query: Record<string, string> }>({ query: {} })
const replace = vi.fn()
const refresh = vi.fn()
let reply: { body: PracticeBody } | { code: number } | 'pending'

beforeEach(() => {
  route.query = {}
  replace.mockReset()
  refresh.mockReset()
  reply = { body: practiceBody() }
  vi.stubGlobal('definePageMeta', () => undefined)
  vi.stubGlobal('useHead', () => undefined)
  vi.stubGlobal('useRoute', () => route)
  vi.stubGlobal('useRouter', () => ({ replace }))
  vi.stubGlobal('useLazyFetch', () => ({
    data: ref(typeof reply === 'object' && 'body' in reply ? reply.body : undefined),
    error: ref(typeof reply === 'object' && 'code' in reply ? { statusCode: reply.code } : undefined),
    status: ref(reply === 'pending' ? 'pending' : 'body' in reply ? 'success' : 'error'),
    refresh,
  }))
})
afterEach(() => vi.unstubAllGlobals())

const SET_APART = new Set(['P', 'DIV', 'SPAN', 'H2'])

function wordsOf(node: Node): string {
  return [...node.childNodes]
    .map((n) => {
      if (n.nodeType === n.TEXT_NODE) return n.textContent ?? ''
      return n.nodeType === n.ELEMENT_NODE ? `${wordsOf(n)}${SET_APART.has(n.nodeName) ? ' ' : ''}` : ''
    })
    .join('')
}

function open(over?: Partial<PracticeBody>) {
  if (over) reply = { body: practiceBody(over) }
  const w = mount(PracticePage, { global: { stubs: { NuxtLink: true } } })
  const get = (id: string) => w.get(`[data-testid="${id}"]`)
  return {
    w,
    get,
    has: (id: string) => w.find(`[data-testid="${id}"]`).exists(),
    text: (id: string) => wordsOf(get(id).element).replace(/\s+/g, ' ').trim(),
    lines: (id: string) => get(id).findAll('[data-testid="practice-trend-line"]').map((l) => l.attributes('points')!.split(' ').length),
  }
}

describe('the Practice page before it has figures', () => {
  it('says it is reading, and shows no figure and no export', () => {
    reply = 'pending'
    const { text, has } = open()
    expect(text('practice-loading')).toBe('Reading the practice figures.')
    expect(has('practice-habits')).toBe(false)
    expect(has('practice-export')).toBe(false)
  })

  it('offers to read again when it fails', async () => {
    reply = { code: 500 }
    const { get, has } = open()
    expect(has('practice-habits')).toBe(false)
    await get('fetch-error-retry').trigger('click')
    expect(refresh).toHaveBeenCalledTimes(1)
  })

  it('says when figures appear, and keeps the scope picker', () => {
    const { text, has } = open({ clock: { today: '2026-12-23', settledThrough: '2026-12-22', day: null, windowStart: null } })
    expect(text('practice-empty')).toContain('No practice figures yet')
    expect(text('practice-empty')).toContain('They appear within a few hours.')
    expect(has('practice-scope')).toBe(true)
    expect(has('practice-export')).toBe(false)
    expect(has('practice-habits')).toBe(false)
  })
})

describe('the scope of the Practice page', () => {
  it('reads and exports the whole organisation, and puts a picked region in the address', async () => {
    const { get, text } = open()
    expect(get('practice-export').attributes('href')).toBe('/api/v1/finops/practice/export')
    expect(get('practice-export').attributes('download')).toBeDefined()
    expect(text('finops-practice')).toContain('for the whole organisation')
    await get('practice-scope').setValue(REGION.id)
    expect(replace).toHaveBeenCalledWith({ query: { region: REGION.id } })
  })

  it('names the region in the address and exports the same one', () => {
    route.query = { region: REGION.id }
    const { get, text } = open()
    expect(get('practice-export').attributes('href')).toBe(`/api/v1/finops/practice/export?region=${REGION.id}`)
    expect(text('finops-practice')).toContain(`for ${REGION.name}`)
  })

  it('gives the 28 days it covers as days, not as local time', () => {
    expect(open().text('practice-window')).toBe('Period Last 28 settled days · 25 Nov to 22 Dec')
  })
})

describe('the figures at the top', () => {
  it('says "at least" and compares nothing when some usage has no price, and Unknown when none has', () => {
    const floor = { value: 11.2, points: NO_POINTS, change: null, lowerBound: true }
    const { get, text } = open({ costPerDevDay: floor })
    expect(text('practice-cost')).toContain('at least $11.20')
    expect(text('practice-cost')).toContain('Some usage has no price yet')
    expect(get('practice-cost').find('svg').exists()).toBe(false)
    expect(open({ costPerDevDay: { ...floor, value: null } }).text('practice-cost')).toContain('Unknown')
  })

  it('says so when the figures stop before the last settled day', () => {
    const { text } = open({ clock: { today: '2026-12-23', settledThrough: '2026-12-22', day: '2026-12-18', windowStart: '2026-11-21' } })
    expect(text('practice-behind')).toBe('These figures run to 18 Dec. The days since then are not worked out yet.')
    expect(text('practice-window')).toBe('Period 28 days · 21 Nov to 18 Dec')
    expect(open({}).has('practice-behind')).toBe(false)
  })

  it('shows people, cost and frontier share with their change', () => {
    const { text } = open()
    expect(text('practice-active')).toContain('286')
    expect(text('practice-cost')).toContain('$11.20')
    expect(text('practice-cost')).toContain('down $1.10 since 27 Sep, better')
    expect(text('practice-frontier')).toContain('63%')
    expect(text('practice-frontier')).toContain('down 7 points since 27 Sep, better')
    expect(text('practice-frontier')).toContain('of priced spend on models with a known tier')
  })

  it('says no data instead of a zero, and draws no line for it', () => {
    const none = { value: null, points: NO_POINTS, change: null }
    const { get, text } = open({ costPerDevDay: { ...none, lowerBound: false }, frontierShare: none })
    expect(text('practice-cost')).toContain('No data')
    expect(text('practice-cost')).not.toContain('$')
    expect(text('practice-frontier')).not.toContain('%')
    expect(get('practice-cost').find('svg').exists()).toBe(false)
  })

  it('says how much of the trend is worked out while weeks are pending, and not after', () => {
    expect(open({ weeksPending: 9 }).text('practice-weeks-pending')).toBe('4 of 13 weeks of trend are worked out. The rest follow within hours.')
    expect(open({ weeksPending: 0 }).has('practice-weeks-pending')).toBe(false)
  })
})

describe('the habits table', () => {
  it('has a column for each tool and a row for each habit, with real headers', () => {
    const { w, get } = open()
    expect(w.findAll('thead th').every((h) => h.attributes('scope') === 'col')).toBe(true)
    expect(w.findAll('tbody th').every((h) => h.attributes('scope') === 'row')).toBe(true)
    expect(w.findAll('tbody tr')).toHaveLength(PRACTICE_HABITS.length + 1)
    expect(w.findAll('tbody td')).toHaveLength((PRACTICE_HABITS.length + 1) * PRACTICE_TOOLS.length)
    expect(get('practice-scroll').classes()).toContain('relative')
    expect(get('practice-scroll').attributes('tabindex')).toBe('0')
  })

  it('says who used each tool, and never more sending detail than using it', () => {
    const { text, get } = open()
    expect(text('practice-tool-claude-code')).toContain('61 of 142 people who used it send this detail')
    expect(text('practice-tool-copilot-interactive')).toContain('12 of 12 people')
    expect(text('practice-tool-codex')).toContain('First used 17 Dec')
    expect(get('practice-tool-claude-code').find('[data-testid="practice-tool-first"]').exists()).toBe(false)
  })

  it('names the habit, its lever and what enough data means', () => {
    const { text, get } = open()
    const row = text('practice-row-subagent-model')
    expect(row).toContain(HABIT_DEFINITIONS['subagent-model'].name)
    expect(row).toContain('Lever: Subagents on a cheaper model')
    expect(row).toContain('Enough data: at least $20 of subagent spend')
    expect(get('practice-row-cache-hit-rate').find('[data-testid="practice-lever"]').exists()).toBe(false)
    expect(get('practice-row-cache-hit-rate').find('[data-testid="practice-enough"]').exists()).toBe(false)
  })

  it('shows a share with its trend, change, counts and source', () => {
    const { get, text, lines } = open()
    const id = 'practice-cell-model-routing-claude-code'
    expect(text(id)).toBe(
      '46% down 7 points since 27 Sep, better 96 of 210 people with enough data to judge 72 more were active, but without enough data to judge From Claude Code request telemetry',
    )
    expect(lines(id)).toEqual([WEEKS.length])
    expect(get(id).get('svg').attributes('role')).toBe('img')
    expect(get(id).get('svg').attributes('aria-label')).toBe('Weekly trend: from 53% on 27 Sep 2026 to 46% on 20 Dec 2026.')
  })

  it('shows no percentage and no line for a group too small to judge, or with nobody to judge', () => {
    const { get, text } = open()
    for (const [id, words] of [
      ['practice-cell-model-routing-copilot-interactive', 'Too small to judge'],
      ['practice-cell-model-routing-codex', 'Not enough data to judge yet'],
    ] as const) {
      expect(text(id)).toContain(words)
      expect(get(id).html()).not.toContain('%')
      expect(get(id).find('svg').exists()).toBe(false)
    }
    expect(text('practice-cell-model-routing-copilot-interactive')).toContain('9 more were active')
    expect(text('practice-cell-model-routing-codex')).toContain('7 people were active')
  })

  it('says what is not collected, with no figure', () => {
    const { text, get } = open()
    const id = 'practice-cell-context-full-codex'
    expect(text(id)).toBe('Not collected by TokenScope TokenScope does not read how full the context window is in Codex.')
    expect(get(id).find('[data-testid="practice-source"]').exists()).toBe(false)
    expect(text('practice-grey-note')).toBe('A grey cell means TokenScope does not have the signal, not that the habit is absent.')
  })

  it('breaks the line at a week with no figure and starts it where the data starts', () => {
    const { lines } = open()
    expect(lines('practice-cell-context-full-copilot-interactive')).toEqual([5, 7])
    expect(lines('practice-cell-cache-reuse-codex')).toEqual([4])
  })

  it('says when a trend starts, or that its weeks are still pending, instead of drawing one', () => {
    const id = 'practice-cell-long-tasks-copilot-interactive'
    const { get, text } = open()
    expect(text(id)).toContain('37%')
    expect(text(id)).toContain('No trend yet. No week so far has enough data to show.')
    expect(get(id).find('svg').exists()).toBe(false)
    expect(open({ weeksPending: 13 }).text(id)).toContain('No trend yet. Some weeks are still being worked out.')
  })

  it('judges the hit rate the other way round, in words', () => {
    const { text } = open()
    expect(text('practice-cell-cache-hit-rate-claude-code')).toBe('61% up 6 points since 27 Sep, better From Claude Code request telemetry')
    expect(text('practice-cell-cache-hit-rate-copilot-interactive')).toContain('down 6 points since 27 Sep, worse')
    expect(text('practice-cell-context-full-copilot-interactive')).toContain('up 2 points since 27 Sep, worse')
    expect(text('practice-cell-cache-hit-rate-codex')).toBe('Not enough data to judge yet From Codex telemetry')
  })

  it('holds no em dash and no retired word', () => {
    const { w } = open({ weeksPending: 4 })
    expect(w.text()).not.toContain('\u2014')
    expect(w.text()).not.toMatch(/cost cent|proxy|stand-in/i)
  })
})
