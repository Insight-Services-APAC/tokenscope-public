// @vitest-environment node
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { startTestDb, stopTestDb, type TestDb } from '../helpers/db'
import { resolvedUsage0202Sql } from '../helpers/resolved-usage-0202'
import {
  measureUsageViewDay,
  rebuildM365Rollup,
  seedAlertVolume,
  seedFinopsSnapshot,
  seedFinopsCampaign,
  seedAssignedVolume,
  setHeavyDefault,
  seedM365Volume,
  seedVolume,
  setM365Switch,
  type AssignedVolume,
  type M365Volume,
  type UsageViewDayCost,
  type VolumeFixture,
} from '../helpers/volume'
import { CI_VOLUME, TODAY_HEAVY_PAST_DAYS, TODAY_HEAVY_ROWS } from '../../volume/seed'
import { SUGGESTION_MIN_TAGGED } from '#shared/schemas/worklist'
import {
  ASSIGNED_FIRST_LOAD,
  ASSIGNED_GATE_ROUTES,
  CAMPAIGN_FIRST_LOAD,
  CAMPAIGN_GATE_ROUTES,
  DEFAULT_GATE_ROUTES,
  OPERATOR_GATE_ROUTES,
  TODAY_HEAVY_GATE_ROUTES,
  GATE_ROUTES,
  M365_FIRST_LOAD,
  M365_GATE_ROUTES,
  PAGE_FIRST_LOAD,
  pageRoutes,
  PREVIEW_FIRST_LOAD,
  PREVIEW_GATE_ROUTES,
  type GateRoute,
} from '../../volume/routes'
import {
  createCapturingDb,
  explainText,
  loadRelationSizes,
  onRunner,
  overTargetNote,
  planFacts,
  readText,
  replayAnalyzed,
  runGateRouteTimed,
  runnerCalibration,
  statementGaps,
  type CapturingDb,
  type PlanNode,
  type RouteResult,
} from './harness'
import { PgDialect } from 'drizzle-orm/pg-core'
import { sessionRowsSql } from '../../../server/usage/session-rows'
import { reconcileUnaccountedUsage } from '../../../server/usage/unaccounted-reconciliation'
import { runUsageRollup, NARROW_REFRESH_DAYS } from '../../../server/workers/usage-rollup'
import { resolveServerClock } from '../../../shared/reports/clock'
import { sumRegions } from '../../../server/finops/practice-measures'
import { computePracticeDay } from '../../../server/finops/practice-store'
import { FINOPS_RUN_BUDGET_MS } from '../../../server/finops/snapshot'
import { runUsageReconciliation, ALWAYS_RECONCILED_PRIOR_DAYS } from '../../../server/workers/usage-reconciliation'
import { evaluateNearLimits } from '../../../server/m365/near-limit'
import { runBudgetAlert } from '../../../server/workers/budget-alert'
import { runPlacementSync } from '../../../server/workers/placement-sync'
import { runRegionReenrichment } from '../../../server/workers/region-reenrichment'
import { runPlacementCheck } from '../../../server/workers/placement-check'
import { startPlacementCycle } from '../../../server/reconciliation/placement-check-store'
import { runVelocityWatch } from '../../../server/workers/velocity-watch'
import { runWentSilent } from '../../../server/workers/went-silent'
import { runAttributionGap } from '../../../server/workers/attribution-gap'
import { runReconciliationGap } from '../../../server/workers/reconciliation-gap'
import { runReconciliation } from '../../../server/workers/reconciliation'
import { runConnectorHealth } from '../../../server/workers/connector-health'
import { runReadPathHealth } from '../../../server/workers/read-path-health'
import { recordJoinerSelectionCap, selectJoinableInstances } from '../../../server/workers/azure-monitor-reader'
import { detectOverEmission } from '../../../server/usage/over-emission-detection'
import { notifyEscalatedOverEmission } from '../../../server/notifications/over-emission'
import { ALERT_KINDS, countsForViewer } from '../../../server/alerts'

import { completeProjectSpend } from '../../../server/usage/complete-spend'
import { monthToDateWindow } from '../../../server/utils/period'
import { sql } from 'drizzle-orm'
import { REQUEST_STATEMENT_TIMEOUT_MS } from '../../../server/db/index'
import { resetReportCache } from '../../../server/reporting/report-cache'
const PAGE_KINDS = ALERT_KINDS.filter((k) => k.output === 'page').map((k) => k.kind)

const hoisted = vi.hoisted(() => ({ db: undefined as unknown }))

vi.mock('../../../server/db/index', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../server/db/index')>()
  return { ...actual, getDb: () => hoisted.db ?? actual.getDb() }
})

const REQUEST_STATEMENT_CEILING = 12
const VIEW_SUBQUERY_ROWS_PER_SESSION_ROW = 20
const PEOPLE_PER_RESPONSE = 50
const SETUP_TIMEOUT_MS = 12 * 60_000

let t: TestDb
let capture: CapturingDb
let fx: VolumeFixture
let viewDay: UsageViewDayCost
const results = new Map<string, RouteResult>()

const resultOf = (id: string): RouteResult => {
  const r = results.get(id)
  if (!r) throw new Error(`volume gate: route ${id} did not run (seeding failed?)`)
  return r
}

beforeAll(async () => {
  t = await startTestDb()
  process.env.DATABASE_URL = t.url
  capture = createCapturingDb(t.url, { statement_timeout: REQUEST_STATEMENT_TIMEOUT_MS })
  hoisted.db = capture.db
  // why(invariant): the gate anchors on today, so its weekends are counted from the anchor; its numbers are then the same on any day of the week.
  fx = await seedVolume(t, { ...CI_VOLUME, todayHeavyRows: TODAY_HEAVY_ROWS, todayHeavyPastDays: TODAY_HEAVY_PAST_DAYS, weekends: 'anchor' })
  viewDay = await measureUsageViewDay(t, fx.lastUsageDay)
  const sizes = await loadRelationSizes(capture.client)
  for (const route of GATE_ROUTES.filter((r) => !r.alertVolume && !r.endedProject && !r.finopsSnapshot && !r.finopsCampaign)) {
    results.set(route.id, await runGateRouteTimed(capture, route, fx, sizes))
  }
  // why(invariant): a close-out answers only for an ended project, so the heavy person's project is ended for these routes alone and put back after.
  const heavyCode = fx.people.heavy.projectCode
  const [before] = await t.client<{ end_date: Date | null }[]>`SELECT end_date FROM project WHERE code = ${heavyCode}`
  await t.client`UPDATE project SET end_date = now() - interval '1 day' WHERE code = ${heavyCode}`
  try {
    for (const route of GATE_ROUTES.filter((r) => r.endedProject)) {
      results.set(route.id, await runGateRouteTimed(capture, route, fx, sizes))
    }
  } finally {
    await t.client`UPDATE project SET end_date = ${before?.end_date ?? null} WHERE code = ${heavyCode}`
  }
  for (const route of OPERATOR_GATE_ROUTES) {
    results.set(route.id, await runGateRouteTimed(capture, route, fx, sizes))
  }
  for (const route of TODAY_HEAVY_GATE_ROUTES) {
    results.set(route.id, await runGateRouteTimed(capture, route, fx, sizes))
  }
  const snapshot = await seedFinopsSnapshot(t)
  try {
    for (const route of GATE_ROUTES.filter((r) => r.finopsSnapshot)) {
      results.set(route.id, await runGateRouteTimed(capture, route, fx, sizes))
    }
    const campaign = await seedFinopsCampaign(t, fx)
    fx.campaignId = campaign.id
    try {
      for (const route of [...GATE_ROUTES.filter((r) => r.finopsCampaign), ...CAMPAIGN_GATE_ROUTES]) {
        results.set(route.id, await runGateRouteTimed(capture, route, fx, sizes))
      }
    } finally {
      await campaign.cleanup()
    }
  } finally {
    await snapshot.cleanup()
  }
  const alerts = await seedAlertVolume(t, fx)
  fx.alertManager = alerts.manager
  try {
    for (const route of GATE_ROUTES.filter((r) => r.alertVolume)) {
      results.set(route.id, await runGateRouteTimed(capture, route, fx, sizes))
    }
  } finally {
    await alerts.cleanup()
  }
}, SETUP_TIMEOUT_MS)

afterAll(async () => {
  if (fx) {
    console.warn(`[volume-gate] size ${JSON.stringify(fx.params)}`)
    console.warn(`[volume-gate] rows ${JSON.stringify(fx.tableRows)}`)
    console.warn(`[volume-gate] view-day ${JSON.stringify(viewDay)}`)
  }
  for (const r of results.values()) console.warn(`[volume-gate] route ${JSON.stringify(r)}`)
  if (capture) await capture.end()
  if (t) await stopTestDb(t)
}, 60_000)

describe('volume gate: the seeded estate', () => {
  it('holds the stated number of people, devices and days', async () => {
    const [row] = await t.client<{ people: string; standins: string; devices: string; days: string }[]>`
      SELECT (SELECT COUNT(*) FROM teammate WHERE email ~ '^p[0-9]{6}@volume[.]test$' AND NOT provisional)::text AS people,
             (SELECT COUNT(*) FROM teammate WHERE provisional)::text AS standins,
             (SELECT COUNT(*) FROM instance_attestation)::text AS devices,
             (SELECT COUNT(DISTINCT day) FROM usage_rollup_daily)::text AS days`
    expect(Number(row!.people)).toBe(fx.params.people)
    expect(Number(row!.standins)).toBe(fx.params.enrolledProvisional)
    expect(Number(row!.devices)).toBe(fx.params.lastDeviceN + fx.params.heavy * (fx.params.heavyDevices - 1))
    expect(Number(row!.days)).toBeGreaterThanOrEqual(Math.floor((fx.params.days * 5) / 7) - 2)
  })

  it('counts every dollar once: the rollup adds up to what the providers reported', async () => {
    const [row] = await t.client<{ rollup: string; providers: string }[]>`
      SELECT (SELECT COALESCE(SUM(cost_usd), 0) FROM usage_rollup_daily)::text AS rollup,
             ((SELECT COALESCE(SUM(cost_usd), 0) FROM actual_spend)
               + (SELECT COALESCE(SUM(actual_usd), 0) FROM reconciliation_record))::text AS providers`
    expect(Number(row!.rollup)).toBeCloseTo(Number(row!.providers), 2)
  })

  it('adds no unconfirmed device session to any total', async () => {
    const [row] = await t.client<{ usd: string; sessions: string }[]>`
      SELECT (SELECT COALESCE(SUM(r.cost_usd), 0) FROM usage_rollup_daily r
                JOIN teammate s ON s.id = r.teammate_id WHERE s.provisional)::text AS usd,
             (SELECT COUNT(*) FROM attribution_record ar
                JOIN teammate s ON s.id = ar.teammate_id WHERE s.provisional)::text AS sessions`
    expect(Number(row!.sessions)).toBeGreaterThan(0)
    expect(Number(row!.usd)).toBe(0)
  })

  it('reads a day of the usage view without re-reading provider rows for every session row', () => {
    expect(viewDay.sessionRows).toBeGreaterThan(5_000)
    expect(viewDay.subplanRows).toBeLessThanOrEqual(viewDay.sessionRows * VIEW_SUBQUERY_ROWS_PER_SESSION_ROW)
  })
})

