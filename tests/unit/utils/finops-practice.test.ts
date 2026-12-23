import { describe, expect, it } from 'vitest'
import {
  changeWords,
  practiceValue,
  shareCounts,
  shareText,
  shareView,
  toolColour,
  toolUseNote,
  trendAbsentText,
  trendProgress,
  trendRuns,
  trendShape,
  trendSummary,
} from '../../../app/utils/finops-practice'
import { PRACTICE_TOOLS } from '../../../shared/finops/practice'
import { NO_POINTS, NOBODY, TOO_FEW, WEEKS, shareCell, straight } from '../finops/practice-fixture'

const SINCE = '2026-09-27'
const BOX = { width: 108, height: 32, pad: 4 }

describe('a figure in words', () => {
  it('rounds a share, and never rounds some to none or most to all', () => {
    expect([0, 0.004, 0.006, 0.046, 0.46, 0.994, 0.997, 1].map(shareText)).toEqual(['0%', '<1%', '1%', '5%', '46%', '99%', '>99%', '100%'])
  })

  it('writes a cost in dollars and cents', () => {
    expect(practiceValue('usd', 11.2)).toBe('$11.20')
    expect(practiceValue('share', 0.63)).toBe('63%')
  })
})

describe('a change in words', () => {
  it('names the direction, the size and the week, and judges it by which way is better', () => {
    expect(changeWords('share', 'down', 0.46, { by: -0.07, sinceWeek: SINCE })).toEqual({ text: 'down 7 points since 27 Sep', verdict: 'better' })
    expect(changeWords('share', 'up', 0.46, { by: -0.07, sinceWeek: SINCE })?.verdict).toBe('worse')
    expect(changeWords('usd', 'down', 11.2, { by: 1.1, sinceWeek: SINCE })).toEqual({ text: 'up $1.10 since 27 Sep', verdict: 'worse' })
  })

  it('says about the same under 2 points, and from 2 points on names the change', () => {
    const same = { text: 'about the same since 27 Sep', verdict: null }
    for (const by of [0, 0.3 - 0.1 - 0.2, 0.004, -0.01, 0.0199]) expect(changeWords('share', 'down', 0.5, { by, sinceWeek: SINCE }), String(by)).toEqual(same)
    expect(changeWords('share', 'down', 0.48, { by: 0.48 - 0.5, sinceWeek: SINCE })?.text).toBe('down 2 points since 27 Sep')
    expect(changeWords('share', 'up', 0.52, { by: 0.52 - 0.5, sinceWeek: SINCE })).toEqual({ text: 'up 2 points since 27 Sep', verdict: 'better' })
  })

  it('says about the same under 2% of the earlier cost, or when the change is no cent', () => {
    const same = { text: 'about the same since 27 Sep', verdict: null }
    expect(changeWords('usd', 'down', 10.19, { by: 0.19, sinceWeek: SINCE })).toEqual(same)
    expect(changeWords('usd', 'down', 10.2, { by: 0.2, sinceWeek: SINCE })).toEqual({ text: 'up $0.20 since 27 Sep', verdict: 'worse' })
    expect(changeWords('usd', 'down', 0.02, { by: -0.004, sinceWeek: SINCE })).toEqual(same)
    expect(changeWords('usd', 'down', 3, { by: 3, sinceWeek: SINCE })?.text).toBe('up $3.00 since 27 Sep')
  })

  it('has no words without a change', () => {
    expect(changeWords('share', 'down', 0.5, null)).toBeNull()
  })
})

describe('who used a tool', () => {
  it('counts the people whose use sends the detail, out of everyone who used it', () => {
    expect(toolUseNote({ active: 61, anyUse: 142 })).toBe('61 of 142 people who used it send this detail')
    expect(toolUseNote({ active: 1, anyUse: 1 })).toBe('1 of 1 person who used it sends this detail')
    expect(toolUseNote({ active: 0, anyUse: 4 })).toBe('0 of 4 people who used it send this detail')
  })

  it('never shows more people sending detail than people who used it', () => {
    expect(toolUseNote({ active: 12, anyUse: 9 })).toBe('12 of 12 people who used it send this detail')
    expect(toolUseNote({ active: 3, anyUse: 0 })).toBe('3 of 3 people who used it send this detail')
  })

  it('says when nobody used it', () => {
    expect(toolUseNote({ active: 0, anyUse: 0 })).toBe('Nobody used it in these 28 days')
  })
})

describe('the counts under a share', () => {
  it('gives the people judged and the people who used it too little', () => {
    expect(shareCounts(shareCell())).toEqual(['96 of 210 people with enough data to judge', '72 more were active, but without enough data to judge'])
    expect(shareCounts(shareCell({ judged: 210, active: 211 }))[1]).toBe('1 more was active, but without enough data to judge')
    expect(shareCounts(shareCell({ judged: 210, active: 210 }))).toHaveLength(1)
  })

  it('never says how many of a small group show the habit', () => {
    expect(shareCounts(TOO_FEW)).toEqual(['3 people with enough data to judge, at least 5 needed', '9 more were active, but without enough data to judge'])
  })

  it('tells people with too little use from nobody at all', () => {
    expect(shareCounts(NOBODY)).toEqual(['7 people were active, but without enough data to judge'])
    expect(shareCounts({ ...NOBODY, active: 0 })).toEqual(['Nobody sent this detail in these 28 days'])
  })

  it('shows no figure when the state is ok and the value is missing', () => {
    expect(shareView(shareCell({ value: null }))).toBe('nobody')
    expect(shareView(shareCell({ value: 0 }))).toBe('figure')
    expect(shareView({ ...TOO_FEW, value: 0.6 })).toBe('too-few')
  })
})

