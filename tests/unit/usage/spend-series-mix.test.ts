// @vitest-environment node
import { describe, it, expect } from 'vitest'
import type { SQL } from 'drizzle-orm'
import { PgDialect } from 'drizzle-orm/pg-core'
import { ONE_PROJECT_PAGE } from '../../../server/usage/complete-spend'
import { spendModelSeriesWithTaggedDays, type SpendQuery } from '../../../server/usage/spend'

const P = '9a1e0000-0000-4000-8000-000000000001'
const at = (day: string) => `${day}T00:00:00.000Z`
const PAGE = { startIso: at('2026-09-05'), endIso: at('2026-09-11') }
const BURN = { startIso: at('2026-09-01'), endIso: at('2026-09-11') }

const group = (o: Record<string, unknown>) => ({
  d_day: null, model: null, usage_provenance: 'otel-emitted', gap_reason: null, usd: '0', tokens: '0', interactions: '0',
  unpriced: '0', unpriced_records: '0', tools: ['claude-code'], a_tagged: null, across: false, ...o,
})

const recordingDb = (rows: unknown[]) => {
  const queries: string[] = []
  return {
    queries,
    db: {
      execute: async (q: SQL) => {
        queries.push(new PgDialect().sqlToQuery(q).sql.replace(/\s+/g, ' '))
        return rows
      },
    } as never,
  }
}
const q = (window: SpendQuery['window'], read: SpendQuery['scope']['read'] = ONE_PROJECT_PAGE): SpendQuery => ({
  scope: { projectIds: [P], read }, window, archivedThrough: Promise.resolve('2026-09-03'),
})

describe('the money by model beside the day series, from one scan', () => {
  const rows = [
    group({ d_day: '2026-09-02', model: 'claude-fable-5', usd: '7', a_tagged: 'true' }),
    group({ d_day: '2026-09-06', model: 'claude-fable-5', usd: '3', a_tagged: 'false' }),
    group({ model: 'claude-fable-5', usd: '3', a_tagged: 'false', across: true }),
  ]

  it('never counts the by-model groups as a day, nor the other way round', async () => {
    const { db, queries } = recordingDb(rows)
    const r = await spendModelSeriesWithTaggedDays(db, q(PAGE), PAGE, BURN)
    expect(queries).toHaveLength(1)
    expect(r.series.map((s) => s.rows.map((x) => [x.dims.day, x.usd]))).toEqual([[['2026-09-06', 3]], [['2026-09-02', 7], ['2026-09-06', 3]]])
    expect([...r.taggedDays]).toEqual(['2026-09-02'])
    expect(r.mix.rows.map((x) => [x.dims.model, x.usd])).toEqual([['claude-fable-5', 3]])
    expect(r.mix.totalUsd).toBe(3)
  })

  it('says for each window on its own whether it reaches below the archive floor', async () => {
    const r = await spendModelSeriesWithTaggedDays(recordingDb(rows).db, q(PAGE), PAGE, BURN)
    expect(r.series[1].floor.windowReachesBelow).toBe(true)
    expect(r.mix.floor).toEqual({ archivedThrough: '2026-09-03', windowReachesBelow: false })
  })

  it('reads the rows once, with no DISTINCT over them, and takes the second answer from their groups', async () => {
    const { db, queries } = recordingDb(rows)
    await spendModelSeriesWithTaggedDays(db, q(PAGE), PAGE, BURN)
    const [scan, answers] = [queries[0]!.slice(0, queries[0]!.indexOf('FROM fine f')), queries[0]!.slice(queries[0]!.indexOf('FROM fine f'))]
    expect(scan.slice(0, scan.lastIndexOf('SELECT'))).not.toContain('DISTINCT')
    expect(answers).not.toMatch(/v_resolved_usage|usage_rollup_daily/)
    expect(answers.match(/FROM fine f/g)).toHaveLength(2)
  })

  it('reads the money by model on its own when the scan starts before the span the gate proved and the page window does not', async () => {
    const gate = (spanStart: string) => ({
      ...ONE_PROJECT_PAGE,
      own: { settledThrough: '2026-09-10', todayUtc: '2026-09-11', spanStart, members: [P], archiveFloor: null },
    })
    const statements = async (spanStart: string) => {
      const { db, queries } = recordingDb([])
      await spendModelSeriesWithTaggedDays(db, q(PAGE, gate(spanStart)), PAGE, BURN)
      return queries.map((s) => [s.includes('NOT (own.teammate_id = ANY('), s.includes('NULL::text AS d_day')])
    }
    expect(await statements('2026-09-01')).toEqual([[true, true]])
    expect(await statements('2026-09-05')).toEqual([[false, false], [true, false]])
    expect(await statements('2026-09-08')).toEqual([[false, true]])
  })

  it('reads the parts apart when the burn window starts after the page window', async () => {
    const { db, queries } = recordingDb([])
    await spendModelSeriesWithTaggedDays(db, q(BURN), BURN, PAGE)
    expect(queries).toHaveLength(3)
  })
})
