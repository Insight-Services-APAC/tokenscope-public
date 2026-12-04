import { describe, it, expect } from 'vitest'
import { readFileSync, readdirSync, statSync } from 'node:fs'
import { join, relative } from 'node:path'
import { sql } from 'drizzle-orm'
import { PgDialect } from 'drizzle-orm/pg-core'
import { laneOnAnyProjectSql, laneOnProjectArraySql, laneOnProjectsSql } from '../../../server/usage/ladder'

const ROOT = join(__dirname, '..', '..', '..')
const LANE = /\bv_resolved_usage(_current)?\b/
const LANE_ALIAS = /\bv_resolved_usage(?:_current)?\s+(?:AS\s+)?([a-z_][a-z0-9_]*)\b/gi
const NOT_AN_ALIAS = new Set(['where', 'on', 'join', 'left', 'right', 'inner', 'cross', 'full', 'group', 'order', 'limit', 'union', 'as', 'with', 'using', 'natural', 'lateral'])
const WAIVER = /lane-project-ok:\s*\S/

export function laneAliases(text: string): string[] {
  const out = new Set(['u'])
  for (const m of text.matchAll(LANE_ALIAS)) {
    const alias = m[1]!.toLowerCase()
    if (!NOT_AN_ALIAS.has(alias)) out.add(alias)
  }
  return [...out]
}

function bareProjectFilter(aliases: readonly string[]): RegExp {
  return new RegExp(`^\\s*(WHERE|AND|OR)\\s+\\(*(${aliases.join('|')})\\.project_id\\s*(=|IN\\b|IS\\s+NOT\\s+NULL)`, 'i')
}

function serverFiles(): string[] {
  const out: string[] = []
  const walk = (d: string) => {
    for (const name of readdirSync(d)) {
      const p = join(d, name)
      if (statSync(p).isDirectory()) walk(p)
      else if (p.endsWith('.ts')) out.push(p)
    }
  }
  walk(join(ROOT, 'server'))
  return out
}

export function bareProjectFilters(text: string): number[] {
  const lines = text.split('\n')
  const filter = bareProjectFilter(laneAliases(text))
  const hits: number[] = []
  lines.forEach((line, i) => {
    if (filter.test(line) && !WAIVER.test(lines[i - 1] ?? '')) hits.push(i + 1)
  })
  return hits
}

describe('resolved lane: project filters reach an index', () => {
  it('no server file that reads the lane filters u.project_id bare', () => {
    const offenders: string[] = []
    for (const file of serverFiles()) {
      const text = readFileSync(file, 'utf8')
      if (!LANE.test(text)) continue
      for (const line of bareProjectFilters(text)) offenders.push(`${relative(ROOT, file)}:${line}`)
    }
    expect(offenders, 'use laneOnProjectsSql / laneOnProjectArraySql / laneOnAnyProjectSql (server/usage/ladder.ts)').toEqual([])
  })

  it('the check sees the shapes it is for, and honours a waiver', () => {
    expect(bareProjectFilters('  WHERE u.project_id = ${id}::uuid')).toEqual([1])
    expect(bareProjectFilters('  AND u.project_id IS NOT NULL')).toEqual([1])
    expect(bareProjectFilters('  AND (u.project_id = ANY(${ids}))')).toEqual([1])
    expect(bareProjectFilters('  -- lane-project-ok: one person\n  AND u.project_id IS NOT NULL')).toEqual([])
    expect(bareProjectFilters('  -- lane-project-ok:\n  AND u.project_id IS NOT NULL')).toEqual([2])
    expect(bareProjectFilters('  LEFT JOIN project p ON p.id = u.project_id')).toEqual([])
    expect(bareProjectFilters('  WHEN u.project_id IS NOT NULL THEN 1')).toEqual([])
    expect(bareProjectFilters('  AND r.project_id = ${ids}')).toEqual([])
    expect(bareProjectFilters('  AND u.project_id IS NULL')).toEqual([])
    expect(bareProjectFilters('  SUM(u.cost_usd) FILTER (WHERE u.project_id IS NOT NULL) AS usd')).toEqual([])
    expect(bareProjectFilters('  FROM v_resolved_usage ar\n  WHERE ar.project_id = ${id}')).toEqual([2])
    expect(bareProjectFilters('  FROM v_resolved_usage_current AS cur\n  WHERE cur.project_id IS NOT NULL')).toEqual([2])
    expect(laneAliases('FROM v_resolved_usage WHERE x = 1')).toEqual(['u'])
  })
})

describe('resolved lane: the project filter helpers', () => {
  const render = (q: ReturnType<typeof sql>) => new PgDialect().sqlToQuery(q)
  const A = '9a1e0000-0000-4000-8000-000000000001'
  const B = '9a1e0000-0000-4000-8000-000000000002'

  it('some projects: the exact filter, and the looser one on the plain columns', () => {
    const { sql: text, params } = render(laneOnProjectsSql([A, B]))
    const flat = text.replace(/\s+/g, ' ')
    expect(flat).toContain('u.project_id = ANY(ARRAY[$1::uuid, $2::uuid])')
    expect(flat).toContain('u.own_project_id = ANY(ARRAY[$3::uuid, $4::uuid])')
    expect(flat).toContain('u.own_project_id IS NULL AND u.teammate_id = ANY(ARRAY( SELECT ef.teammate_id FROM usage_effective ef WHERE')
    expect(flat).toContain("ef.shares @> jsonb_build_array(jsonb_build_object('p', $5::uuid)) OR ef.shares @> jsonb_build_array(jsonb_build_object('p', $6::uuid))")
    expect(params).toEqual([A, B, A, B, A, B])
    expect(text).not.toContain(A)
  })

  it('no projects: nothing, without a malformed empty list', () => {
    expect(render(laneOnProjectsSql([])).sql).toBe('FALSE')
  })

  it('a set the query works out itself is used as given, under the caller alias', () => {
    const flat = render(laneOnProjectArraySql(sql`ARRAY(SELECT project_id FROM mine)`, sql`x`)).sql.replace(/\s+/g, ' ')
    expect(flat).toContain('x.project_id = ANY(ARRAY(SELECT project_id FROM mine))')
    expect(flat).toContain('x.own_project_id = ANY(ARRAY(SELECT project_id FROM mine))')
    expect(flat).toContain("WHERE (sh->>'p')::uuid = ANY(ARRAY(SELECT project_id FROM mine))")
  })

  it('any project: a row with one of its own, or a row of a person something places', () => {
    const flat = render(laneOnAnyProjectSql()).sql.replace(/\s+/g, ' ')
    expect(flat).toBe(
      '(u.project_id IS NOT NULL AND (u.own_project_id IS NOT NULL OR u.teammate_id = ANY(ARRAY(SELECT ef.teammate_id FROM usage_effective ef))))',
    )
  })
})
