import { describe, it, expect, vi } from 'vitest'
import {
  ALL_OFF,
  PREVIEW_FEATURES,
  PreviewFeaturesBody,
  onFeatures,
  parseOfferedPreviews,
} from '../../../shared/preview-features'
import { PREVIEW_FEATURE_COPY, aiBudgetSwitchEffect } from '../../../shared/preview-feature-copy'
import { hiddenWorkerNames, workerVisible } from '../../../server/workers/registry'
import { redactHiddenWorkers } from '../../../server/workers/registry-visibility'
import { PREVIEW_CHANGE_HANDLERS, runPreviewChangeHandlers, runPreviewOffHandlers } from '../../../server/preview/off-handlers'

describe('the words beside each switch', () => {
  it('every switch has a name and a line', () => {
    for (const f of PREVIEW_FEATURES) {
      expect(PREVIEW_FEATURE_COPY[f].name.length, f).toBeGreaterThan(3)
      expect(PREVIEW_FEATURE_COPY[f].what.length, f).toBeGreaterThan(10)
    }
  })

  it('ai-budget says to tell people and check notice and works-council duties, and never speaks of consent', () => {
    const before = PREVIEW_FEATURE_COPY['ai-budget'].before!
    expect(before).toContain('people who have never signed in')
    expect(before).toContain('tell your people')
    expect(before).toContain('notice and works-council duties')
    expect(before).not.toMatch(/consent|agree/i)
    expect(before).not.toMatch(/—|cost cent|platform admin/i)
  })

  it('ai-budget is one switch and names both things it turns on', () => {
    const c = PREVIEW_FEATURE_COPY['ai-budget']
    expect(c.name).toBe('Count everyone and One AI budget')
    for (const part of ['Count everyone (Assignments)', 'One AI budget', 'AI budget tab', 'Business Unit', 'tool cards in My usage', 'budget alerts']) {
      expect(c.what, part).toContain(part)
    }
    expect(`${c.name} ${c.what}`).not.toMatch(/—|cost cent/i)
  })

  it('there are exactly two switches, so the four combinations are the whole space', () => {
    expect([...PREVIEW_FEATURES]).toEqual(['m365-copilot', 'ai-budget'])
  })

  describe('ai-budget: what saving it the other way does to the figures', () => {
    const some = { assignments: 12, defaults: 1, people: 1240 }
    const none = { assignments: 0, defaults: 0, people: 0 }

    it('on: says usage comes off the projects, what stays, that figures change, and how much is placed today', () => {
      const line = aiBudgetSwitchEffect(true, some)!
      expect(line).toContain('Turning this off takes usage placed by assignments and default projects off those projects')
      expect(line).toContain('usage on a project that has ended, stay where they are')
      expect(line).toContain('Figures on project and Business Unit pages can change.')
      expect(line).toContain('Turning it on again puts it back.')
      expect(line).toContain('Today that is 12 assignments and the default projects of 1 person, 1,240 people in all.')
    })

    it('on, with nothing placed: still says what off would do', () => {
      const line = aiBudgetSwitchEffect(true, none)!
      expect(line).toContain('Turning this off takes usage placed')
      expect(line).toContain('Today nothing is placed that way.')
      expect(line).not.toMatch(/Figures/)
    })

    it('off, with something stored: says turning it on moves figures; one assignment is "1 assignment"', () => {
      const line = aiBudgetSwitchEffect(false, { assignments: 1, defaults: 0, people: 3 })!
      expect(line).toBe(
        'Turning this on puts usage back on the projects named by 1 assignment, 3 people in all. ' +
          'Figures on project and Business Unit pages can change.',
      )
      expect(aiBudgetSwitchEffect(false, { assignments: 0, defaults: 2, people: 2 })).toContain(
        'named by the default projects of 2 people. ',
      )
    })

    it('off, with nothing stored: says nothing (a first switch-on moves no figure)', () => {
      expect(aiBudgetSwitchEffect(false, none)).toBeNull()
    })

    it('names nobody and no amount, and keeps to the product words', () => {
      for (const line of [aiBudgetSwitchEffect(true, some)!, aiBudgetSwitchEffect(false, some)!]) {
        expect(line).not.toMatch(/—|cost cent|platform admin|\$/i)
      }
    })
  })
})

describe('parseOfferedPreviews: what NUXT_PREVIEW_FEATURES offers', () => {
  it('offers nothing when unset or empty (every public deployment)', () => {
    expect(parseOfferedPreviews(undefined)).toEqual([])
    expect(parseOfferedPreviews(null)).toEqual([])
    expect(parseOfferedPreviews('')).toEqual([])
    expect(parseOfferedPreviews(' , ')).toEqual([])
  })

  it('reads a comma list, trims, and keeps canonical order', () => {
    expect(parseOfferedPreviews('ai-budget, m365-copilot')).toEqual(['m365-copilot', 'ai-budget'])
    expect(parseOfferedPreviews('ai-budget')).toEqual(['ai-budget'])
  })

  it('ignores unknown names, so a typo offers nothing rather than failing boot', () => {
    expect(parseOfferedPreviews('m365copilot,ai_budget,everything')).toEqual([])
    expect(parseOfferedPreviews('m365-copilot,nope')).toEqual(['m365-copilot'])
  })
})

