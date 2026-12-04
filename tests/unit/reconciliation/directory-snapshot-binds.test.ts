// @vitest-environment node
import { describe, it, expect } from 'vitest'
import type { SQL } from 'drizzle-orm'
import { PgDialect } from 'drizzle-orm/pg-core'
import { captureDirectorySnapshot, type DirectorySnapshot } from '../../../server/reconciliation/directory-snapshot'

async function boundParams(snap: DirectorySnapshot): Promise<unknown[]> {
  const queries: SQL[] = []
  const db = { execute: async (q: SQL) => { queries.push(q); return [] } } as never
  await captureDirectorySnapshot(db, '9a1e0000-0000-4000-8000-000000000001', snap)
  return new PgDialect().sqlToQuery(queries[0]!).params
}

describe('captureDirectorySnapshot binds', () => {
  it('never binds undefined when the directory omits a field, because drizzle drops an undefined param', async () => {
    const sparse = { manager: {} } as unknown as DirectorySnapshot
    const params = await boundParams(sparse)
    expect(params.filter((p) => p === undefined)).toEqual([])
    expect(params.filter((p) => p === null)).toHaveLength(4)
  })

  it('binds null for each missing value of a full snapshot', async () => {
    const params = await boundParams({ department: null, companyName: null, manager: { oid: null, email: null } })
    expect(params.filter((p) => p === null)).toHaveLength(4)
  })
})