describe('volume gate: the usage reconciliation at this size', () => {
  const STATEMENT_LIMIT_MS = 45_000
  const DAY_BUDGET_MS = Math.round(120_000 / 35)
  const DAY_BUDGET_PENDING: string | null = null

  class Rollback extends Error {}

  const run = { day: '', ms: 0, changed: -1, rows: 0, failure: null as unknown }
  let t0Run = 0

  beforeAll(
    async () => {
      const [last] = await t.client<{ day: string }[]>`SELECT MAX(day)::text AS day FROM unaccounted_usage`
      run.day = last!.day
      const worker = createCapturingDb(t.url, { statement_timeout: STATEMENT_LIMIT_MS })
      try {
        await worker.db.transaction(async (tx) => {
          const snapshot = (table: string) => sql`
            CREATE TEMP TABLE ${sql.raw(table)} ON COMMIT DROP AS
            SELECT u.teammate_id, u.day, u.tool, u.cost_usd, u.tokens, u.model_gap_reason,
                   (SELECT COALESCE(jsonb_object_agg(m.model, jsonb_build_array(m.cost_usd, m.tokens)), '{}'::jsonb)
                      FROM unaccounted_usage_model m WHERE m.unaccounted_usage_id = u.id) AS models
              FROM unaccounted_usage u WHERE u.day = ${run.day}::date`
          await tx.execute(snapshot('vol_rest_before'))
          t0Run = performance.now()
          await reconcileUnaccountedUsage(tx as never, {
            startDate: run.day,
            endDate: run.day,
            sweepDismissals: false,
          })
          run.ms = Math.round(performance.now() - t0Run)
          await tx.execute(snapshot('vol_rest_after'))
          const [diff] = await tx.execute<{ changed: string; rows: string }>(sql`
            SELECT COUNT(*) FILTER (WHERE b.teammate_id IS NULL OR a.teammate_id IS NULL
                                       OR (b.cost_usd, b.tokens, b.model_gap_reason, b.models)
                                          IS DISTINCT FROM (a.cost_usd, a.tokens, a.model_gap_reason, a.models))::text AS changed,
                   COUNT(*)::text AS rows
              FROM vol_rest_before b
              FULL OUTER JOIN vol_rest_after a USING (teammate_id, day, tool)`)
          run.changed = Number(diff!.changed)
          run.rows = Number(diff!.rows)
          throw new Rollback()
        })
      } catch (err) {
        if (!(err instanceof Rollback)) run.failure = err
      }
      const statements = worker.drain().filter((st) => !/vol_rest_/.test(st.text))
      const gaps = statementGaps(statements, t0Run + run.ms)
      console.warn(
        `[volume-gate] reconcile ${JSON.stringify({ ...run, statements: statements.length, statementMs: gaps, runner: await runnerCalibration(t.client), failure: run.failure ? String((run.failure as Error).message ?? run.failure) : null })}`,
      )
      // why(perf): the same code takes 1 to 4 s on different runners; the slowest statements' analyzed plans, with buffers and spills, say whether that is the disk or the plan
      if (!run.failure) {
        const replay = await replayAnalyzed(t.client, statements)
        if (replay.error) {
          console.warn(`[volume-gate] analyzed replay stopped at reconcile statement ${replay.error.statement}/${statements.length}: ${replay.error.message}`)
        }
        const slowest = gaps.map((ms, i) => ({ ms, i })).sort((a, b) => b.ms - a.ms).slice(0, 3)
        for (const { ms, i } of slowest) {
          const plan = replay.plans[i] ?? '(not replayed)'
          console.warn(
            `[volume-gate] analyzed (reconcile statement ${i + 1}/${statements.length}, ${ms} ms in the run)\n${readText(statements[i]!.text, null, 160)}\n${plan.split('\n').slice(0, 160).join('\n')}`,
          )
        }
      }
      if (run.failure) {
        for (const [i, st] of statements.entries()) {
          const plan = await explainText(t.client, st)
          console.warn(
            `[volume-gate] plan (reconcile statement ${i + 1}/${statements.length})\n${plan.split('\n').slice(0, 70).join('\n')}`,
          )
        }
      }
      await worker.end()
    },
    10 * 60_000,
  )

  it('computes, for one day, exactly the rest-of-day rows the seed wrote', () => {
    expect(run.failure, 'the reconciliation must complete for one day').toBeNull()
    expect(run.rows).toBeGreaterThan(1_000)
    expect(run.changed).toBe(0)
  })

  const budget = DAY_BUDGET_PENDING ? it.fails : it
  budget(
    DAY_BUDGET_PENDING
      ? `still takes more than its ${DAY_BUDGET_MS} ms share of the worker's run for one day (until ${DAY_BUDGET_PENDING})`
      : `reconciles one day inside its ${DAY_BUDGET_MS} ms share of the worker's run`,
    () => {
      expect(run.failure).toBeNull()
      expect(run.ms).toBeLessThanOrEqual(DAY_BUDGET_MS)
    },
  )
})

describe('volume gate: the practice figures at this size', () => {
  // why(perf): a Practice day that is not finished when the run's time is up saves nothing, so one day must fit well inside it.
  const DAY_LIMIT_MS = FINOPS_RUN_BUDGET_MS / 2

  const day = resolveServerClock(new Date()).settledThrough

  beforeAll(async () => {
    await t.client`
      INSERT INTO attribution_aggregate
        (scope_type, scope_id, period_start, period_end, period_kind, tool, model, token_type, query_source, total_tokens, total_cost_usd, record_count)
      SELECT 'teammate', ar.teammate_id, date_trunc('day', ar.ts_event, 'UTC'), date_trunc('day', ar.ts_event, 'UTC') + interval '1 day', 'day',
             ar.tool, ar.model, ar.token_type, ar.query_source, SUM(ar.tokens), SUM(ar.cost_usd), COUNT(*)
        FROM attribution_record ar
       WHERE ar.ts_event >= ((${day}::date - 27)::timestamp AT TIME ZONE 'UTC') AND ar.ts_event < ((${day}::date + 1)::timestamp AT TIME ZONE 'UTC')
       GROUP BY 2, 3, 4, ar.tool, ar.model, ar.token_type, ar.query_source`
    await t.client.unsafe('ANALYZE attribution_aggregate')
  }, 5 * 60_000)
  afterAll(async () => {
    await t.client`TRUNCATE attribution_aggregate`
  }, 60_000)

  it("works out one day inside half of the worker's run", async () => {
    const t0 = performance.now()
    const point = await computePracticeDay(t.db, day, Date.now() + FINOPS_RUN_BUDGET_MS)
    const ms = Math.round(performance.now() - t0)
    const people = point ? sumRegions(point, null).people : null
    console.warn(`[volume-gate] practice day ${JSON.stringify({ day, ms, people })}`)
    expect(people).toBeGreaterThan(3_500)
    expect(ms).toBeLessThanOrEqual(DAY_LIMIT_MS)
  }, FINOPS_RUN_BUDGET_MS + 30_000)
})

