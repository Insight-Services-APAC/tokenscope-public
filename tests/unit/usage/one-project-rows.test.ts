// @vitest-environment node
import { describe, it, expect } from 'vitest'
import { sql, type SQL } from 'drizzle-orm'
import { PgDialect } from 'drizzle-orm/pg-core'
import {
  ASSIGNED_BEHIND_AFTER_MINUTES,
  ONE_PROJECT_PAGE,
  completeOneProjectSpend,
  completeProjectPeople,
  oneProjectRowsSql,
  projectAssignedFreshness,
} from '../../../server/usage/complete-spend'
import { laneOwnOnProjectSql } from '../../../server/usage/ladder'
import { spendBySurface, surfaceLines, surfaceLinesInCents } from '../../../server/usage/spend'

const P = '9a1e0000-0000-4000-8000-000000000001'
const WINDOW = { startIso: '2026-09-01T00:00:00.000Z', endIso: '2026-09-11T00:00:00.000Z' }

const render = (q: SQL) => {
  const { sql: text, params } = new PgDialect().sqlToQuery(q)
  const flat = text.replace(/\s+/g, ' ').replace(/\(SELECT \* FROM (usage_rollup_daily|usage_unit_daily|v_resolved_usage|v_resolved_usage_current|v_complete_usage) WHERE tool <> 'm365-copilot' OR \(SELECT public\.m365_usage_visible\(\)\)\)/g, '$1')
  return { flat, text, params }
}
const statement = (src: { rows: SQL; where: SQL }) => render(sql`SELECT 1 FROM ${src.rows} u WHERE ${src.where}`)

const recordingDb = (rows: unknown[] = []) => {
  const queries: SQL[] = []
  return {
    queries,
    db: {
      execute: async (q: SQL) => {
        queries.push(q)
        return rows
      },
    } as never,
  }
}
const unreachableDb = {
  execute: async () => {
    throw new Error('the db was reached: the midnight assertion did not fire first')
  },
} as never

describe('one project, read live (the default)', () => {
  it('is the resolved lane under the project filter that reaches an index, and never the rollup', () => {
    const { flat, params } = statement(oneProjectRowsSql(P, WINDOW))
    expect(flat).toContain('FROM v_resolved_usage u WHERE')
    expect(flat).toContain('u.project_id = ANY(ARRAY[$1::uuid])')
    expect(flat).toContain('u.ts_event >=')
    expect(flat).not.toContain('usage_rollup_daily')
    expect(params).toContain(P)
    expect(flat).not.toContain(P)
  })

  it('is what a reader with no option reads, and what the option names when it says live', async () => {
    const plain = recordingDb()
    await completeOneProjectSpend(plain.db, P, WINDOW)
    const named = recordingDb()
    await completeOneProjectSpend(named.db, P, WINDOW, { assigned: 'live' })
    expect(render(plain.queries[0]!).flat).not.toContain('usage_rollup_daily')
    expect(render(named.queries[0]!)).toEqual(render(plain.queries[0]!))
  })

  it('takes any window: a bound inside a day is the lane\'s to answer', () => {
    expect(() => oneProjectRowsSql(P, { startIso: '2026-09-01T10:30:00.000Z', endIso: WINDOW.endIso })).not.toThrow()
  })
})