describe('onFeatures and the four combinations', () => {
  it.each([
    [{ 'm365-copilot': false, 'ai-budget': false }, []],
    [{ 'm365-copilot': true, 'ai-budget': false }, ['m365-copilot']],
    [{ 'm365-copilot': false, 'ai-budget': true }, ['ai-budget']],
    [{ 'm365-copilot': true, 'ai-budget': true }, ['m365-copilot', 'ai-budget']],
  ] as const)('%j -> %j', (switches, on) => {
    expect(onFeatures(switches)).toEqual(on)
  })

  it('ALL_OFF is off for every feature', () => {
    expect(PREVIEW_FEATURES.every((f) => ALL_OFF[f] === false)).toBe(true)
  })
})

describe('PreviewFeaturesBody', () => {
  it('accepts known switches only', () => {
    expect(PreviewFeaturesBody.safeParse({ 'ai-budget': true }).success).toBe(true)
    expect(PreviewFeaturesBody.safeParse({ 'ai-budget': 'yes' }).success).toBe(false)
    expect(PreviewFeaturesBody.safeParse({ other: true }).success).toBe(false)
  })
})

describe('workers of a preview feature are hidden while it is off', () => {
  const fleet = [{ name: 'plain' }, { name: 'ms-pull', preview: 'm365-copilot' as const }, { name: 'budget', preview: 'ai-budget' as const }]

  it('a worker with no preview is always visible', () => {
    expect(workerVisible({ name: 'plain' }, ALL_OFF)).toBe(true)
  })

  it.each([
    [{ 'm365-copilot': false, 'ai-budget': false }, ['ms-pull', 'budget']],
    [{ 'm365-copilot': true, 'ai-budget': false }, ['budget']],
    [{ 'm365-copilot': false, 'ai-budget': true }, ['ms-pull']],
    [{ 'm365-copilot': true, 'ai-budget': true }, []],
  ] as const)('switches %j hide %j', (switches, hidden) => {
    expect(hiddenWorkerNames(switches, fleet)).toEqual(hidden)
  })

  it('the registered preview workers are hidden while their own switch is off, and only they', () => {
    expect(hiddenWorkerNames(ALL_OFF).sort()).toEqual(['m365-credits-pull', 'm365-people-pull', 'm365-seats-read', 'usage-assignments'])
    expect(hiddenWorkerNames({ 'm365-copilot': true, 'ai-budget': false })).toEqual(['usage-assignments'])
    expect(hiddenWorkerNames({ 'm365-copilot': false, 'ai-budget': true }).sort()).toEqual(['m365-credits-pull', 'm365-people-pull', 'm365-seats-read'])
  })
})

describe('runPreviewOffHandlers', () => {
  it('runs the closers of exactly the switches turned off', async () => {
    const ms = vi.fn(async () => {})
    const budget = vi.fn(async () => {})
    const tx = {} as never
    await runPreviewOffHandlers(tx, ['ai-budget'], { 'm365-copilot': [ms], 'ai-budget': [budget] })
    expect(ms).not.toHaveBeenCalled()
    expect(budget).toHaveBeenCalledWith(tx)
  })
})

describe('runPreviewChangeHandlers', () => {
  it('runs the handler of exactly the switches that changed, with the new value, and returns what each did', async () => {
    const budget = vi.fn(async () => ({ people_changed: 7 }))
    const tx = {} as never
    const handlers = { 'm365-copilot': null, 'ai-budget': budget }
    expect(await runPreviewChangeHandlers(tx, [], handlers)).toEqual({})
    expect(budget).not.toHaveBeenCalled()
    expect(await runPreviewChangeHandlers(tx, [{ feature: 'm365-copilot', on: true }], handlers)).toEqual({})
    expect(
      await runPreviewChangeHandlers(tx, [{ feature: 'm365-copilot', on: true }, { feature: 'ai-budget', on: false }], handlers),
    ).toEqual({ 'ai-budget': { people_changed: 7 } })
    expect(budget).toHaveBeenCalledWith(tx, false)
  })

  it('a handler that moved nothing leaves no entry for the audit row', async () => {
    const handlers = { 'm365-copilot': vi.fn(async () => ({})), 'ai-budget': null }
    expect(await runPreviewChangeHandlers({} as never, [{ feature: 'm365-copilot', on: false }], handlers)).toEqual({})
    expect(handlers['m365-copilot']).toHaveBeenCalledOnce()
  })

  it('ai-budget has one: its switch moves figures (server/assignments/switch.ts)', () => {
    expect(PREVIEW_CHANGE_HANDLERS['ai-budget']).toBeTypeOf('function')
    expect(PREVIEW_CHANGE_HANDLERS['m365-copilot']).toBeTypeOf('function')
  })
})

describe('redactHiddenWorkers: a visible run naming a hidden worker', () => {
  const run = {
    sent: 1,
    conditions: {
      'worker:ms-pull': { severity: 'critical', reason: 'failing' },
      'worker:plain': { severity: 'warning', reason: 'slow' },
      'telemetry-read': { severity: 'warning', reason: 'x' },
    },
  }

  it('drops the hidden worker\'s condition and keeps everything else', () => {
    expect(redactHiddenWorkers(run, ['ms-pull'])).toEqual({
      sent: 1,
      conditions: {
        'worker:plain': { severity: 'warning', reason: 'slow' },
        'telemetry-read': { severity: 'warning', reason: 'x' },
      },
    })
  })

  it('returns the result untouched when nothing is hidden or it has no conditions', () => {
    expect(redactHiddenWorkers(run, [])).toBe(run)
    expect(redactHiddenWorkers({ rows: 3 }, ['ms-pull'])).toEqual({ rows: 3 })
    expect(redactHiddenWorkers(null, ['ms-pull'])).toBeNull()
  })
})