describe('volume gate: background work does only what changed', () => {
  const RUN_BUDGET_MS = 120_000
  const STATEMENT_LIMIT_MS = 100_000

  class Rollback extends Error {}

  interface Timed<T> {
    ms: number
    result: T
  }
  const work = {
    failure: null as unknown,
    rollupFirst: null as Timed<Awaited<ReturnType<typeof runUsageRollup>>> | null,
    rollupSecond: null as Timed<Awaited<ReturnType<typeof runUsageRollup>>> | null,
    rollupUnchanged: false,
    slice: null as Timed<Awaited<ReturnType<typeof runUsageRollup>>> | null,
    sliceDay: '',
    sliceTool: '',
    sliceOtherToolsTouched: -1,
    sliceCellRight: false,
    reconcileFull: null as Timed<Awaited<ReturnType<typeof runUsageReconciliation>>> | null,
    reconcileChanged: null as Timed<Awaited<ReturnType<typeof runUsageReconciliation>>> | null,
    restUnchanged: false,
  }

  beforeAll(
    async () => {
      const worker = createCapturingDb(t.url, { statement_timeout: STATEMENT_LIMIT_MS })
      try {
        await worker.db.transaction(async (tx) => {
          const db = tx as never
          const timed = async <T>(fn: () => Promise<T>): Promise<Timed<T>> => {
            const t0 = performance.now()
            const result = await fn()
            return { ms: Math.round(performance.now() - t0), result }
          }
          const one = async (query: ReturnType<typeof sql>): Promise<string> => {
            const [row] = [...(await tx.execute<{ v: string }>(query))]
            return row?.v ?? ''
          }
          const rollupPrint = () =>
            one(sql`SELECT COUNT(*)::text || ':' || COALESCE(MAX(refresh_at)::text, '') AS v FROM usage_rollup_daily`)
          const restPrint = () =>
            one(sql`SELECT COUNT(*)::text || ':' || COALESCE(MAX(computed_at)::text, '') AS v FROM unaccounted_usage`)

          await tx.execute(sql`UPDATE usage_rollup_slice SET rebuilt_at = clock_timestamp() + interval '2 minutes', sessions_at = clock_timestamp() + interval '2 minutes'`)

          work.rollupFirst = await timed(() => runUsageRollup(db, { wideHourUtc: 24 }))
          const before = await rollupPrint()
          work.rollupSecond = await timed(() => runUsageRollup(db, { wideHourUtc: 24 }))
          work.rollupUnchanged = (await rollupPrint()) === before

          const [oldest] = [
            ...(await tx.execute<{ id: string; day: string; tool: string; usd: string }>(sql`
              SELECT ar.id::text AS id, ((ar.ts_event AT TIME ZONE 'UTC')::date)::text AS day, ar.tool,
                     ar.cost_usd::text AS usd
                FROM attribution_record ar
               WHERE ar.teammate_id = ${fx.people.user.teammateId}::uuid
               ORDER BY ar.ts_event ASC
               LIMIT 1`)),
          ]
          work.sliceDay = oldest!.day
          work.sliceTool = oldest!.tool
          await tx.execute(sql`
            UPDATE attribution_record
               SET cost_usd = cost_usd + 1, ts_recorded = clock_timestamp() + interval '5 minutes'
             WHERE id = ${oldest!.id}::uuid`)
          const mark = await one(sql`SELECT clock_timestamp()::text AS v`)
          work.slice = await timed(() => runUsageRollup(db, { wideHourUtc: 24 }))
          work.sliceOtherToolsTouched = Number(
            await one(sql`
              SELECT COUNT(*)::text AS v FROM usage_rollup_daily
               WHERE refresh_at >= ${mark}::timestamptz
                 AND NOT (day = ${work.sliceDay}::date AND tool = ${work.sliceTool})`),
          )
          work.sliceCellRight =
            (await one(sql`
              SELECT (
                (SELECT COALESCE(SUM(cost_usd), 0) FROM usage_rollup_daily
                  WHERE day = ${work.sliceDay}::date AND tool = ${work.sliceTool}
                    AND teammate_id = ${fx.people.user.teammateId}::uuid)
                =
                (SELECT COALESCE(SUM(cost_usd), 0) FROM v_complete_usage
                  WHERE (ts_event AT TIME ZONE 'UTC')::date = ${work.sliceDay}::date AND tool = ${work.sliceTool}
                    AND teammate_id = ${fx.people.user.teammateId}::uuid
                    AND ts_event >= (${work.sliceDay}::timestamp AT TIME ZONE 'UTC')
                    AND ts_event < ((${work.sliceDay}::date + 1)::timestamp AT TIME ZONE 'UTC'))
              )::text AS v`)) === 'true'

          work.reconcileFull = await timed(() => runUsageReconciliation(db))
          await tx.execute(sql`
            INSERT INTO worker_run (worker_name, status, started_at, finished_at)
            VALUES ('usage-reconciliation', 'success',
                    clock_timestamp() + interval '16 minutes', clock_timestamp() + interval '16 minutes')`)
          const restBefore = await restPrint()
          work.reconcileChanged = await timed(() => runUsageReconciliation(db))
          work.restUnchanged = (await restPrint()) === restBefore

          throw new Rollback()
        })
      } catch (err) {
        if (!(err instanceof Rollback)) work.failure = err
      }
      const brief = (r: Timed<unknown> | null) => (r ? { ms: r.ms, ...(r.result as object) } : null)
      console.warn(
        `[volume-gate] workers ${JSON.stringify({
          failure: work.failure ? String((work.failure as Error).message).slice(0, 300) : null,
          rollupFirst: brief(work.rollupFirst),
          rollupSecond: brief(work.rollupSecond),
          slice: { day: work.sliceDay, tool: work.sliceTool, otherToolsTouched: work.sliceOtherToolsTouched, ...brief(work.slice) },
          reconcileFull: brief(work.reconcileFull),
          reconcileChanged: brief(work.reconcileChanged),
        })}`,
      )
      if (work.failure) {
        const sent = worker.drain()
        const last = sent[sent.length - 1]
        if (last) console.warn(`[volume-gate] plan (the worker statement that failed)\n${await explainText(t.client, last)}`)
      }
      await worker.end()
    },
    12 * 60_000,
  )

  it('every worker run here completed', () => {
    expect(work.failure).toBeNull()
  })

  it('the usage rollup, run with nothing new, changes no cell and stays inside its time', () => {
    expect(work.rollupFirst!.result.cellsChanged).toBe(0)
    expect(work.rollupSecond!.result.cellsChanged).toBe(0)
    expect(work.rollupSecond!.result.slicesRecomputed).toBe(0)
    expect(work.rollupSecond!.result.unitPlacementMoves).toBe(0)
    expect(work.rollupSecond!.result.unitSlicesSummed).toBe(0)
    expect(work.rollupSecond!.result.daysRecomputed).toBe(NARROW_REFRESH_DAYS + 1)
    expect(work.rollupUnchanged, 'no rollup row was inserted, deleted or restamped').toBe(true)
    expect(work.rollupFirst!.ms).toBeLessThanOrEqual(RUN_BUDGET_MS)
    expect(work.rollupSecond!.ms).toBeLessThanOrEqual(RUN_BUDGET_MS)
  })

  it('a change to one tool on one day rebuilds that slice, and no other tool or day', () => {
    expect(work.slice!.result.slicesRecomputed).toBe(1)
    expect(work.slice!.result.daysRecomputed).toBe(NARROW_REFRESH_DAYS + 1)
    expect(work.slice!.result.cellsChanged).toBe(1)
    expect(work.sliceOtherToolsTouched).toBe(0)
    expect(work.sliceCellRight, 'the rebuilt cell equals the view').toBe(true)
    expect(work.slice!.ms).toBeLessThanOrEqual(RUN_BUDGET_MS)
  })

  it('the usage reconciliation full pass stays inside its time, and a run with nothing new writes nothing', () => {
    expect(work.reconcileFull!.result.mode).toBe('full')
    expect(work.reconcileFull!.ms).toBeLessThanOrEqual(RUN_BUDGET_MS)
    expect(work.reconcileChanged!.result.mode).toBe('changed')
    expect(work.reconcileChanged!.result.daysReconciled).toBe(ALWAYS_RECONCILED_PRIOR_DAYS + 1)
    expect(work.reconcileChanged!.result.unaccounted.rowsUpserted).toBe(0)
    expect(work.restUnchanged, 'no rest-of-day row was inserted, deleted or restamped').toBe(true)
    expect(work.reconcileChanged!.ms).toBeLessThanOrEqual(RUN_BUDGET_MS)
  })
})

// why(invariant): the gate anchors on today, so on the first UTC day of a month a month-to-date route has no settled day to read.
const FIRST_UTC_DAY = new Date().toISOString().slice(8, 10) === '01'

function describeRoutes(routes: readonly GateRoute[]): void {
  for (const route of routes) {
    if (route.monthToDate && FIRST_UTC_DAY) {
      describe(route.id, () => {
        it('answers 409 on the first UTC day of a month, with no settled day to count', () => {
          expect(resultOf(route.id).error).toContain('409')
        })
      })
      continue
    }
    describe(route.id, () => {
      it('answers', () => {
        const r = resultOf(route.id)
        expect(r.error, `${route.id} failed: ${r.error}`).toBeNull()
        expect(r.statements).toBeGreaterThan(0)
        expect(r.planErrors, 'every statement must be explainable').toEqual([])
      })

      const ceiling = route.statementRatchet ?? REQUEST_STATEMENT_CEILING
      const statements = route.pending?.statements ? it.fails : it
      statements(
        route.pending?.statements
          ? `still sends more than ${ceiling} statements (until ${route.pending.statements})`
          : route.statementRatchet
            ? `sends at most ${ceiling} statements (a ratchet: today's count)`
            : `sends at most ${ceiling} statements`,
        () => {
          const r = resultOf(route.id)
          expect(r.error).toBeNull()
          expect(r.statements).toBeLessThanOrEqual(ceiling)
        },
      )

      const seqScan = route.pending?.seqScan ? it.fails : it
      const allowed = route.allowSeqScan?.table
      seqScan(
        route.pending?.seqScan
          ? `still reads a people-scale table sequentially (until ${route.pending.seqScan})`
          : allowed
            ? `reads only ${allowed} sequentially, on purpose (allowSeqScan)`
            : 'reads no people-scale table sequentially',
        () => {
          const r = resultOf(route.id)
          expect(r.error).toBeNull()
          expect(r.seqScans).toEqual(allowed ? [allowed] : [])
          if (route.allowSeqScan) {
            expect(r.seqScanAt.length).toBeGreaterThan(0)
            for (const at of r.seqScanAt) {
              expect(at).toContain(`${route.allowSeqScan.table} :: `)
              expect(at).toContain(route.allowSeqScan.read)
            }
          }
        },
      )

      if (route.timeCeilingMs) {
        const cap = onRunner(route.timeCeilingMs)
        const timed = route.pending?.time ? it.fails : it
        timed(route.pending?.time ? `still answers in more than ${cap} ms on a CI runner (until ${route.pending.time})` : `answers in at most ${cap} ms on a CI runner, its ${route.timeCeilingMs} ms target with the runner margin (held while it is over 1.5 s)`, () => {
          const r = resultOf(route.id)
          expect(r.error).toBeNull()
          expect(r.ms, r.firstMs ? `timed twice: ${r.firstMs} ms, then ${r.ms} ms` : undefined).toBeLessThanOrEqual(cap)
          const note = overTargetNote(route.id, r.ms, route.timeCeilingMs)
          if (note) console.warn(note)
        })
      }

      if (route.exportCeiling) {
        const cap = route.exportCeiling
        it(`exports at most ${cap.rows} rows, ${cap.bytes} bytes, in ${onRunner(cap.ms)} ms on a CI runner`, () => {
          const r = resultOf(route.id)
          expect(r.error).toBeNull()
          expect(r.largestList).toBeGreaterThan(0)
          expect(r.largestList).toBeLessThanOrEqual(cap.rows)
          expect(r.bytes).toBeLessThanOrEqual(cap.bytes)
          expect(r.ms, r.firstMs ? `timed twice: ${r.firstMs} ms, then ${r.ms} ms` : undefined).toBeLessThanOrEqual(onRunner(cap.ms))
          const note = overTargetNote(`${route.id} export`, r.ms, cap.ms)
          if (note) console.warn(note)
        })
      }

      if (route.peopleList) {
        const people = route.pending?.people ? it.fails : it
        people(
          route.pending?.people
            ? `still returns more than ${PEOPLE_PER_RESPONSE} people (until ${route.pending.people})`
            : `returns at most ${PEOPLE_PER_RESPONSE} people`,
          () => {
            const r = resultOf(route.id)
            expect(r.error).toBeNull()
            expect(r.largestList).toBeLessThanOrEqual(PEOPLE_PER_RESPONSE)
          },
        )
      }
    })
  }
}

function describePages(
  gated: readonly GateRoute[],
  firstLoad: Record<string, { requests: number; statements: number; reads: number }>,
): void {
  const pages = [...new Set(gated.map((r) => r.page))]
  for (const page of pages) {
    it(`${page}: first load stays inside its recorded requests, statements and reads`, () => {
      const recorded = firstLoad[page]
      expect(recorded, `${page} has no recorded first load`).toBeDefined()
      const routes = pageRoutes(gated, page).map((r) => resultOf(r.id))
      for (const r of routes) expect(r.error).toBeNull()
      expect(routes.length).toBeLessThanOrEqual(recorded!.requests)
      expect(routes.reduce((n, r) => n + r.statements, 0)).toBeLessThanOrEqual(recorded!.statements)
      expect(routes.reduce((n, r) => n + r.reads, 0)).toBeLessThanOrEqual(recorded!.reads)
    })
  }
}

