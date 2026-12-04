// @vitest-environment node
import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import { startTestDb, stopTestDb, type TestDb } from '../helpers/db'
import { fetchRegionOptions } from '../../../server/reporting/regional'

let t: TestDb

beforeAll(async () => {
  t = await startTestDb()
  await t.client`INSERT INTO region (code, display_name) VALUES ('ord-c', 'Same Name'), ('ord-a', 'Same Name'), ('ord-b', 'Same Name')`
  await t.client`INSERT INTO region (code, display_name) VALUES ('ord-z', 'Aardvark Name')`
}, 120_000)

afterAll(async () => {
  await stopTestDb(t)
})

describe('fetchRegionOptions is a total order: display name, then code', () => {
  it('breaks a display-name tie by code, whatever order the rows were written in', async () => {
    const options = await fetchRegionOptions(t.db)
    const mine = options.filter((o) => o.code.startsWith('ord-')).map((o) => o.code)
    expect(mine).toEqual(['ord-z', 'ord-a', 'ord-b', 'ord-c'])
  })
})