describe('one project, with what assignments placed read from the rollup', () => {
  it('the live half is what the people placed themselves; the rollup half is what assignments placed', () => {
    const { flat, params } = statement(oneProjectRowsSql(P, WINDOW, 'rollup'))
    expect(flat).toContain('FROM v_resolved_usage own WHERE (own.project_id = $1::uuid AND own.basis <> \'assigned\'')
    expect(flat).toContain("FROM usage_rollup_daily rd WHERE rd.project_id = $6::uuid AND rd.basis = 'assigned' AND rd.day >= $7::date AND rd.day < $8::date")
    expect(flat).toContain("(rd.day::timestamp AT TIME ZONE 'UTC') AS ts_event")
    expect(flat).toContain('UNION ALL')
    expect(params).toEqual([P, P, P, WINDOW.startIso, WINDOW.endIso, P, '2026-09-01', '2026-09-11'])
    expect(flat).not.toContain(P)
  })

  it('the live half reaches an index: the row\'s own project, or a person whose own default has a share there', () => {
    const { flat } = render(laneOwnOnProjectSql(P))
    expect(flat).toContain('u.own_project_id = $2::uuid')
    expect(flat).toContain(
      "u.own_project_id IS NULL AND u.teammate_id = ANY(ARRAY( SELECT ef.teammate_id FROM usage_effective ef WHERE ef.shares @> jsonb_build_array( jsonb_build_object('p', $3::uuid, 'b', 'own-default'))))",
    )
    expect(flat).not.toContain("'assigned'))")
  })

  it('both halves give the readers the same columns, in the same order', () => {
    const { flat } = statement(oneProjectRowsSql(P, WINDOW, 'rollup'))
    const cols = (alias: string) =>
      [...flat.matchAll(new RegExp(`\\b${alias}\\.([a-z_]+)`, 'g'))].map((m) => m[1]!)
    const selected = (alias: string, from: string) => {
      const start = flat.indexOf(`SELECT ${alias}.teammate_id`)
      return cols(alias).length > 0 ? flat.slice(start, flat.indexOf(from, start)) : ''
    }
    const names = (list: string, alias: string) =>
      list
        .replace(/^SELECT /, '')
        .split(',')
        .map((c) => c.trim().replace(/^.* AS /, '').replace(`${alias}.`, ''))
    const live = names(selected('own', 'FROM v_resolved_usage'), 'own')
    expect(names(selected('rd', 'FROM usage_rollup_daily'), 'rd')).toEqual(live)
    expect(live).toHaveLength(17)
    expect(live).toEqual(expect.arrayContaining(['teammate_id', 'project_id', 'ts_event', 'cost_usd', 'basis', 'assignment_id', 'day_grain']))
  })

  it.each([
    ['startIso', { startIso: '2026-09-01T10:30:00.000Z', endIso: WINDOW.endIso }],
    ['endIso', { startIso: WINDOW.startIso, endIso: '2026-09-11T00:00:00.001Z' }],
  ])('a window that is not whole UTC days throws on %s, before any read', async (bound, window) => {
    expect(() => oneProjectRowsSql(P, window, 'rollup')).toThrow(new RegExp(`oneProjectRowsSql.*UTC-midnight.*${bound}`))
    await expect(completeOneProjectSpend(unreachableDb, P, window, ONE_PROJECT_PAGE)).rejects.toThrow(/UTC-midnight/)
    await expect(completeProjectPeople(unreachableDb, P, window, ONE_PROJECT_PAGE)).rejects.toThrow(/UTC-midnight/)
  })

  it('an offset-formatted UTC midnight names the UTC day, not its own digits', () => {
    const { params } = statement(
      oneProjectRowsSql(P, { startIso: '2026-09-01T23:00:00-01:00', endIso: WINDOW.endIso }, 'rollup'),
    )
    expect(params).toContain('2026-09-02')
    expect(params).not.toContain('2026-09-01')
  })

  it('the page option is this source', async () => {
    expect(ONE_PROJECT_PAGE).toEqual({ assigned: 'rollup' })
    const { db, queries } = recordingDb()
    await completeOneProjectSpend(db, P, WINDOW, ONE_PROJECT_PAGE)
    expect(render(queries[0]!).flat).toContain('FROM usage_rollup_daily rd')
  })
})