describe('volume gate: routes', () => {
  describeRoutes(GATE_ROUTES)
})

describe('volume gate: pages', () => {
  describePages(GATE_ROUTES, PAGE_FIRST_LOAD)
})

describe('volume gate: a FinOps campaign with no stored result', () => {
  describe('routes', () => {
    describeRoutes(CAMPAIGN_GATE_ROUTES)
  })
  describe('pages', () => {
    describePages(CAMPAIGN_GATE_ROUTES, CAMPAIGN_FIRST_LOAD)
  })
})

describe('volume gate: the fleet operator (issue 762): routes', () => {
  describeRoutes(OPERATOR_GATE_ROUTES)
})

describe('volume gate: one person with a heavy live day (issue 814): routes', () => {
  describeRoutes(TODAY_HEAVY_GATE_ROUTES)

  // why(perf): the routes above read the live day up to the hour the gate runs; this reads the whole day, as a run late in the UTC day does
  it("reads their whole live day from the ledger by the person's index, at any hour", async () => {
    const day = fx.params.anchorDay
    const next = new Date(Date.parse(`${day}T00:00:00Z`) + 86_400_000).toISOString().slice(0, 10)
    const query = new PgDialect().sqlToQuery(
      sessionRowsSql({
        teammateId: fx.people.todayHeavy!.teammateId,
        window: { startIso: `${day}T00:00:00.000Z`, endIso: `${next}T00:00:00.000Z` },
        gate: null,
      }),
    )
    const sizes = await loadRelationSizes(t.client)
    const explain = async (text: string) => {
      const [row] = await t.client.unsafe(`EXPLAIN (FORMAT JSON) ${text}`, query.params as never[])
      const json = (row as Record<string, unknown>)['QUERY PLAN']
      const plan = (typeof json === 'string' ? JSON.parse(json) : json) as Array<{ Plan: PlanNode }>
      return planFacts(plan[0]!.Plan, sizes)
    }
    const namedToPlanner = await explain(query.sql.replace(/\(SELECT (\$\d+)::uuid\)/, '$1::uuid'))
    const current = await explain(query.sql)
    console.warn(`[volume-gate] live-day ledger read ${JSON.stringify({ day, namedToPlanner: namedToPlanner.seqScans, current: current.seqScans, indexes: current.indexes })}`)
    expect(query.sql).toMatch(/\(SELECT \$\d+::uuid\)/)
    expect(current.seqScans).toEqual([])
  })

  it('their heavy days are their own tags, so suggestions has history to count', async () => {
    const [row] = await t.client.unsafe(
      `SELECT COUNT(*) FILTER (WHERE project_id IS NOT NULL)::int AS tagged,
              COUNT(*) FILTER (WHERE project_id IS NOT NULL AND project_basis = 'person-tag')::int AS own,
              COUNT(DISTINCT claude_session_id) FILTER (WHERE project_basis = 'person-tag')::int AS sessions
         FROM attribution_record
        WHERE teammate_id = $1::uuid
          AND ts_event >= ($2::date - 2)::timestamp AT TIME ZONE 'UTC'
          AND ts_event < ($2::date + 1)::timestamp AT TIME ZONE 'UTC'`,
      [fx.people.todayHeavy!.teammateId, fx.params.anchorDay],
    )
    expect(row!.tagged).toBeGreaterThan(0)
    expect(row!.own).toBe(row!.tagged)
    expect(row!.sessions).toBeGreaterThanOrEqual(SUGGESTION_MIN_TAGGED)
  })
})

describe('volume gate: the resolved usage view against the one before it (issue 814)', () => {
  const OLD_VIEW = 'zz_v_resolved_usage_0202'
  const READS = 5
  const UTC_START = (param: string) => `(${param}::date)::timestamp AT TIME ZONE 'UTC'`
  const median = (xs: number[]) => [...xs].sort((a, b) => a - b)[Math.floor(xs.length / 2)]!

  type Case = { name: string; where: (rel: string) => string; params: () => string[]; bound: (oldMs: number) => number }
  const cases: Case[] = [
    {
      name: 'a normal person, 90 days',
      where: () =>
        `teammate_id = $1::uuid AND ts_event >= ${UTC_START('$2')} - interval '89 days' AND ts_event < ${UTC_START('$2')} + interval '1 day'`,
      params: () => [fx.people.user.teammateId, fx.lastUsageDay],
      bound: (oldMs) => oldMs * 1.15 + 20,
    },
    {
      name: 'the heavy live day person, today',
      where: () =>
        `teammate_id = $1::uuid AND ts_event >= ${UTC_START('$2')} AND ts_event < ${UTC_START('$2')} + interval '1 day'`,
      params: () => [fx.people.todayHeavy!.teammateId, fx.params.anchorDay],
      bound: (oldMs) => oldMs * 0.6,
    },
    {
      name: 'a whole region, one past month',
      where: () =>
        `region_id = $1::uuid AND ts_event >= ${UTC_START('$2')} - interval '60 days' AND ts_event < ${UTC_START('$2')} - interval '30 days'`,
      params: () => [fx.largestUnit.regionId, fx.lastUsageDay],
      bound: (oldMs) => oldMs * 1.15 + 20,
    },
  ]

  const sqlFor = (rel: string, c: Case) =>
    `SELECT project_id, SUM(cost_usd)::text AS usd, SUM(tokens)::text AS tokens FROM ${rel} WHERE ${c.where(rel)} GROUP BY project_id`

  const timed = async (rel: string, c: Case): Promise<number> => {
    const t0 = performance.now()
    await t.client.unsafe(sqlFor(rel, c), c.params())
    return performance.now() - t0
  }

  const plan = async (rel: string, c: Case): Promise<string> =>
    (await t.client.unsafe(`EXPLAIN (ANALYZE, COSTS OFF, TIMING OFF) ${sqlFor(rel, c)}`, c.params()))
      .map((row) => String((row as Record<string, unknown>)['QUERY PLAN']))
      .join('\n')

  beforeAll(async () => {
    await t.client.unsafe(`DROP VIEW IF EXISTS ${OLD_VIEW}`)
    await t.client.unsafe(resolvedUsage0202Sql(OLD_VIEW))
  }, 60_000)

  afterAll(async () => {
    await t.client.unsafe(`DROP VIEW IF EXISTS ${OLD_VIEW}`)
  }, 60_000)

  for (const c of cases) {
    it(`${c.name}: the same figures, and no slower than before (the heavy day clearly faster)`, async () => {
      const [a, b] = await Promise.all([
        t.client.unsafe(`${sqlFor('v_resolved_usage', c)} ORDER BY 1 NULLS FIRST`, c.params()),
        t.client.unsafe(`${sqlFor(OLD_VIEW, c)} ORDER BY 1 NULLS FIRST`, c.params()),
      ])
      expect(a.length).toBeGreaterThan(0)
      expect(a.map((r) => [r.project_id, r.usd, r.tokens])).toEqual(b.map((r) => [r.project_id, r.usd, r.tokens]))
      await timed('v_resolved_usage', c)
      await timed(OLD_VIEW, c)
      const now: number[] = []
      const old: number[] = []
      for (let i = 0; i < READS; i++) {
        old.push(await timed(OLD_VIEW, c))
        now.push(await timed('v_resolved_usage', c))
      }
      const [oldMs, newMs] = [Math.round(median(old)), Math.round(median(now))]
      console.warn(`[volume-gate] resolved-view ${c.name} old=${oldMs}ms new=${newMs}ms`)
      console.warn(`[volume-gate] resolved-view plan old ${c.name}\n${await plan(OLD_VIEW, c)}`)
      console.warn(`[volume-gate] resolved-view plan new ${c.name}\n${await plan('v_resolved_usage', c)}`)
      expect(newMs).toBeLessThanOrEqual(c.bound(oldMs))
    }, 240_000)
  }
})

