// @vitest-environment node
import { describe, it, expect } from 'vitest'
import { sql, type SQL } from 'drizzle-orm'
import { PgDialect } from 'drizzle-orm/pg-core'
import { recordSourceObserved } from '../../../server/usage/source-observation'
import { corroboratedOtelDaily } from '../../../server/usage/corroborated-otel'
import { reconcileUnaccountedUsage } from '../../../server/usage/unaccounted-reconciliation'
import { resolveRollupGates } from '../../../server/usage/rollup-gate'
import { DEFAULT_RETAG_LOOKBACK_DAYS } from '../../../server/workers/usage-rollup'

const dialect = new PgDialect()
const compile = (q: SQL) => dialect.sqlToQuery(q)
const squash = (s: string) => s.replace(/\s+/g, ' ').trim()

describe('recordSourceObserved stamps the end of the read', () => {
  it('uses clock_timestamp() and never now(), and never moves the stamp backward', async () => {
    const seen: SQL[] = []
    await recordSourceObserved({ execute: async (q) => void seen.push(q) }, 'pull', 'anthropic')
    const text = squash(compile(seen[0]!).sql)
    expect(text).toContain('clock_timestamp()')
    expect(text).not.toMatch(/\bnow\(\)/)
    expect(text).toContain('GREATEST(provider_source_observation.observed_at, EXCLUDED.observed_at)')
  })
})

describe('reconcileUnaccountedUsage stamps its rows last, with the clock', () => {
  it('the final statement of the transaction re-stamps computed_at from clock_timestamp()', async () => {
    const statements: string[] = []
    const tx = { execute: async (q: SQL) => (statements.push(squash(compile(q).sql)), []) }
    const db = {
      transaction: async (fn: (t: typeof tx) => Promise<unknown>) => fn(tx),
      execute: async () => [{ n: '0', usd: '0' }],
    }
    await reconcileUnaccountedUsage(db as never, {
      startDate: '2026-11-01',
      endDate: '2026-11-02',
      sweepDismissals: false,
    })
    const last = statements[statements.length - 1]!
    expect(last).toMatch(/^UPDATE unaccounted_usage SET computed_at = \(SELECT clock_timestamp\(\)\)/)
    expect(last).toContain('computed_at = now()')
  })
})

describe('corroboratedOtelDaily decides the self-billed gate once per cell', () => {
  const build = (extra: object) =>
    squash(
      compile(
        corroboratedOtelDaily({
          startExpr: sql`'2026-11-01'::date`,
          endExpr: sql`'2026-11-02'::date`,
          withTool: true,
          withTokens: true,
          ...extra,
        }),
      ).sql,
    )

  it('a per-model breakdown shares one gate across the (teammate, day, tool) cell', () => {
    const text = build({ withModel: true })
    expect(text).toContain(
      "bool_or(bool_or(ar.billing_lane IS NULL OR ar.billing_lane = 'unknown')) OVER (PARTITION BY ar.teammate_id, (ar.ts_event AT TIME ZONE 'UTC')::date, ar.tool)",
    )
  })

  it('an unknown or null row holds the cell on the old operand', () => {
    const text = build({})
    expect(text).toContain("bool_or(ar.billing_lane IS NULL OR ar.billing_lane = 'unknown')")
    expect(text).toContain("FILTER (WHERE ar.billing_lane <> 'self-billed')")
  })

  it('quarantined sessions are excluded before the gate is decided', () => {
    const text = build({})
    expect(text).toContain("sq.reason = 'api-uncorroborated'")
    expect(text.indexOf('NOT EXISTS')).toBeLessThan(text.indexOf('GROUP BY'))
  })
})

describe('resolveRollupGates bounds the currency test by the worker lookback', () => {
  it('passes the worker default lookback to the source-writes scan', async () => {
    const seen: SQL[] = []
    const tx = { execute: async (q: SQL) => (seen.push(q), []) }
    const coverage = { todayUtc: '2026-11-20', horizonDays: 30, pendingRebuilds: [] }
    await resolveRollupGates(
      tx as never,
      coverage,
      [{ startIso: '2026-11-10T00:00:00.000Z', endIso: '2026-11-15T00:00:00.000Z' }],
      '2026-11-20T10:00:00.000Z',
      '9a1e0000-0000-4000-8000-000000000001',
    )
    const { sql: text, params } = compile(seen[0]!)
    const match = /now\(\) - make_interval\(days => \$(\d+)\)/.exec(text)
    expect(match).not.toBeNull()
    expect(params[Number(match![1]) - 1]).toBe(DEFAULT_RETAG_LOOKBACK_DAYS)
    expect(text).toContain("(wr.result->>'slicesDeferred') IS DISTINCT FROM 'true'")
  })
})