describe('how current the assigned part is', () => {
  const answer = (row: Record<string, unknown>) => projectAssignedFreshness(recordingDb([row]).db, P, WINDOW)
  const base = { placed: true, built: true, pending: false, as_of: '2026-09-10T14:37:00.000Z', run_recent: true }

  it('no assignment places anything on the project: nothing to say', async () => {
    expect(await answer({ ...base, placed: false })).toBeNull()
    expect(await projectAssignedFreshness(recordingDb([]).db, P, WINDOW)).toBeNull()
  })

  it('a recent run and nothing waiting: current, as of that run', async () => {
    expect(await answer(base)).toEqual({ state: 'current', asOf: base.as_of })
  })

  it('a rebuild or refresh waiting for these people, or a rollup never built: updating', async () => {
    expect(await answer({ ...base, pending: true })).toEqual({ state: 'updating', asOf: base.as_of })
    expect(await answer({ ...base, built: false })).toEqual({ state: 'updating', asOf: base.as_of })
    expect(await answer({ ...base, built: false, as_of: null, run_recent: false })).toEqual({ state: 'updating', asOf: null })
  })

  it('no recent run: behind, also when a change is waiting (a stopped worker will not work it in)', async () => {
    expect(await answer({ ...base, run_recent: false })).toEqual({ state: 'behind', asOf: base.as_of })
    expect(await answer({ ...base, run_recent: false, pending: true })).toEqual({ state: 'behind', asOf: base.as_of })
  })

  it('reads the people an assignment places here now and those the rollup still holds, and both queues', async () => {
    const { db, queries } = recordingDb([base])
    await projectAssignedFreshness(db, P, WINDOW)
    const { flat, params } = render(queries[0]!)
    expect(flat).toContain(
      "ef.shares @> jsonb_build_array(jsonb_build_object('p', $1::uuid, 'b', 'assigned')) AND ef.period && daterange($2::date, $3::date)",
    )
    expect(flat).toContain("FROM usage_rollup_daily rd WHERE rd.project_id = $4::uuid AND rd.basis = 'assigned'")
    expect(flat).toContain(
      'WHERE LEAST(b.first_day, COALESCE(b.rewind_day, b.first_day)) < $7::date AND b.last_day >= $8::date AND (b.people IS NULL OR b.people && ARRAY(SELECT p.teammate_id FROM placed p))',
    )
    expect(params.slice(0, 8)).toEqual([P, '2026-09-01', '2026-09-11', P, '2026-09-01', '2026-09-11', '2026-09-11', '2026-09-01'])
    expect(flat).toContain('FROM usage_rollup_refresh f WHERE f.teammate_id IN (SELECT p.teammate_id FROM placed p)')
    expect(flat).toContain("worker_name = 'usage-rollup' AND status = 'success'")
    expect(ASSIGNED_BEHIND_AFTER_MINUTES).toBe(35)
    expect(params).toContain(ASSIGNED_BEHIND_AFTER_MINUTES)
  })
})

