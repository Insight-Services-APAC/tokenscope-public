import { describe, expect, it } from 'vitest'
import { sql, type SQL } from 'drizzle-orm'
import { PgDialect } from 'drizzle-orm/pg-core'
import { m365UnpricedCreditsSql, m365UnpricedMonthSql } from '../../../server/usage/m365-lane'
import { liveUnpriced, rollupUnpriced } from '../../../server/usage/spend/unpriced'

const dialect = new PgDialect()
const render = (q: SQL) => dialect.sqlToQuery(q).sql.replace(/\s+/g, ' ')
const builders: [string, (day: SQL) => SQL][] = [
  ['credits', (day) => m365UnpricedCreditsSql(day)],
  ['months', (day) => m365UnpricedMonthSql(day)],
  ['the shared rule over the rollup', () => rollupUnpriced('r')],
  ['the shared rule over the live rows', () => liveUnpriced('u')],
]

describe('the unpriced Microsoft 365 credits guard', () => {
  for (const [name, build] of builders) {
    it(`${name}: calls m365_credit_usd only inside a branch that has already found credits`, () => {
      const text = render(build(sql`u.day`))
      const guard = text.indexOf('> 0 THEN CASE WHEN public.m365_credit_usd(')
      expect(guard).toBeGreaterThan(-1)
      expect(text.indexOf('public.m365_credit_usd(')).toBeGreaterThan(guard)
      expect(text).not.toContain('> 0 AND public.m365_credit_usd')
    })
  }
})