describe('volume gate: usage an assignment placed', () => {
  const SAVE_BUDGET_MS = REQUEST_STATEMENT_TIMEOUT_MS
  const ROLLUP_BUDGET_MS = 240_000

  let assigned: AssignedVolume
  let failure: unknown = null
  const sums = { lane: '', helper: '', rollup: '', rollupAll: '', providers: '', assignedLane: '', people: 0 }

  beforeAll(
    async () => {
      try {
        assigned = await seedAssignedVolume(t, fx, capture.client)
        fx.assignedPerson = assigned.coveredPerson
        capture.drain()
        const sizes = await loadRelationSizes(capture.client)
        for (const route of ASSIGNED_GATE_ROUTES) {
          results.set(route.id, await runGateRouteTimed(capture, route, fx, sizes))
        }
        fx.assigned = { assignmentId: assigned.assignmentId, projectId: assigned.projectId, fromDay: assigned.fromDay }
        const offered = process.env.NUXT_PREVIEW_FEATURES
        process.env.NUXT_PREVIEW_FEATURES = 'ai-budget'
        resetReportCache()
        try {
          for (const route of PREVIEW_GATE_ROUTES) {
            results.set(route.id, await runGateRouteTimed(capture, route, fx, sizes))
          }
          console.warn(
            `[volume-gate] preview routes ${JSON.stringify(
              PREVIEW_GATE_ROUTES.map((r) => {
                const x = results.get(r.id)!
                return { id: r.id, ms: x.ms, statements: x.statements, reads: x.reads, seq: x.seqScans, error: x.error }
              }),
            )}`,
          )
        } finally {
          if (offered === undefined) delete process.env.NUXT_PREVIEW_FEATURES
          else process.env.NUXT_PREVIEW_FEATURES = offered
          resetReportCache()
        }
        try {
          await setHeavyDefault(t, fx, assigned.fromDay, true)
          for (const route of DEFAULT_GATE_ROUTES) {
            results.set(route.id, await runGateRouteTimed(capture, route, fx, sizes))
          }
          console.warn(
            `[volume-gate] default routes ${JSON.stringify(
              DEFAULT_GATE_ROUTES.map((r) => {
                const x = results.get(r.id)!
                return { id: r.id, ms: x.ms, statements: x.statements, reads: x.reads, seq: x.seqScans, error: x.error }
              }),
            )}`,
          )
        } finally {
          await setHeavyDefault(t, fx, assigned.fromDay, false)
        }
        const from = assigned.fromDay
        const [row] = await t.client.begin(async (tx) => {
          await tx`SET LOCAL max_parallel_workers_per_gather = 0`
          return tx<{ lane: string; helper: string; rollup: string; assigned_lane: string; people: string }[]>`
          SELECT (SELECT COALESCE(SUM(u.cost_usd), 0) FROM v_resolved_usage u
                   WHERE u.project_id = ${assigned.projectId}::uuid
                     AND u.ts_event >= (${from}::timestamp AT TIME ZONE 'UTC'))::text AS lane,
                 (SELECT COALESCE(SUM(u.cost_usd), 0) FROM v_resolved_usage u
                   WHERE u.project_id = ${assigned.projectId}::uuid
                     AND (u.own_project_id = ${assigned.projectId}::uuid
                          OR (u.own_project_id IS NULL AND u.teammate_id = ANY(ARRAY(
                                SELECT ef.teammate_id FROM usage_effective ef
                                 WHERE ef.shares @> jsonb_build_array(jsonb_build_object('p', ${assigned.projectId}::uuid))))))
                     AND u.ts_event >= (${from}::timestamp AT TIME ZONE 'UTC'))::text AS helper,
                 (SELECT COALESCE(SUM(r.cost_usd), 0) FROM usage_rollup_daily r
                   WHERE r.project_id = ${assigned.projectId}::uuid AND r.day >= ${from}::date)::text AS rollup,
                 (SELECT COALESCE(SUM(u.cost_usd), 0) FROM v_resolved_usage u
                   WHERE u.project_id = ${assigned.projectId}::uuid AND u.basis = 'assigned'
                     AND u.ts_event >= (${from}::timestamp AT TIME ZONE 'UTC'))::text AS assigned_lane,
                 (SELECT COUNT(DISTINCT u.teammate_id) FROM v_resolved_usage u
                   WHERE u.project_id = ${assigned.projectId}::uuid AND u.basis = 'assigned'
                     AND u.ts_event >= (${from}::timestamp AT TIME ZONE 'UTC'))::text AS people`
        })
        sums.lane = row!.lane
        sums.helper = row!.helper
        sums.rollup = row!.rollup
        sums.assignedLane = row!.assigned_lane
        sums.people = Number(row!.people)
        const [all] = await t.client<{ rollup: string; providers: string }[]>`
          SELECT (SELECT COALESCE(SUM(cost_usd), 0) FROM usage_rollup_daily)::text AS rollup,
                 ((SELECT COALESCE(SUM(cost_usd), 0) FROM actual_spend)
                   + (SELECT COALESCE(SUM(actual_usd), 0) FROM reconciliation_record))::text AS providers`
        sums.rollupAll = all!.rollup
        sums.providers = all!.providers
        console.warn(`[volume-gate] assigned sums ${JSON.stringify(sums)}`)
      } catch (err) {
        failure = err
      }
    },
    10 * 60_000,
  )

  it('the assignment was saved, resolved and counted without a failure', () => {
    expect(failure, String((failure as Error | null)?.stack ?? failure)).toBeNull()
  })

  it('covers the whole unit, and gives each of them a resolved row', () => {
    expect(assigned.covered).toBeGreaterThan(fx.params.people / 10)
    expect(assigned.resolvedPeople).toBe(assigned.covered)
  })

  it('the save fits a request, and the rollup settles in a few runs', () => {
    expect(assigned.saveMs).toBeLessThanOrEqual(SAVE_BUDGET_MS)
    expect(assigned.rollupMs).toBeLessThanOrEqual(ROLLUP_BUDGET_MS)
  })

  it('the project gained usage from the people it covers, and no figure disagrees with another', () => {
    expect(Number(sums.assignedLane)).toBeGreaterThan(0)
    expect(sums.people).toBeGreaterThan(fx.params.people / 20)
    expect(Number(sums.lane)).toBeCloseTo(Number(assigned.projectUsdBefore) + Number(sums.assignedLane), 2)
    expect(sums.helper).toBe(sums.lane)
    expect(Number(sums.rollup)).toBeCloseTo(Number(sums.lane), 2)
  })

  it('counts every dollar once, still: the rollup adds up to what the providers reported', () => {
    expect(Number(sums.rollupAll)).toBeCloseTo(Number(sums.providers), 2)
  })

  describe('routes', () => {
    describeRoutes(ASSIGNED_GATE_ROUTES)
  })

  describe('pages', () => {
    describePages(ASSIGNED_GATE_ROUTES, ASSIGNED_FIRST_LOAD)
  })

  describe('the heavy person with a default project of their own (issue 751): routes', () => {
    describeRoutes(DEFAULT_GATE_ROUTES)
  })

  describe('the screens, with the preview on: routes', () => {
    describeRoutes(PREVIEW_GATE_ROUTES)
  })

  describe('the screens, with the preview on: pages', () => {
    describePages(PREVIEW_GATE_ROUTES, PREVIEW_FIRST_LOAD)
  })
})

describe('volume gate: placement from the directory roster', () => {
  const NEW_PEOPLE = 14_000
  const OWED_DAYS = 3
  const RUN_BUDGET_MS = 120_000
  const STATEMENT_LIMIT_MS = 100_000

  class Rollback extends Error {}

  const placed = {
    failure: null as unknown,
    sync: null as { ms: number; result: Awaited<ReturnType<typeof runPlacementSync>> } | null,
    reenrich: null as { ms: number; result: Awaited<ReturnType<typeof runRegionReenrichment>> } | null,
    check: null as { ms: number; result: Awaited<ReturnType<typeof runPlacementCheck>> } | null,
    teammates: -1,
    inAUnit: -1,
    spendRows: -1,
    stillOwed: -1,
    population: -1,
    evidence: -1,
  }

  beforeAll(
    async () => {
      const worker = createCapturingDb(t.url, { statement_timeout: STATEMENT_LIMIT_MS })
      try {
        await worker.db.transaction(async (tx) => {
          const db = tx as never
          const one = async (query: ReturnType<typeof sql>): Promise<number> => {
            const [row] = [...(await tx.execute<{ n: number }>(query))]
            return Number(row?.n ?? -1)
          }
          const timed = async <T>(fn: () => Promise<T>): Promise<{ ms: number; result: T }> => {
            const t0 = performance.now()
            const result = await fn()
            return { ms: Math.round(performance.now() - t0), result }
          }

          await tx.execute(sql`
            WITH owner AS (
              INSERT INTO teammate (entra_oid, email, display_name, region_id, org_unit_id, role, is_active, signed_in_at)
              SELECT 'vol-own-' || ou.code, 'own-' || ou.code || '@volume.test', 'Owner ' || ou.code,
                     ou.region_id, ou.id, 'developer', true, now()
                FROM org_unit ou WHERE ou.code LIKE 'vol-bu-%'
              RETURNING id, org_unit_id
            )
            INSERT INTO cou_owner (org_unit_id, teammate_id) SELECT org_unit_id, id FROM owner`)
          await tx.execute(sql`
            INSERT INTO directory_roster (oid, mail, upn, display_name, department)
            SELECT 'vol-own-' || ou.code, 'own-' || ou.code || '@volume.test', 'own-' || ou.code || '@volume.test',
                   'Owner ' || ou.code, 'Volume'
              FROM org_unit ou WHERE ou.code LIKE 'vol-bu-%'`)
          await tx.execute(sql`
            WITH bu AS (
              SELECT ou.code, (row_number() OVER (ORDER BY ou.code) - 1)::int AS k, COUNT(*) OVER ()::int AS units
                FROM org_unit ou WHERE ou.code LIKE 'vol-bu-%'
            )
            INSERT INTO directory_roster (oid, mail, upn, display_name, department, manager_oid, manager_email)
            SELECT 'vol-new-' || n, 'vol-new-' || n || '@volume.test', 'vol-new-' || n || '@volume.test',
                   'New person ' || n, 'Volume',
                   CASE WHEN n % 10 <> 0 THEN 'vol-own-' || bu.code END,
                   CASE WHEN n % 10 <> 0 THEN 'own-' || bu.code || '@volume.test' END
              FROM generate_series(1, ${NEW_PEOPLE}) AS n
              JOIN bu ON bu.k = n % bu.units`)
          await tx.execute(sql`
            INSERT INTO directory_roster_read (singleton, read_at, users, pages, attempted_at)
            VALUES (true, clock_timestamp(), (SELECT COUNT(*) FROM directory_roster), 15, clock_timestamp())
            ON CONFLICT (singleton) DO UPDATE SET
              read_at = EXCLUDED.read_at, users = EXCLUDED.users, pages = EXCLUDED.pages,
              attempted_at = EXCLUDED.attempted_at, attempt_error = NULL`)
          await tx.execute(sql`
            INSERT INTO pending_placement (provider, actual_source, identity_email, tool, date, cost_usd, input_tokens, output_tokens)
            SELECT 'anthropic', 'anthropic-analytics-api:volume-new', 'vol-new-' || n || '@volume.test', 'claude-code',
                   (now() AT TIME ZONE 'UTC')::date - d, 1.25, 1000, 100
              FROM generate_series(1, ${NEW_PEOPLE}) AS n, generate_series(1, ${OWED_DAYS}) AS d`)

          placed.sync = await timed(() => runPlacementSync(db, { budgetMs: 100_000 }))
          placed.teammates = await one(sql`SELECT COUNT(*)::int AS n FROM teammate WHERE email LIKE 'vol-new-%'`)
          placed.inAUnit = await one(sql`
            SELECT COUNT(*)::int AS n FROM teammate tm JOIN org_unit ou ON ou.id = tm.org_unit_id
             WHERE tm.email LIKE 'vol-new-%' AND ou.code LIKE 'vol-bu-%' AND tm.metadata->>'placedVia' = 'manager-chain'`)
          placed.spendRows = await one(sql`
            SELECT COUNT(*)::int AS n FROM actual_spend a JOIN teammate tm ON tm.id = a.teammate_id
             WHERE tm.email LIKE 'vol-new-%' AND a.source = 'anthropic-analytics-api:volume-new'`)
          placed.stillOwed = await one(sql`SELECT COUNT(*)::int AS n FROM pending_placement WHERE placed_at IS NULL`)

          placed.reenrich = await timed(() => runRegionReenrichment(db))

          await startPlacementCycle(tx as never, null)
          placed.check = await timed(() => runPlacementCheck(db))
          placed.evidence = await one(sql`SELECT COUNT(*)::int AS n FROM placement_evidence`)
          placed.population = placed.check.result.checked + placed.check.result.remaining

          throw new Rollback()
        })
      } catch (err) {
        if (!(err instanceof Rollback)) placed.failure = err
      }
      console.warn(
        `[volume-gate] placement ${JSON.stringify({
          failure: placed.failure ? String((placed.failure as Error).message).slice(0, 400) : null,
          sync: placed.sync && { ms: placed.sync.ms, ...placed.sync.result },
          teammates: placed.teammates,
          inAUnit: placed.inAUnit,
          spendRows: placed.spendRows,
          stillOwed: placed.stillOwed,
          reenrich: placed.reenrich && { ms: placed.reenrich.ms, ...placed.reenrich.result },
          check: placed.check && { ms: placed.check.ms, ...placed.check.result },
          evidence: placed.evidence,
        })}`,
      )
      if (placed.failure) {
        const sent = worker.drain()
        const last = sent[sent.length - 1]
        if (last) console.warn(`[volume-gate] the placement statement that failed\n${last.text.slice(0, 1500)}`)
      }
      await worker.end()
    },
    8 * 60_000,
  )

  it('every placement run here completed', () => {
    expect(placed.failure).toBeNull()
  })

  it('placement-sync creates and bills 14,000 new people in one run, from the roster', () => {
    const run = placed.sync!
    expect(run.result).toMatchObject({
      directory: 'roster',
      rosterRefresh: 'fresh',
      emailsConsidered: NEW_PEOPLE,
      provisioned: NEW_PEOPLE,
      bulkCreated: NEW_PEOPLE,
      errors: 0,
      deadlineHit: false,
    })
    expect(placed.teammates).toBe(NEW_PEOPLE)
    expect(placed.inAUnit).toBe(NEW_PEOPLE - NEW_PEOPLE / 10)
    expect(run.result.viaUnit).toBe(placed.inAUnit)
    expect(run.result.fellToGlobal).toBe(NEW_PEOPLE / 10)
    expect(placed.spendRows).toBe(NEW_PEOPLE * OWED_DAYS)
    expect(placed.stillOwed).toBe(0)
    expect(run.ms).toBeLessThanOrEqual(RUN_BUDGET_MS)
  })

  it('region-reenrichment then looks at every one of them and finds nothing to change', () => {
    const run = placed.reenrich!
    expect(run.result).toMatchObject({ directory: 'roster', rehomed: 0, errors: 0, casRefused: 0, deadlineHit: false })
    expect(run.result.considered).toBeGreaterThanOrEqual(NEW_PEOPLE)
    expect(run.result.unchanged).toBe(run.result.considered)
    expect(run.ms).toBeLessThanOrEqual(RUN_BUDGET_MS)
  })

  it('the placement check gathers everyone, old and new, in one pass', () => {
    const run = placed.check!
    expect(run.result).toMatchObject({ directory: 'roster', remaining: 0, deadlineHit: false })
    expect(run.result.checked).toBeGreaterThanOrEqual(NEW_PEOPLE)
    expect(placed.evidence).toBe(placed.population)
  })
})

