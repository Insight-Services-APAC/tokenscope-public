// @vitest-environment node
import { describe, it, expect } from 'vitest'
import { sql } from 'drizzle-orm'
import { PgDialect } from 'drizzle-orm/pg-core'
import {
  countsTowardsChip,
  countsTowardsFrozenReason,
  countsTowardsLine,
  countsTowardsName,
  isOwnNoProject,
  keptOnEndedNote,
  toCountsTowardsParts,
  type CountsTowards,
  type CountsTowardsPart,
} from '../../../shared/usage/counts-towards'
import { OWN_NO_PROJECT_LABEL, NO_PROJECT_ROW_LABEL, NOT_BROKEN_DOWN_ROW_LABEL } from '../../../shared/reports/vocabulary'
import {
  countsTowardsKey,
  countsTowardsStatement,
  foldCountsTowards,
  type CountsTowardsPartRow,
} from '../../../server/usage/counts-towards'
import { frozenRemainderSql, ladderSharesSql } from '../../../server/usage/ladder'

const text = (q: ReturnType<typeof sql>) => new PgDialect().sqlToQuery(q)

const part = (over: Partial<CountsTowardsPart>): CountsTowardsPart => ({
  basis: 'assigned',
  project_id: 'p-1',
  project_code: 'Q3-BRIEF',
  project_display_name: 'Q3 Results Briefing',
  project_ended: false,
  pct: 100,
  ...over,
})

const row = (over: Partial<CountsTowardsPartRow>): CountsTowardsPartRow => ({
  kind: 'session',
  id: 'conv-1',
  basis: 'assigned',
  project_id: 'p-1',
  project_code: 'Q3-BRIEF',
  project_display_name: 'Q3 Results Briefing',
  project_ended: false,
  cost: '6.00',
  weight: '6',
  frozen: false,
  ...over,
})

describe('toCountsTowardsParts', () => {
  it('gives whole percentages that add to 100, largest first', () => {
    const parts = toCountsTowardsParts([
      { ...part({}), weight: 1 },
      { ...part({ project_id: 'p-2', project_code: 'FIN-OPS', project_display_name: 'Finance operations' }), weight: 1 },
      { ...part({ basis: 'none', project_id: null, project_code: null, project_display_name: null }), weight: 1 },
    ])
    expect(parts.map((p) => p.pct).reduce((a, b) => a + b, 0)).toBe(100)
    expect(parts.map((p) => p.pct).sort()).toEqual([33, 33, 34])
    expect(parts[0]!.pct).toBe(34)
  })

  it('drops a part that rounds to nothing, but never the only part', () => {
    const big = { ...part({}), weight: 999 }
    const dust = { ...part({ basis: 'none', project_id: null, project_code: null, project_display_name: null }), weight: 0.001 }
    expect(toCountsTowardsParts([big, dust]).map((p) => p.basis)).toEqual(['assigned'])
    expect(toCountsTowardsParts([{ ...part({}), weight: 0 }])).toEqual([])
  })
})

describe('the words for a row', () => {
  it('names each part: a project, the person\'s own "not on a project", or nothing yet', () => {
    expect(countsTowardsName(part({}))).toBe('Q3 Results Briefing')
    expect(countsTowardsName(part({ basis: 'own-none', project_id: null, project_code: null, project_display_name: null }))).toBe(OWN_NO_PROJECT_LABEL)
    expect(countsTowardsName(part({ basis: 'none', project_id: null, project_code: null, project_display_name: null }))).toBe(NOT_BROKEN_DOWN_ROW_LABEL)
    expect(OWN_NO_PROJECT_LABEL).toBe(NO_PROJECT_ROW_LABEL)
  })

  it('has the three chips the screen asks for, and none when nothing placed the row', () => {
    expect(countsTowardsChip('own-tag')).toBe('you tagged')
    expect(countsTowardsChip('own-default')).toBe('your default')
    expect(countsTowardsChip('assigned')).toBe('assigned')
    expect(countsTowardsChip('own-none')).toBe('your answer')
    expect(countsTowardsChip('none')).toBeNull()
  })

  it('reads a split as one line with its percentages', () => {
    const ct: CountsTowards = {
      parts: [part({ pct: 60 }), part({ pct: 40, project_id: 'p-2', project_code: 'FIN-OPS', project_display_name: 'Finance operations' })],
      frozen_project: null,
    }
    expect(countsTowardsLine(ct)).toBe('60% Q3 Results Briefing (assigned), 40% Finance operations (assigned)')
    expect(countsTowardsLine({ parts: [part({})], frozen_project: null })).toBe('Q3 Results Briefing (assigned)')
  })

  it('knows the person\'s own "not on a project" only when it is the whole row', () => {
    const none = part({ basis: 'own-none', project_id: null, project_code: null, project_display_name: null })
    expect(isOwnNoProject({ parts: [none], frozen_project: null })).toBe(true)
    expect(isOwnNoProject({ parts: [part({ pct: 50 }), { ...none, pct: 50 }], frozen_project: null })).toBe(false)
    expect(isOwnNoProject(undefined)).toBe(false)
  })
})

