import { describe, it, expect } from 'vitest'
import { PgDialect } from 'drizzle-orm/pg-core'
import type { SQL } from 'drizzle-orm'
import { fetchProviderDayDetail } from '../../../server/usage/provider-day-detail'

const dialect = new PgDialect()
const TEAMMATE = '9a1e0000-0000-4000-8000-000000000001'
const RECORD = '9a1e0000-0000-4000-8000-000000000002'

describe('fetchProviderDayDetail statement shape', () => {
  it('reads the fill, the totals and the per-model breakdown in one statement', async () => {
    const seen: string[] = []
    const tx = {
      execute: async (query: SQL) => {
        seen.push(dialect.sqlToQuery(query).sql)
        return []
      },
    }
    const detail = await fetchProviderDayDetail(tx as never, TEAMMATE, RECORD)
    expect(detail).toBeNull()
    expect(seen).toHaveLength(1)
    expect(seen[0]).toMatch(/WITH fill AS[\s\S]*facts AS[\s\S]*by_model AS[\s\S]*totals AS/)
  })

  it('joins the facts to the fill without a source term', async () => {
    const seen: string[] = []
    const tx = {
      execute: async (query: SQL) => {
        seen.push(dialect.sqlToQuery(query).sql)
        return []
      },
    }
    await fetchProviderDayDetail(tx as never, TEAMMATE, RECORD)
    const join = /JOIN fill ON([\s\S]*?)\)\s*,\s*by_model/.exec(seen[0]!)
    expect(join).not.toBeNull()
    expect(join![1]).not.toMatch(/source/)
  })
})
