// @vitest-environment node
import { describe, it, expect } from 'vitest'
import { fileURLToPath } from 'node:url'
import { sql } from 'drizzle-orm'
import { PgDialect } from 'drizzle-orm/pg-core'
import { billedSourceSql, usageSourceSql } from '../../../server/reporting/engine/reporting-line-axis'
import type { UsageWindow } from '../../../server/reporting/params'

const win = { startIso: '2026-07-01T00:00:00.000Z', endIso: '2026-08-01T00:00:00.000Z' } as unknown as UsageWindow
const text = (q: ReturnType<typeof sql>) => new PgDialect().sqlToQuery(q).sql

describe('reporting line sources', () => {
  it('billed reads the chargeable bill view, not the provider lane', () => {
    const q = text(billedSourceSql(sql`TRUE`, win))
    expect(q).toContain('v_finance_bill_chargeback')
    expect(q).not.toContain('provider_usage_fact')
    expect(q).toContain('GROUP BY u.teammate_id')
  })

  it('usage reads the usage rollup', () => {
    const q = text(usageSourceSql(sql`TRUE`, win))
    expect(q).toContain('v_usage_rollup_current')
    expect(q).not.toContain('v_finance_bill_chargeback')
  })

  it('the usage source cannot hold a row with no person, so no usage row is labelled for one', async () => {
    const { readFileSync } = await import('node:fs')
    const ddl = readFileSync(fileURLToPath(new URL('../../../drizzle/migrations/0136_usage_rollup_daily.sql', import.meta.url)), 'utf8')
    expect(ddl).toMatch(/teammate_id uuid NOT NULL REFERENCES teammate/)
  })
})