describe('the frozen row (product owner, 21 Nov 2026)', () => {
  const frozen = { code: 'Q3-BRIEF', display_name: 'Q3 Results Briefing' }

  it('partly on an ended budget and partly on nothing: the exact sentence', () => {
    const ct: CountsTowards = {
      parts: [
        part({ pct: 60, project_ended: true }),
        part({ pct: 40, basis: 'none', project_id: null, project_code: null, project_display_name: null }),
      ],
      frozen_project: frozen,
    }
    expect(countsTowardsFrozenReason(ct)).toBe(
      "Part of this counts towards Q3 Results Briefing, which has ended; the rest can't be changed.",
    )
  })

  it('wholly on an ended budget says so without "the rest"', () => {
    expect(countsTowardsFrozenReason({ parts: [part({ project_ended: true })], frozen_project: frozen })).toBe(
      "This counts towards Q3 Results Briefing, which has ended, so it can't be changed.",
    )
  })

  it('a row that can be changed has no reason', () => {
    expect(countsTowardsFrozenReason({ parts: [part({})], frozen_project: null })).toBeNull()
    expect(countsTowardsFrozenReason(null)).toBeNull()
  })

  it('falls back to the code when the project has no name', () => {
    expect(countsTowardsFrozenReason({ parts: [part({})], frozen_project: { code: 'Q3-BRIEF', display_name: null } })).toContain('Q3-BRIEF')
  })
})

describe('keptOnEndedNote', () => {
  it('is the bulk result\'s wording', () => {
    expect(keptOnEndedNote(3)).toBe('3 kept: on a budget that has ended')
    expect(keptOnEndedNote(1)).toBe('1 kept: on a budget that has ended')
  })
  it('counts days for a single item and can name the budget', () => {
    expect(keptOnEndedNote(2, { unit: 'day', projectCode: 'Q3-BRIEF' })).toBe('2 days kept: on a budget that has ended (Q3-BRIEF)')
    expect(keptOnEndedNote(1, { unit: 'day' })).toBe('1 day kept: on a budget that has ended')
  })
  it('says nothing when nothing was kept', () => {
    expect(keptOnEndedNote(0)).toBeNull()
    expect(keptOnEndedNote(Number.NaN)).toBeNull()
  })
})

describe('foldCountsTowards', () => {
  it('weights a split by the row\'s dollars', () => {
    const out = foldCountsTowards([
      row({ cost: '6.00' }),
      row({ basis: 'none', project_id: null, project_code: null, project_display_name: null, cost: '4.00', weight: '4' }),
    ])
    const ct = out.get(countsTowardsKey('session', 'conv-1'))!
    expect(ct.parts.map((p) => [p.basis, p.pct])).toEqual([['assigned', 60], ['none', 40]])
    expect(ct.frozen_project).toBeNull()
  })

  it('falls back to the share of rows when the row has no dollars', () => {
    const out = foldCountsTowards([
      row({ cost: '0', weight: '3' }),
      row({ basis: 'own-tag', project_id: 'p-2', project_code: 'FIN-OPS', project_display_name: 'Finance operations', cost: '0', weight: '1' }),
    ])
    expect(out.get('session:conv-1')!.parts.map((p) => p.pct)).toEqual([75, 25])
  })

  it('names the ended project that fixes the row, the first by code where there are two', () => {
    const out = foldCountsTowards([
      row({ project_code: 'ZED', project_display_name: 'Zed', project_id: 'p-z', project_ended: true, frozen: true, cost: '5' }),
      row({ project_code: 'ALPHA', project_display_name: 'Alpha', project_id: 'p-a', project_ended: true, frozen: true, cost: '5' }),
    ])
    expect(out.get('session:conv-1')!.frozen_project).toEqual({ code: 'ALPHA', display_name: 'Alpha' })
  })

  it('keeps a conversation and a provider day apart, and each row its own answer', () => {
    const out = foldCountsTowards([
      row({}),
      row({ kind: 'provider-day', id: 'day-1', basis: 'own-none', project_id: null, project_code: null, project_display_name: null }),
    ])
    expect([...out.keys()].sort()).toEqual(['provider-day:day-1', 'session:conv-1'])
    expect(out.get('provider-day:day-1')!.parts[0]!.basis).toBe('own-none')
  })
})