describe('volume gate: alerts, the most one person gets in a day', () => {
  const ALERT_CEILING: Record<string, number> = {
    'went-silent': 1,
    'velocity-warning': 1,
    'reconciliation-gap': 1,
    'over-attribution': 1,
    'base-allowance': 1,
  }
  const OVER_THE_LINE: Record<string, string> = {}
  const ONE_PER_PERSON = ['velocity-warning', 'reconciliation-gap', 'over-attribution', 'went-silent', 'base-allowance']
  const STATEMENT_LIMIT_MS = 60_000
  const PRODUCERS_DEADLINE_MS = 3.5 * 60_000

  class Rollback extends Error {}

  interface KindCount {
    category: string
    items: number
    recipients: number
    most: number
    mostRole: string
  }
  const alerts = {
    failure: null as unknown,
    producers: [] as { name: string; pass: number; ms: number; error: string | null }[],
    budgets: { over: 0, nearly: 0, inside: 0, noSpend: 0 },
    kinds: [] as KindCount[],
    raisedOnSecondRun: {} as Record<string, number>,
    toldTwice: {} as Record<string, number>,
    pageKindInboxItems: -1,
    budgetConditions: { over: -1, nearly: -1 },
    managerCounts: {} as Record<string, number>,
    regionAdminCounts: {} as Record<string, number>,
    deviceItemsNotOwn: -1,
  }

  beforeAll(
    async () => {
      const worker = createCapturingDb(t.url, { statement_timeout: STATEMENT_LIMIT_MS })
      try {
        await worker.db.transaction(async (tx) => {
          const db = tx as never
          const startedAt = performance.now()
          const rows = async <T extends Record<string, unknown>>(query: ReturnType<typeof sql>): Promise<T[]> => [
            ...(await tx.execute<T>(query)),
          ]
          const now = new Date(`${fx.lastUsageDay}T23:59:59.000Z`)
          const always = sql`tstzrange('2020-01-01T00:00:00Z'::timestamptz, NULL::timestamptz)`

          await tx.execute(sql`
            INSERT INTO teammate (entra_oid, email, display_name, region_id, org_unit_id, role, is_active, signed_in_at)
            SELECT 'vol-region-admin-' || r.code, 'region-admin-' || r.code || '@volume.test', 'Region admin ' || r.code,
                   r.id, bu.id, 'admin', true, now()
              FROM region r
              JOIN LATERAL (SELECT ou.id FROM org_unit ou
                             WHERE ou.region_id = r.id AND ou.is_cost_owning_unit ORDER BY ou.path LIMIT 1) bu ON true`)
          await tx.execute(sql`
            WITH owner AS (
              INSERT INTO teammate (entra_oid, email, display_name, region_id, org_unit_id, role, is_active, signed_in_at)
              SELECT 'vol-bu-owner-' || ou.code, 'owner-' || ou.code || '@volume.test', 'Owner ' || ou.code,
                     ou.region_id, ou.id, 'developer', true, now()
                FROM org_unit ou
               WHERE ou.is_cost_owning_unit
                 AND EXISTS (SELECT 1 FROM project pr WHERE pr.cost_owning_unit_id = ou.id)
              RETURNING id, org_unit_id
            )
            INSERT INTO cou_owner (org_unit_id, teammate_id) SELECT org_unit_id, id FROM owner`)
          await tx.execute(sql`
            WITH pr AS (
              SELECT id, region_id, cost_owning_unit_id, (row_number() OVER (ORDER BY code) - 1) / 2 AS grp FROM project
            ), first AS (
              SELECT DISTINCT ON (grp) grp, region_id, cost_owning_unit_id FROM pr ORDER BY grp, id
            ), pm AS (
              INSERT INTO teammate (entra_oid, email, display_name, region_id, org_unit_id, role, is_active, signed_in_at)
              SELECT 'vol-pm-' || grp, 'pm-' || grp || '@volume.test', 'Project manager ' || grp,
                     region_id, cost_owning_unit_id, 'manager', true, now()
                FROM first
              RETURNING id, entra_oid
            )
            INSERT INTO project_assignment (project_id, teammate_id, effective, role)
            SELECT pr.id, pm.id, ${always}, 'manager'
              FROM pr JOIN pm ON pm.entra_oid = 'vol-pm-' || pr.grp`)

          const spend = await completeProjectSpend(db, monthToDateWindow(now))
          const projects = await rows<{ id: string }>(sql`SELECT id::text AS id FROM project ORDER BY code`)
          const budgets: { id: string; cap: number }[] = []
          for (const [i, project] of projects.entries()) {
            const used = spend.get(project.id)?.costUsd ?? 0
            if (used < 1) {
              alerts.budgets.noSpend += 1
              continue
            }
            if (i % 20 === 0) {
              budgets.push({ id: project.id, cap: Math.floor(used * 50) / 100 })
              alerts.budgets.over += 1
            } else if (i % 20 === 10) {
              budgets.push({ id: project.id, cap: Math.ceil((used / 0.9) * 100) / 100 })
              alerts.budgets.nearly += 1
            } else {
              budgets.push({ id: project.id, cap: Math.ceil(used * 10) + 100 })
              alerts.budgets.inside += 1
            }
          }
          await tx.execute(sql`
            WITH ev AS (
              INSERT INTO audit_event (event_type, actor_system, payload)
              VALUES ('volume-gate-budget-seed', 'volume-gate', '{}'::jsonb)
              RETURNING id
            )
            INSERT INTO allocation (scope_type, scope_id, budget_usd, effective, allocation_kind, audit_event_id)
            SELECT 'project', (b->>'id')::uuid, (b->>'cap')::numeric, ${always}, 'baseline', ev.id
              FROM ev, jsonb_array_elements(${JSON.stringify(budgets)}::jsonb) AS b`)

          await tx.execute(sql`
            INSERT INTO instance_attestation_health (instance_id, status)
            SELECT ia.instance_id, 'bearer-auth-failed'
              FROM instance_attestation ia
              JOIN volume_seed_person p ON p.teammate_id = ia.teammate_id
             WHERE p.class IN ('user', 'enrolled') AND (p.heavy OR p.n % 100 = 0)`)

          const days = await rows<{ today: string; week_ago: string }>(sql`
            SELECT ((now() AT TIME ZONE 'UTC')::date)::text AS today,
                   ((now() AT TIME ZONE 'UTC')::date - 7)::text AS week_ago`)
          const today = days[0]!.today
          const weekAgo = days[0]!.week_ago
          const producers: [string, (d: never) => Promise<unknown>][] = [
            ['budget-alert', (d) => runBudgetAlert(d, { now })],
            ['velocity-watch', (d) => runVelocityWatch(d, { now })],
            ['went-silent', (d) => runWentSilent(d)],
            ['attribution-gap', (d) => runAttributionGap(d, {})],
            ['reconciliation-gap', (d) => runReconciliationGap(d, { now })],
            ['reconciliation', (d) => runReconciliation(d, { now })],
            ['connector-health', (d) => runConnectorHealth(d)],
            ['read-path-health', (d) => runReadPathHealth(d)],
            ['joiner-selection-cap', async (d) => recordJoinerSelectionCap(d, (await selectJoinableInstances(d)).capHit)],
            ['over-emission', (d) => detectOverEmission(d, { startDate: weekAgo, endDate: today })],
            ['over-emission-escalated', (d) => notifyEscalatedOverEmission(d)],
          ]
          const countByKind = async (): Promise<Record<string, number>> =>
            Object.fromEntries(
              (
                await rows<{ category: string; n: number }>(
                  sql`SELECT category, COUNT(*)::int AS n FROM inbox_item GROUP BY category`,
                )
              ).map((r) => [r.category, r.n]),
            )
          let afterFirst: Record<string, number> = {}
          for (const pass of [1, 2]) {
            for (const [name, run] of producers) {
              const t0 = performance.now()
              let error: string | null = null
              if (t0 - startedAt > PRODUCERS_DEADLINE_MS) {
                alerts.producers.push({ name, pass, ms: 0, error: 'not run: the alert check was out of time' })
                continue
              }
              try {
                await tx.transaction(async (sp) => {
                  await run(sp as never)
                })
              } catch (err) {
                error = String((err as Error).message).slice(0, 300)
              }
              alerts.producers.push({ name, pass, ms: Math.round(performance.now() - t0), error })
              console.warn(`[volume-gate] alert producer ${name} pass ${pass}: ${Math.round(performance.now() - t0)} ms${error ? ` (${error.slice(0, 120)})` : ''}`)
            }
            if (pass === 1) {
              afterFirst = await countByKind()
              alerts.kinds = (
                await rows<Record<string, unknown>>(sql`
                  WITH per AS (
                    SELECT i.category, i.recipient_teammate_id, COUNT(*)::int AS n, MIN(tm.role) AS role
                      FROM inbox_item i JOIN teammate tm ON tm.id = i.recipient_teammate_id
                     GROUP BY i.category, i.recipient_teammate_id
                  )
                  SELECT category, SUM(n)::int AS items, COUNT(*)::int AS recipients, MAX(n)::int AS most,
                         (array_agg(role ORDER BY n DESC, role))[1] AS most_role
                    FROM per GROUP BY category ORDER BY category`)
              ).map((r) => ({
                category: String(r.category),
                items: Number(r.items),
                recipients: Number(r.recipients),
                most: Number(r.most),
                mostRole: String(r.most_role),
              }))
            }
          }
          const afterSecond = await countByKind()
          for (const [kind, n] of Object.entries(afterSecond)) {
            const more = n - (afterFirst[kind] ?? 0)
            if (more > 0) alerts.raisedOnSecondRun[kind] = more
          }

          alerts.toldTwice = Object.fromEntries(
            (
              await rows<{ category: string; n: number }>(sql`
                SELECT category, COUNT(*)::int AS n FROM (
                  SELECT category, recipient_teammate_id, COALESCE(related_entity_kind, '') AS kind,
                         COALESCE(related_entity_id::text, body->>'sync_conflict_id', '') AS thing
                    FROM inbox_item
                   GROUP BY 1, 2, 3, 4 HAVING COUNT(*) > 1
                ) twice GROUP BY category`)
            ).map((r) => [r.category, r.n]),
          )
          const one = async (query: ReturnType<typeof sql>): Promise<number> =>
            Number((await rows<{ n: number }>(query))[0]?.n ?? -1)
          alerts.pageKindInboxItems = await one(sql`
            SELECT COUNT(*)::int AS n FROM inbox_item
             WHERE category IN (${sql.join(PAGE_KINDS.map((k) => sql`${k}`), sql`, `)})`)
          alerts.budgetConditions = {
            over: await one(sql`SELECT COUNT(*)::int AS n FROM alert_condition WHERE kind = 'over-budget' AND cleared_at IS NULL`),
            nearly: await one(sql`SELECT COUNT(*)::int AS n FROM alert_condition WHERE kind = 'budget-nearly-used' AND cleared_at IS NULL`),
          }
          const countsAs = async (teammateId: string | undefined): Promise<Record<string, number>> => {
            if (!teammateId) return {}
            await tx.execute(sql`SELECT set_config('app.user_teammate_id', ${teammateId}, true)`)
            return countsForViewer(tx as never)
          }
          const [pm] = await rows<{ id: string }>(sql`
            SELECT pa.teammate_id::text AS id FROM alert_condition c
              JOIN project_assignment pa ON pa.project_id = c.project_id AND pa.role = 'manager' AND pa.effective @> now()
             WHERE c.kind = 'over-budget' AND c.cleared_at IS NULL LIMIT 1`)
          const [ra] = await rows<{ id: string }>(sql`SELECT id::text AS id FROM teammate WHERE entra_oid LIKE 'vol-region-admin-%' ORDER BY entra_oid LIMIT 1`)
          alerts.managerCounts = await countsAs(pm?.id)
          alerts.regionAdminCounts = await countsAs(ra?.id)
          alerts.deviceItemsNotOwn = await one(sql`
            SELECT COUNT(*)::int AS n FROM alert_delivery d
              JOIN inbox_item i ON i.id = d.inbox_item_id
              JOIN alert_condition c ON c.id = d.alert_condition_id
             WHERE c.kind = 'went-silent' AND c.teammate_id IS DISTINCT FROM i.recipient_teammate_id`)

          throw new Rollback()
        })
      } catch (err) {
        if (!(err instanceof Rollback)) alerts.failure = err
      }
      console.warn(
        `[volume-gate] alerts ${JSON.stringify({
          failure: alerts.failure ? String((alerts.failure as Error).message).slice(0, 400) : null,
          budgets: alerts.budgets,
          kinds: alerts.kinds,
          raisedOnSecondRun: alerts.raisedOnSecondRun,
          toldTwice: alerts.toldTwice,
          pageKindInboxItems: alerts.pageKindInboxItems,
          budgetConditions: alerts.budgetConditions,
          managerCounts: alerts.managerCounts,
          regionAdminCounts: alerts.regionAdminCounts,
          deviceItemsNotOwn: alerts.deviceItemsNotOwn,
          producers: alerts.producers,
        })}`,
      )
      await worker.end()
    },
    5 * 60_000,
  )

  it('the estate was prepared and every producer ran, twice', () => {
    expect(alerts.failure).toBeNull()
    expect(alerts.producers.filter((run) => run.error !== null)).toEqual([])
    expect(alerts.producers).toHaveLength(22)
  })

  it('some projects are over budget and some nearly: each is a condition, a count for its manager', () => {
    expect(alerts.budgets.over).toBeGreaterThan(0)
    expect(alerts.budgets.nearly).toBeGreaterThan(0)
    expect(alerts.budgetConditions.over).toBeGreaterThan(0)
    expect(alerts.budgetConditions.nearly).toBeGreaterThan(0)
    expect(alerts.managerCounts['my-projects'] ?? 0).toBeGreaterThan(0)
  })

  it('work is never an inbox item (issue 693, spec Q1), and a region admin is not counted a project manager', () => {
    expect(alerts.pageKindInboxItems).toBe(0)
    expect(alerts.regionAdminCounts['my-projects']).toBeUndefined()
  })

  it('a device that cannot sign in alerts only the person whose device it is', () => {
    expect(alerts.deviceItemsNotOwn).toBe(0)
  })

  it('no kind gives one person more than its recorded ceiling', () => {
    const unrecorded = alerts.kinds.filter((k) => ALERT_CEILING[k.category] === undefined)
    expect(unrecorded, 'record the measured figure for each of these kinds').toEqual([])
    for (const kind of alerts.kinds) {
      expect(kind.most, `${kind.category}: the most one person got`).toBeLessThanOrEqual(ALERT_CEILING[kind.category]!)
    }
  })

  it('the line: nobody is told twice about one thing, a second run raises nothing new, and the personal kinds come once', () => {
    const over = new Set<string>([...Object.keys(alerts.toldTwice), ...Object.keys(alerts.raisedOnSecondRun)])
    for (const kind of alerts.kinds) {
      if (ONE_PER_PERSON.includes(kind.category) && kind.most > 1) over.add(kind.category)
    }
    expect([...over].sort()).toEqual(Object.keys(OVER_THE_LINE).sort())
    for (const issue of Object.values(OVER_THE_LINE)) expect(issue).toMatch(/^#\d+/)
  })
})

describe('volume gate: admin alert kinds before and after issue 693', () => {
  class Rollback extends Error {}
  const STATEMENT_LIMIT_MS = 60_000
  const measured = {
    failure: null as unknown,
    seeded: { escalatedFlags: -1, syncConflicts: -1, farBehindDevices: -1 },
    runs: [] as { name: string; ms: number; error: string | null }[],
    perKind: [] as { category: string; role: string; recipients: number; items: number; most: number }[],
    counts: { platform: {} as Record<string, number>, region: {} as Record<string, number> },
    regionExpected: { flags: -1, conflicts: -1 },
  }

  beforeAll(
    async () => {
      const worker = createCapturingDb(t.url, { statement_timeout: STATEMENT_LIMIT_MS })
      try {
        await worker.db.transaction(async (tx) => {
          const rows = async <T extends Record<string, unknown>>(query: ReturnType<typeof sql>): Promise<T[]> => [
            ...(await tx.execute<T>(query)),
          ]
          const count = async (query: ReturnType<typeof sql>): Promise<number> =>
            Number((await rows<{ n: number }>(query))[0]?.n ?? -1)

          await tx.execute(sql`
            INSERT INTO teammate (entra_oid, email, display_name, region_id, org_unit_id, role, is_active, signed_in_at)
            SELECT 'vol693-region-admin-' || r.code, 'r693-admin-' || r.code || '@volume.test', 'Region admin ' || r.code,
                   r.id, bu.id, 'admin', true, now()
              FROM region r
              JOIN LATERAL (SELECT ou.id FROM org_unit ou
                             WHERE ou.region_id = r.id AND ou.is_cost_owning_unit ORDER BY ou.path LIMIT 1) bu ON true`)
          await tx.execute(sql`
            INSERT INTO teammate (entra_oid, email, display_name, region_id, org_unit_id, role, is_active, signed_in_at)
            SELECT 'vol693-platform-admin', 'p693-admin@volume.test', 'Platform admin', r.id, bu.id, 'platform-admin', true, now()
              FROM region r
              JOIN LATERAL (SELECT ou.id FROM org_unit ou
                             WHERE ou.region_id = r.id AND ou.is_cost_owning_unit ORDER BY ou.path LIMIT 1) bu ON true
             ORDER BY r.code LIMIT 1`)

          measured.seeded.escalatedFlags = await count(sql`
            WITH ins AS (
              INSERT INTO over_emission (teammate_id, region_id, org_unit_id, day, tool, otel_usd, api_usd, over_usd,
                                         state, resolved_at, resolved_by, resolved_over_usd)
              SELECT p.teammate_id, tm.region_id, tm.org_unit_id, ${fx.lastUsageDay}::date - 1, 'claude-code',
                     12, 2, 10, 'escalated', now() - p.n * interval '1 second', p.teammate_id, 10
                FROM volume_seed_person p JOIN teammate tm ON tm.id = p.teammate_id
               WHERE p.n % 50 = 0
              RETURNING 1
            ) SELECT COUNT(*)::int AS n FROM ins`)

          measured.seeded.syncConflicts = await count(sql`
            WITH ins AS (
              INSERT INTO sync_conflict (connector_id, target_table, target_pk, manual_row_snapshot, sync_row_payload)
              SELECT 'volume-gate', 'project', pr.id,
                     jsonb_build_object('display_name', pr.display_name),
                     jsonb_build_object('display_name', pr.display_name || ' (from the directory)')
                FROM project pr
              RETURNING 1
            ) SELECT COUNT(*)::int AS n FROM ins`)

          const far = await rows<{ instance_id: string }>(sql`
            SELECT instance_id::text AS instance_id FROM (
              SELECT ia.instance_id, row_number() OVER (ORDER BY ia.instance_id) AS k
                FROM instance_attestation ia
               WHERE ia.ts_purged IS NULL AND ia.ts_actual_end IS NULL
                 AND ia.attestation_state IN ('attested', 'unassigned')
                 AND EXISTS (SELECT 1 FROM attribution_record ar
                              WHERE ar.instance_id = ia.instance_id AND ar.ts_event < now() - interval '4 days')
            ) d WHERE k % 20 = 0`)
          const farIds = far.map((r) => r.instance_id)
          await tx.execute(sql`
            DELETE FROM attribution_record
             WHERE instance_id = ANY(${sql.param(farIds)}::uuid[]) AND ts_event >= now() - interval '4 days'`)
          await tx.execute(sql`
            UPDATE instance_attestation SET last_bearer_at = now()
             WHERE instance_id = ANY(${sql.param(farIds)}::uuid[])`)
          measured.seeded.farBehindDevices = farIds.length

          const day: [string, () => Promise<unknown>][] = [
            ...Array.from({ length: 12 }, (_, i): [string, () => Promise<unknown>] => [
              `over-emission-escalated #${i + 1}`,
              () => notifyEscalatedOverEmission(tx as never),
            ]),
            ...Array.from({ length: 2 }, (_, i): [string, () => Promise<unknown>] => [
              `connector-health #${i + 1}`,
              () => runConnectorHealth(tx as never),
            ]),
            ...Array.from({ length: 2 }, (_, i): [string, () => Promise<unknown>] => [
              `attribution-gap #${i + 1}`,
              () => runAttributionGap(tx as never, {}),
            ]),
          ]
          for (const [name, run] of day) {
            const t0 = performance.now()
            let error: string | null = null
            try {
              await tx.transaction(async () => {
                await run()
              })
            } catch (err) {
              error = String((err as Error).message).slice(0, 300)
            }
            if (/#[12]$/.test(name) || error) measured.runs.push({ name, ms: Math.round(performance.now() - t0), error })
          }

          measured.perKind = (
            await rows<Record<string, unknown>>(sql`
              WITH per AS (
                SELECT i.category, tm.role, i.recipient_teammate_id, COUNT(*)::int AS n
                  FROM inbox_item i JOIN teammate tm ON tm.id = i.recipient_teammate_id
                 WHERE i.category IN ('over-emission-escalated', 'sync-conflict', 'attribution-gap')
                 GROUP BY 1, 2, 3
              )
              SELECT category, role, COUNT(*)::int AS recipients, SUM(n)::int AS items, MAX(n)::int AS most
                FROM per GROUP BY 1, 2 ORDER BY 1, 2`)
          ).map((r) => ({
            category: String(r.category),
            role: String(r.role),
            recipients: Number(r.recipients),
            items: Number(r.items),
            most: Number(r.most),
          }))
          const countsAs = async (teammateId: string): Promise<Record<string, number>> => {
            await tx.execute(sql`SELECT set_config('app.user_teammate_id', ${teammateId}, true)`)
            return countsForViewer(tx as never)
          }
          const [pa] = await rows<{ id: string }>(sql`SELECT id::text AS id FROM teammate WHERE entra_oid = 'vol693-platform-admin'`)
          const [ra] = await rows<{ id: string; region: string }>(sql`
            SELECT id::text AS id, region_id::text AS region FROM teammate WHERE entra_oid LIKE 'vol693-region-admin-%' ORDER BY entra_oid LIMIT 1`)
          measured.counts.platform = await countsAs(pa!.id)
          measured.counts.region = await countsAs(ra!.id)
          measured.regionExpected = {
            flags: await count(sql`
              SELECT COUNT(DISTINCT c.teammate_id)::int AS n FROM alert_condition c
               WHERE c.kind = 'over-emission-escalated' AND c.cleared_at IS NULL AND c.region_id = ${ra!.region}::uuid`),
            conflicts: await count(sql`
              SELECT COUNT(*)::int AS n FROM alert_condition c
               WHERE c.kind = 'sync-conflict' AND c.cleared_at IS NULL AND c.region_id = ${ra!.region}::uuid`),
          }
          throw new Rollback()
        })
      } catch (err) {
        if (!(err instanceof Rollback)) measured.failure = err
      }
      console.warn(
        `[volume-gate] admin alert kinds, after issue 693 ${JSON.stringify({
          failure: measured.failure ? String((measured.failure as Error).message).slice(0, 400) : null,
          seeded: measured.seeded,
          perKind: measured.perKind,
          counts: measured.counts,
          regionExpected: measured.regionExpected,
          runs: measured.runs,
        })}`,
      )
      await worker.end()
    },
    5 * 60_000,
  )

  it('seeded the three kinds and ran a day of their producers without a failure', () => {
    expect(measured.failure).toBeNull()
    expect(measured.runs.filter((r) => r.error !== null)).toEqual([])
    expect(measured.seeded.escalatedFlags).toBeGreaterThan(200)
    expect(measured.seeded.syncConflicts).toBeGreaterThan(100)
    expect(measured.seeded.farBehindDevices).toBeGreaterThan(200)
  })

  it('nobody gets an inbox item for any of them (was up to 680 a day for one platform admin)', () => {
    expect(measured.perKind).toEqual([])
  })

  it('a platform admin counts every thing; a region admin counts only their region', () => {
    const p = measured.counts.platform
    expect(p['admin-usage-flags']).toBe(measured.seeded.escalatedFlags)
    expect(p['admin-diagnostics']).toBeGreaterThanOrEqual(measured.seeded.farBehindDevices)
    expect(p['admin-reconciliation']).toBeGreaterThanOrEqual(measured.seeded.syncConflicts)
    const r = measured.counts.region
    expect(r['admin-usage-flags'] ?? 0).toBe(measured.regionExpected.flags)
    expect(r['admin-reconciliation'] ?? 0).toBe(measured.regionExpected.conflicts)
    expect(r['admin-diagnostics']).toBeUndefined()
  })

})

describe('volume gate: Microsoft 365 Copilot per person', () => {
  const RUN_BUDGET_MS = 120_000
  const REBUILD_BUDGET_MS = 240_000
  const STATEMENT_LIMIT_MS = 100_000

  class Rollback extends Error {}

  const m365 = {
    failure: null as unknown,
    seeded: null as M365Volume | null,
    rebuild: null as { runs: number; ms: number; personDays: number } | null,
    near: null as { ms: number; open: number; cleared: number } | null,
    rollupCredits: '',
    personCredits: '',
  }

  beforeAll(
    async () => {
      const offered = process.env.NUXT_PREVIEW_FEATURES
      try {
        m365.seeded = await seedM365Volume(t, fx)
        await setM365Switch(t, true)
        process.env.NUXT_PREVIEW_FEATURES = 'm365-copilot'
        resetReportCache()
        m365.rebuild = await rebuildM365Rollup(t)
        const [sums] = await t.client<{ rollup: string; person: string }[]>`
          SELECT (SELECT COALESCE(SUM(credits), 0) FROM usage_rollup_daily WHERE tool = 'm365-copilot')::text AS rollup,
                 (SELECT COALESCE(SUM(credits), 0) FROM m365_person_day)::text AS person`
        m365.rollupCredits = sums!.rollup
        m365.personCredits = sums!.person

        capture.drain()
        const sizes = await loadRelationSizes(capture.client)
        for (const route of M365_GATE_ROUTES) {
          results.set(route.id, await runGateRouteTimed(capture, route, fx, sizes))
        }
        console.warn(
          `[volume-gate] m365 routes ${JSON.stringify(
            M365_GATE_ROUTES.map((r) => {
              const x = results.get(r.id)!
              return { id: r.id, page: r.page, ms: x.ms, statements: x.statements, reads: x.reads, seq: x.seqScans, bytes: x.bytes, error: x.error }
            }),
          )}`,
        )

        const worker = createCapturingDb(t.url, { statement_timeout: STATEMENT_LIMIT_MS })
        try {
          await worker.db.transaction(async (tx) => {
            const t0 = performance.now()
            const result = await evaluateNearLimits(tx as never, fx.params.anchorDay)
            m365.near = { ms: Math.round(performance.now() - t0), ...result }
            throw new Rollback()
          })
        } catch (err) {
          if (!(err instanceof Rollback)) throw err
        } finally {
          await worker.end()
        }
        console.warn(`[volume-gate] m365 near limits ${JSON.stringify(m365.near)}`)
        console.warn(`[volume-gate] m365 rebuild ${JSON.stringify(m365.rebuild)} credits ${JSON.stringify({ rollup: m365.rollupCredits, person: m365.personCredits })}`)
      } catch (err) {
        m365.failure = err
      } finally {
        await setM365Switch(t, false)
        if (offered === undefined) delete process.env.NUXT_PREVIEW_FEATURES
        else process.env.NUXT_PREVIEW_FEATURES = offered
        resetReportCache()
      }
    },
    15 * 60_000,
  )

  it('seeded the per-person estate, rebuilt the rollup and measured it without a failure', () => {
    expect(m365.failure, String((m365.failure as Error | null)?.stack ?? m365.failure)).toBeNull()
  })

  it('holds a large share of the estate: person-days, sessions on projects, an overrun, a queue, a policy group', () => {
    const s = m365.seeded!
    expect(s.userDays).toBe(fx.params.days - 1)
    expect(s.people).toBeGreaterThan(fx.params.people / 2)
    expect(s.personDays).toBeGreaterThan(200_000)
    expect(s.detailFetches).toBeGreaterThan(1_000)
    expect(s.pendingFetches).toBeGreaterThan(0)
    expect(s.overrunFetches).toBeGreaterThan(0)
    expect(s.sessions).toBeGreaterThan(1_000)
    expect(s.taggedSessions).toBeGreaterThan(500)
    expect(s.restRows).toBeGreaterThan(50_000)
    expect(s.restRows).toBeLessThan(s.personDays)
    expect(s.policyMembers).toBeGreaterThan(1_000)
  })

  it('the rebuild the switch asks for settles inside its budget, and the rollup holds every credit once', () => {
    expect(m365.rebuild!.personDays).toBeGreaterThan(0)
    expect(m365.rebuild!.ms).toBeLessThanOrEqual(REBUILD_BUDGET_MS)
    expect(Math.abs(Number(m365.rollupCredits) - Number(m365.personCredits))).toBeLessThan(1)
  })

  it('the near-limit count over the whole estate finishes inside the worker run budget and finds people', () => {
    expect(m365.near!.ms).toBeLessThanOrEqual(RUN_BUDGET_MS)
    if (FIRST_UTC_DAY) expect(m365.near!.open).toBe(0)
    else expect(m365.near!.open).toBeGreaterThan(0)
  })

  describe('routes', () => {
    describeRoutes(M365_GATE_ROUTES)
  })

  describe('the Microsoft page', () => {
    describePages(M365_GATE_ROUTES.filter((r) => r.page === 'm365: microsoft page'), M365_FIRST_LOAD)
  })
})
