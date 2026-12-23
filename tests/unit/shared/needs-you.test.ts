import { describe, it, expect } from 'vitest'
import { copilotMayBeMissing, figuresIncomplete, needsYou, sourceState, type NeedsYouSources } from '../../../shared/usage/needs-you'

const quiet = (): NeedsYouSources => ({
  inbox: { state: 'ok', unread: 0 },
  ask: { state: 'ok', asked: false },
  tools: { state: 'ok', stopped: 0 },
  figures: { state: 'ok', late: false, incomplete: false },
  flags: { state: 'ok', open: 0 },
})
const SOURCES = ['inbox', 'ask', 'tools', 'figures', 'flags'] as const

describe('needsYou', () => {
  it('says "Nothing needs you." only when every source has answered and has nothing', () => {
    expect(needsYou(quiet())).toEqual({ count: 0, phrase: 'Nothing needs you.' })
  })

  it.each(SOURCES.flatMap((s) => [[s, 'loading'], [s, 'failed']] as const))('says nothing while %s is %s', (source, state) => {
    const s = quiet()
    s[source].state = state
    expect(needsYou(s).phrase).toBeNull()
  })

  it('never claims nothing while the server has not said whether the person is asked', () => {
    const s = quiet()
    s.ask.asked = null
    expect(needsYou(s).phrase).toBeNull()
  })

  it.each(['late', 'incomplete'] as const)('never claims nothing while figures are %s', (key) => {
    const s = quiet()
    s.figures[key] = true
    expect(needsYou(s).phrase).toBeNull()
  })

  it.each([
    ['an inbox item', (s: NeedsYouSources) => (s.inbox.unread = 1)],
    ['the ask', (s: NeedsYouSources) => (s.ask.asked = true)],
    ['a stopped tool', (s: NeedsYouSources) => (s.tools.stopped = 1)],
    ['an open flag', (s: NeedsYouSources) => (s.flags.open = 1)],
  ])('counts %s', (_n, set) => {
    const s = quiet()
    set(s)
    expect(needsYou(s).phrase).toBe('One thing needs you.')
  })

  it('adds them up', () => {
    const s = quiet()
    s.inbox.unread = 2
    s.tools.stopped = 1
    expect(needsYou(s).phrase).toBe('3 things need you.')
  })

  it('still counts what it knows when figures are late or the ask is unanswered', () => {
    const s = quiet()
    s.inbox.unread = 1
    s.ask.asked = null
    s.figures.late = true
    expect(needsYou(s).phrase).toBe('One thing needs you.')
  })
})

describe('sourceState', () => {
  it('is ok only on success with no error', () => {
    expect(sourceState('success', false)).toBe('ok')
    expect(sourceState('success', true)).toBe('failed')
    expect(sourceState('error', false)).toBe('failed')
    expect(sourceState('pending', false)).toBe('loading')
    expect(sourceState('idle', false)).toBe('loading')
  })
})

describe('figuresIncomplete', () => {
  it('is true for unpriced Codex usage only', () => {
    expect(figuresIncomplete(null)).toBe(false)
    expect(figuresIncomplete({ codex: { pricing: 'estimated' } })).toBe(false)
    for (const pricing of ['partial-estimate', 'partial-reported', 'rate-unavailable']) {
      expect(figuresIncomplete({ codex: { pricing } })).toBe(true)
    }
    expect(figuresIncomplete({ codex_provider: { cost_usd: null } })).toBe(true)
    expect(figuresIncomplete({ codex_provider: { cost_usd: '1.00' } })).toBe(false)
  })

  it('is true when any row beside the total is only a floor, so the total never reads firm above it', () => {
    const rows = [{ mine_at_least_usd: undefined }]
    expect(figuresIncomplete({ buckets: [{}], unallocated: {}, where_it_went: { rows } })).toBe(false)
    expect(figuresIncomplete({ buckets: [{}, { at_least_usd: '0.00' }] })).toBe(true)
    expect(figuresIncomplete({ unallocated: { at_least_usd: '3.00' } })).toBe(true)
    expect(figuresIncomplete({ where_it_went: { rows, untagged_at_least_usd: '0.00' } })).toBe(true)
    expect(figuresIncomplete({ where_it_went: { rows: [...rows, { mine_at_least_usd: '1.00' }] } })).toBe(true)
  })
})

describe('copilotMayBeMissing', () => {
  const complete = { applicable: true, connected: 2, denominator: 2 }
  it.each([
    ['not connected everywhere', { ...complete, connected: 1 }, true],
    ['an unknown number of organisations', { ...complete, denominator: null }, true],
    ['a failed read', { applicable: false, connected: 0, denominator: null, readFailed: true }, true],
    ['not sent', null, true],
    ['complete', complete, false],
    ['no GitHub enterprise at all', { applicable: false, connected: 0, denominator: null }, false],
  ])('%s', (_n, coverage, expected) => {
    expect(copilotMayBeMissing({ own_copilot_usage: true, coverage })).toBe(expected)
    expect(copilotMayBeMissing({ own_copilot_usage: false, coverage })).toBe(false)
    expect(copilotMayBeMissing({ coverage })).toBe(false)
  })
})