describe('countsTowardsStatement', () => {
  const ME = '9a1e0000-0000-4000-8000-000000000676'
  const DAY = '9a1e0000-0000-4000-8000-0000000000d1'

  it('asks only for the caller\'s own rows: the person is in both arms, as a parameter', () => {
    const q = text(countsTowardsStatement(ME, { sessionIds: ['conv-1'], dayIds: [DAY] }))
    expect(q.sql).toMatch(/FROM attribution_record ar\s+WHERE ar\.teammate_id = \$\d+::uuid/)
    expect(q.sql).toMatch(/FROM unaccounted_usage uu\s+WHERE uu\.teammate_id = \$\d+::uuid/)
    expect(q.params).toContain(ME)
    expect(q.params).toContain('conv-1')
    expect(q.params).toContain(DAY)
    expect(q.sql).not.toContain(ME)
    expect(q.sql).not.toContain('conv-1')
  })

  it('reads the ladder by key and writes nothing', () => {
    const q = text(countsTowardsStatement(ME, { sessionIds: ['conv-1'], dayIds: [] }))
    expect(q.sql).toContain('usage_effective')
    expect(q.sql).not.toMatch(/\b(INSERT|UPDATE|DELETE)\b/)
    expect(q.sql).not.toContain('unaccounted_usage')
  })

  it('tries a key as an instance id only for the keys said to be one', () => {
    const none = text(countsTowardsStatement(ME, { sessionIds: ['conv-1'], legacySessionIds: [], dayIds: [] }))
    expect(none.sql).not.toContain('ar.instance_id::text IN')
    const some = text(countsTowardsStatement(ME, { sessionIds: ['conv-1', 'inst-1'], legacySessionIds: ['inst-1'], dayIds: [] }))
    expect(some.sql).toContain('ar.claude_session_id IS NULL AND ar.instance_id::text IN')
  })

  it('a provider day alone needs no session arm', () => {
    const q = text(countsTowardsStatement(ME, { sessionIds: [], dayIds: [DAY] }))
    expect(q.sql).not.toContain('attribution_record')
    expect(q.sql).toContain('unaccounted_usage')
  })

  it('narrows a conversation to one tool only when the page filters by tool', () => {
    const whole = text(countsTowardsStatement(ME, { sessionIds: ['conv-1'], dayIds: [DAY] }))
    expect(whole.sql).not.toMatch(/AND ar\.tool = \$\d+/)
    const one = text(countsTowardsStatement(ME, { sessionIds: ['conv-1'], dayIds: [DAY], tool: 'copilot-cli' }))
    expect(one.sql).toMatch(/FROM attribution_record ar[\s\S]*?AND ar\.tool = \$\d+\s+GROUP BY/)
    expect(one.params).toContain('copilot-cli')
    expect(one.sql).not.toContain('copilot-cli')
    expect(one.sql).not.toMatch(/uu\.tool = \$\d+/)
  })
})

describe('the ladder expressions the worklist and this read share', () => {
  const args = [sql`t.id`, sql`r.tool`, sql`r.day`] as const

  it('frozenRemainderSql never runs the ended-project lookup for a row nothing places', () => {
    const q = text(frozenRemainderSql(...args, sql`un.share`))
    expect(q.sql).toMatch(/CASE WHEN un\.share < 1 THEN/)
    expect(q.sql).toContain('ELSE FALSE END')
    expect(q.sql).toContain('pr.end_date <= now()')
  })

  it('ladderSharesSql reads the same effective row as the resolved view: the tool\'s own rows, else all tools', () => {
    const q = text(ladderSharesSql(...args))
    expect(q.sql).toContain("THEN r.tool ELSE '*' END")
    expect(q.sql).toContain('ef.period @> r.day')
    expect(q.sql).toMatch(/AS live,/)
    expect(q.sql).toMatch(/AS ended/)
  })
})
