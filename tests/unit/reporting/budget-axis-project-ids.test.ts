// @vitest-environment node
import { describe, it, expect } from 'vitest'
import type { SQL } from 'drizzle-orm'
import { PgDialect } from 'drizzle-orm/pg-core'
import { fetchProjectBudgets } from '../../../server/reporting/engine/budget-axis'

const IDS = ['9a1e0000-0000-4000-8000-000000000001', '9a1e0000-0000-4000-8000-000000000002']

async function renderedQuery(): Promise<{ sql: string; params: unknown[] }> {
  const queries: SQL[] = []
  const tx = { execute: async (q: SQL) => { queries.push(q); return [] } } as never
  await fetchProjectBudgets(tx, IDS)
  return new PgDialect().sqlToQuery(queries[0]!)
}

describe('fetchProjectBudgets project id list', () => {
  it('binds the whole id list as one typed uuid array parameter handed to ANY()', async () => {
    const { sql, params } = await renderedQuery()
    expect(params).toEqual([IDS])
    expect(sql).toMatch(/= ANY\(\$1::uuid\[\]\)/)
  })
})