describe('one project, with the member gate', () => {
  const A = '9a1e0000-0000-4000-8000-0000000000a1'
  const B = '9a1e0000-0000-4000-8000-0000000000b2'
  const gate = { settledThrough: '2026-09-09', todayUtc: '2026-09-10', spanStart: '2026-08-01', members: [A, B], archiveFloor: null }

  it('reads the proven members\' settled days from the rollup, and leaves exactly those rows out of the live arm', () => {
    const { flat, params } = statement(oneProjectRowsSql(P, WINDOW, 'rollup', gate))
    expect(flat).toMatch(/AND NOT \(own\.teammate_id = ANY\(\$\d+::uuid\[\]\) AND own\.ts_event < \$\d+::timestamptz\)/)
    expect(params).toContainEqual([A, B])
    expect(params).toContain('2026-09-10T00:00:00.000Z')
    expect(flat).toContain("FROM usage_rollup_daily ro WHERE ro.project_id = $")
    expect(flat).toMatch(/AND ro\.basis <> 'assigned' AND ro\.teammate_id = ANY\(\$\d+::uuid\[\]\)/)
    expect(params).toEqual(expect.arrayContaining(['2026-09-01', '2026-09-09']))
    expect(flat).not.toContain(A)
    expect(flat).not.toContain('2026-09-09')
  })

  it('gives all three arms the same columns, in the same order', () => {
    const { flat } = statement(oneProjectRowsSql(P, WINDOW, 'rollup', gate))
    const arm = (alias: string, from: string) => {
      const start = flat.indexOf(`SELECT ${alias}.teammate_id`)
      return flat
        .slice(start, flat.indexOf(from, start))
        .replace(/^SELECT /, '')
        .split(',')
        .map((c) => c.trim().replace(/^.* AS /, '').replace(`${alias}.`, ''))
    }
    const live = arm('own', 'FROM v_resolved_usage')
    expect(live).toHaveLength(17)
    expect(arm('ro', 'FROM usage_rollup_daily')).toEqual(live)
    expect(arm('rd', 'FROM usage_rollup_daily')).toEqual(live)
  })

  it('caps the rollup arm at the window\'s last whole day when the window ends before the settled day', () => {
    const early = { startIso: '2026-09-01T00:00:00.000Z', endIso: '2026-09-05T00:00:00.000Z' }
    const { params } = statement(oneProjectRowsSql(P, early, 'rollup', gate))
    expect(params).toContain('2026-09-04')
    expect(params).not.toContain('2026-09-09')
    expect(params).toContain('2026-09-05T00:00:00.000Z')
  })

  it.each([
    ['no member is proven', { ...gate, members: [] }, WINDOW],
    ['the window starts before the span the gate proved', { ...gate, spanStart: '2026-09-02' }, WINDOW],
    ['the window holds no settled day', gate, { startIso: '2026-09-10T00:00:00.000Z', endIso: '2026-09-11T00:00:00.000Z' }],
  ])('reads the own part live when %s', (_why, g, w) => {
    const { flat } = statement(oneProjectRowsSql(P, w, 'rollup', g))
    expect(flat).not.toContain('usage_rollup_daily ro')
    expect(flat).not.toContain('AND NOT (own.teammate_id')
  })

  describe('and the people the rollup may not hold in full', () => {
    const C = '9a1e0000-0000-4000-8000-0000000000c3'
    const settled = { startIso: '2026-09-01T00:00:00.000Z', endIso: '2026-09-05T00:00:00.000Z' }
    const lanes = (flat: string) => flat.split('FROM v_resolved_usage own').length - 1

    it('reads no raw row of a settled window when there is nobody', () => {
      const { flat } = statement(oneProjectRowsSql(P, settled, 'rollup', { ...gate, unproven: [] }))
      expect(lanes(flat)).toBe(0)
      expect(flat).toContain('FROM usage_rollup_daily ro')
      expect(flat).toContain('FROM usage_rollup_daily rd')
    })

    it('reads a window running into today live from the first live day only', () => {
      const { flat, params } = statement(oneProjectRowsSql(P, WINDOW, 'rollup', { ...gate, unproven: [] }))
      expect(lanes(flat)).toBe(1)
      expect(params).toContain('2026-09-10T00:00:00.000Z')
      expect(params).not.toContain('2026-09-01T00:00:00.000Z')
      expect(flat).not.toContain('AND NOT (own.teammate_id')
    })

    it('reads their settled days live by person, beside the live days of everybody', () => {
      const { flat, params } = statement(oneProjectRowsSql(P, WINDOW, 'rollup', { ...gate, unproven: [C] }))
      expect(lanes(flat)).toBe(2)
      expect(flat).toMatch(/own\.ts_event >= \$\d+::timestamptz AND own\.ts_event < \$\d+::timestamptz AND own\.teammate_id = ANY\(\$\d+::uuid\[\]\)/)
      expect(params).toContainEqual([C])
      expect(lanes(statement(oneProjectRowsSql(P, settled, 'rollup', { ...gate, unproven: [C] })).flat)).toBe(1)
    })
  })

  it('never splits the live source, whatever the gate says (the budget alert reads it all live)', () => {
    const { flat } = statement(oneProjectRowsSql(P, WINDOW, 'live', gate))
    expect(flat).not.toContain('usage_rollup_daily')
  })
})


