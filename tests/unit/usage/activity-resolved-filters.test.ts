// @vitest-environment node
import { describe, it, expect } from 'vitest'
import type { SQL } from 'drizzle-orm'
import { PgDialect } from 'drizzle-orm/pg-core'
import { fetchActivityForExport, fetchActivityPage } from '../../../server/usage/activity-list'
import { ActivityFilterQuery } from '../../../shared/schemas/activity'

const ME = '9a1e0000-0000-4000-8000-000000000676'
type Tx = Parameters<typeof fetchActivityPage>[0]
type Opts = Parameters<typeof fetchActivityPage>[3]

function recorder(): { tx: Tx; asked: { sql: string; params: unknown[] }[] } {
  const asked: { sql: string; params: unknown[] }[] = []
  const dialect = new PgDialect()
  const tx = {
    execute: async (q: SQL) => {
      asked.push(dialect.sqlToQuery(q))
      return []
    },
  } as unknown as Tx
  return { tx, asked }
}

async function statements(filters: Record<string, string>, opts: Partial<Opts> = {}) {
  const { tx, asked } = recorder()
  await fetchActivityPage(tx, ME, ActivityFilterQuery.parse(filters), {
    limit: 25,
    today: '2026-11-21',
    ...opts,
  })
  return asked
}

const PLACEMENT: Record<string, string>[] = [
  { tagged: 'tagged' },
  { tagged: 'untagged' },
  { project: 'Q3-BRIEF' },
]

describe("without the preview, the filters test the row's own project", () => {
  it.each(PLACEMENT)('%o never reads the ladder', async (filters) => {
    const asked = await statements(filters)
    expect(asked.length).toBe(2)
    for (const q of asked) {
      expect(q.sql).not.toContain('usage_effective')
      expect(q.sql).not.toContain('project_basis')
    }
  })

  it('reads the conversations in one level, as before', async () => {
    const [rank, days] = await statements({ tagged: 'untagged' })
    expect(rank!.sql).toMatch(/HAVING bool_or\(ar\.project_id IS NULL\)/)
    expect(rank!.sql).not.toMatch(/\) cl\b/)
    expect(days!.sql).toMatch(/AND u\.project_id IS NULL/)
  })
})

describe('with the preview, the same filters test what the row resolves to', () => {
  it.each(PLACEMENT)(
    '%o reads the ladder in both arms, for the caller only, in as many statements',
    async (filters) => {
      const off = await statements(filters)
      const on = await statements(filters, { resolvedFilters: true })
      expect(on.length).toBe(off.length)
      for (const q of on) {
        expect(q.sql).toContain('usage_effective')
        expect(q.sql).toMatch(/ef\.teammate_id = \$\d+::uuid/)
        expect(q.params).toContain(ME)
        expect(q.sql).not.toContain(ME)
        expect(q.sql).not.toMatch(/\b(INSERT|UPDATE|DELETE)\b/)
      }
    },
  )

  it('asks the ladder once per (conversation, tool, day) cell, and only of a cell it decides', async () => {
    const [rank] = await statements({ tagged: 'tagged' }, { resolvedFilters: true })
    expect(rank!.sql).toMatch(
      /GROUP BY [^\n]*ar\.tool, \(ar\.ts_event AT TIME ZONE 'UTC'\)::date\s+\) cl\s+GROUP BY cl\.id/,
    )
    expect(rank!.sql).toMatch(/bool_or\(cl\.own OR CASE WHEN cl\.ladder THEN/)
    expect(rank!.sql).toMatch(
      /ORDER BY \(MAX\(cl\.ts_max\) AT TIME ZONE 'UTC'\)::date DESC, [^\n]* DESC, cl\.id DESC/,
    )
  })

  it('"not on a project" is the person\'s answer: on no budget, whatever would place it', async () => {
    const [rank, days] = await statements({ tagged: 'untagged' }, { resolvedFilters: true })
    expect(rank!.sql).toMatch(/ar\.project_basis IS NOT DISTINCT FROM 'person-none'\) AS answered/)
    expect(rank!.sql).toMatch(/bool_or\(cl\.answered OR CASE WHEN cl\.ladder THEN/)
    expect(days!.sql).toMatch(/u\.project_basis IS NOT DISTINCT FROM 'person-none' THEN 1/)
  })

  it("a project filter counts only a share that is still live on the row's day", async () => {
    const asked = await statements({ project: 'Q3-BRIEF' }, { resolvedFilters: true })
    for (const q of asked) {
      expect(q.sql).toMatch(/WHERE sh\.live AND sh\.code = \$\d+/)
      expect(q.params).toContain('Q3-BRIEF')
      expect(q.sql).not.toContain('Q3-BRIEF')
    }
  })

  it('changes nothing when no placement filter is set', async () => {
    const plain: Record<string, string>[] = [
      {},
      { tool: 'claude-code' },
      { from: '2026-11-01', to: '2026-11-20' },
    ]
    for (const filters of plain) {
      const off = await statements(filters)
      const on = await statements(filters, { resolvedFilters: true })
      expect(on, JSON.stringify(filters)).toEqual(off)
    }
  })

  it('follows the "counts towards" column when the caller does not say', async () => {
    const told = await statements({ tagged: 'untagged' }, { resolvedFilters: true })
    const column = await statements({ tagged: 'untagged' }, { withCountsTowards: true })
    expect(column).toEqual(told)
    const never = await statements(
      { tagged: 'untagged' },
      { withCountsTowards: true, resolvedFilters: false },
    )
    expect(never).toEqual(await statements({ tagged: 'untagged' }))
  })
})

describe('the CSV walks the same list', () => {
  it('asks the same statements as the page under the same meaning', async () => {
    const f = ActivityFilterQuery.parse({ tagged: 'tagged' })
    for (const resolved of [false, true]) {
      const file = recorder()
      await fetchActivityForExport(file.tx, ME, f, 500, '2026-11-21', resolved)
      const page = recorder()
      await fetchActivityPage(page.tx, ME, f, {
        limit: 500,
        today: '2026-11-21',
        resolvedFilters: resolved,
      })
      expect(file.asked, String(resolved)).toEqual(page.asked)
    }
  })
})