describe('the trend line', () => {
  it('is one unbroken line with a dot on the last week', () => {
    const s = trendShape(WEEKS, straight(0.53, 0.46), 'share', BOX)
    expect(s.lines).toHaveLength(1)
    expect(s.lines[0]!.split(' ')).toHaveLength(13)
    expect(s.dots).toEqual([{ x: '104.0', y: s.lines[0]!.split(',').at(-1) }])
  })

  it('starts where the data starts and keeps the empty weeks as space', () => {
    const points = [...NO_POINTS.slice(0, 9), 0.4, 0.38, 0.35, 0.31]
    const s = trendShape(WEEKS, points, 'share', BOX)
    expect(s.lines[0]!.split(' ')).toHaveLength(4)
    expect(s.lines[0]!.startsWith('79.0,')).toBe(true)
  })

  it('breaks at a week with no figure, and draws a week on its own as a dot', () => {
    const points = straight(0.3, 0.4).map((v, i) => (i === 3 || i === 5 ? null : v))
    expect(trendRuns(WEEKS, points).map((r) => r.map((p) => p.index))).toEqual([[0, 1, 2], [4], [6, 7, 8, 9, 10, 11, 12]])
    const s = trendShape(WEEKS, points, 'share', BOX)
    expect(s.lines).toHaveLength(2)
    expect(s.dots).toHaveLength(2)
  })

  it('draws a real zero as a value and stays inside its box when nothing moves', () => {
    const s = trendShape(WEEKS, WEEKS.map(() => 0), 'share', BOX)
    const ys = s.lines[0]!.split(' ').map((p) => Number(p.split(',')[1]))
    expect(new Set(ys)).toEqual(new Set([28]))
  })

  it('keeps every point inside the box for shares and dollars', () => {
    for (const [unit, points] of [['share', straight(0.02, 1)], ['usd', straight(250, 3)]] as const) {
      const ys = trendShape(WEEKS, points, unit, BOX).lines[0]!.split(' ').map((p) => Number(p.split(',')[1]))
      expect(Math.min(...ys)).toBeGreaterThanOrEqual(BOX.pad)
      expect(Math.max(...ys)).toBeLessThanOrEqual(BOX.height - BOX.pad)
    }
  })

  it('treats a week the server left off the end as having no figure', () => {
    expect(trendRuns(WEEKS, [0.2, 0.3]).flat()).toHaveLength(2)
    expect(trendShape(WEEKS, [], 'share', BOX)).toEqual({ lines: [], dots: [] })
  })
})

describe('the trend in words', () => {
  it('gives the first and last value with their weeks', () => {
    expect(trendSummary(WEEKS, straight(0.53, 0.46), 'share')).toBe('Weekly trend: from 53% on 27 Sep 2026 to 46% on 20 Dec 2026.')
    expect(trendSummary(WEEKS, straight(12.3, 11.2), 'usd')).toBe('Weekly trend: from $12.30 on 27 Sep 2026 to $11.20 on 20 Dec 2026.')
  })

  it('says how many weeks have no figure', () => {
    expect(trendSummary(WEEKS, [...NO_POINTS.slice(0, 11), 0.5, 0.4], 'share')).toBe('Weekly trend: from 50% on 13 Dec 2026 to 40% on 20 Dec 2026. No figure for 11 of 13 weeks.')
  })

  it('claims no trend from one week, and has no words for none', () => {
    expect(trendSummary(WEEKS, [...NO_POINTS.slice(0, 12), 0.4], 'share')).toBe('Weekly trend: 40% on 20 Dec 2026, the only week with a figure so far.')
    expect(trendSummary(WEEKS, NO_POINTS, 'share')).toBe('')
  })

  it('blames missing use only when every week has been worked out', () => {
    expect(trendAbsentText(0)).toBe('No trend yet. No week so far has enough data to show.')
    expect(trendAbsentText(4)).toBe('No trend yet. Some weeks are still being worked out.')
  })

  it('counts the weeks that are done', () => {
    expect(trendProgress(13, 9)).toBe('4 of 13 weeks of trend are worked out. The rest follow within hours.')
    expect(trendProgress(13, 12)).toBe('1 of 13 weeks of trend is worked out. The rest follow within hours.')
  })
})

describe('the tool colours', () => {
  it('gives each tool its own lane colour', () => {
    expect(PRACTICE_TOOLS.map(toolColour)).toEqual(['var(--lane-claude)', 'var(--lane-copilot)', 'var(--lane-openai)'])
  })
})