describe('the Copilot surface split of a project reads the same source as the page total', () => {
  const surfaces = (db: never, read?: Parameters<typeof spendBySurface>[1]['scope']['read']) =>
    spendBySurface(db, { scope: { projectIds: [P], ...(read ? { read } : {}) }, window: WINDOW })

  it('takes the rollup when the page option says so, and the live lane otherwise', async () => {
    const live = recordingDb()
    await surfaces(live.db)
    const page = recordingDb()
    await surfaces(page.db, ONE_PROJECT_PAGE)
    expect(render(live.queries[0]!).flat).not.toContain('usage_rollup_daily')
    expect(render(page.queries[0]!).flat).toContain('usage_rollup_daily')
    expect(page.queries).toHaveLength(2)
    expect(render(page.queries[0]!).flat).toContain('usage_rollup_daily')
  })

  it('narrows the provider view to the project\'s people with a list the view can take as an index condition', async () => {
    const page = recordingDb()
    await surfaces(page.db, ONE_PROJECT_PAGE)
    const { flat } = render(page.queries[0]!)
    expect(flat).toContain('v.teammate_id = ANY (ARRAY(SELECT DISTINCT l.teammate_id FROM lane l WHERE l.has_cli))')
    expect(flat).not.toContain('IN (SELECT')
  })

  it('asks the database for one total row when only the totals are shown, from the same cut as the person-days', async () => {
    const scope = { projectIds: [P], read: ONE_PROJECT_PAGE }
    const days = recordingDb()
    await spendBySurface(days.db, { scope, window: WINDOW })
    const totals = recordingDb()
    await spendBySurface(totals.db, { scope, window: WINDOW }, { totalsOnly: true })
    const [byDay, total] = [days, totals].map((r) => render(r.queries[0]!).flat)
    const cutOf = (flat: string) => flat.slice(0, flat.indexOf(') SELECT', flat.indexOf('cut AS (')))
    expect(cutOf(total!).length).toBeGreaterThan(1000)
    expect(cutOf(total!)).toBe(cutOf(byDay!))
    expect(byDay!.trim()).toMatch(/FROM cut c GROUP BY c\.teammate_id, c\.day, c\.activity$/)
    expect(total!.trim()).toMatch(/FROM cut c$/)
  })

  it('leaves the split out when live review money exceeds the lane total it is read beside', async () => {
    const stale = recordingDb([
      { teammate_id: 't', day: '2026-09-02', activity: '', agent: '2', app_day: '0', stale: '1', review: '0', interactive: '0' },
    ])
    const { rows } = await surfaces(stale.db, ONE_PROJECT_PAGE)
    expect(rows.find((r) => r.key === 'unsplit')!.gaps).toEqual([{ reason: 'stale-rollup', usd: 1 }])
    expect(surfaceLines(rows)).toBeNull()
  })

  it('rounds the priced parts and gives the remainder to interactive so the parts add to the total', () => {
    const lines = surfaceLinesInCents(0.004, 0.004, 0.004)
    expect(lines.map((l) => l.cost_usd)).toEqual(['0.01'])
    const edge = surfaceLinesInCents(10.006, 10.006, 1.006)
    expect(edge.map((l) => l.cost_usd)).toEqual(['10.01', '1.00'])
    expect(edge.reduce((s, l) => s + Math.round(Number(l.cost_usd) * 100), 0)).toBe(Math.round((10.006 + 1.006) * 100))
    const split = surfaceLinesInCents(5.004, 1.004, 2.004)
    const sum = split.reduce((s, l) => s + Math.round(Number(l.cost_usd) * 100), 0)
    expect(sum).toBe(Math.round((5.004 + 2.004) * 100))
  })
})
