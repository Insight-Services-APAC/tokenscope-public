// @vitest-environment node
import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import { randomUUID } from 'node:crypto'
import { sql } from 'drizzle-orm'
import { startTestDb, stopTestDb, type TestDb } from '../helpers/db'
import { buildUsageRollup } from '../helpers/usage-rollup'
import * as schema from '../../../drizzle/schema'
import { coveredMonths, retireMonth, runArchiveProviderLane } from '../../../server/workers/archive-provider-lane'
import { upsertActualSpend } from '../../../server/workers/analytics-poller'
import { cellOf, pickSample, type LaneProbe } from '../../../server/usage/provider-lane-probes'
import { upsertProviderUsageFact, type FactRow } from '../../../server/workers/provider-fact'
import { tagUnaccountedTx } from '../../../server/utils/tag-unaccounted'
import { reconcileUnaccountedUsage } from '../../../server/usage/unaccounted-reconciliation'
import { runBilledUnitRollup } from '../../../server/billed/billed-unit-writer'
import { PROVIDER_LANE_READERS, type LaneReader } from '../../../server/usage/provider-lane-readers'
import { fetchTeammateContribution } from '../../../server/reporting/teammate'
import { wholeCompanyUsage } from '../../../server/reporting/engine/scope'
import { fetchCostCentreBurnDrivers } from '../../../server/reporting/cost-centres'
import { completeProjectModelMix, completeTeammateModelMix, ONE_PROJECT_PAGE } from '../../../server/usage/complete-spend'
import { contextWindowResidency } from '../../../server/usage/context-residency'
import { fetchProviderDayDetail } from '../../../server/usage/provider-day-detail'
import { teammateClaudeWindow, teammateWindowDaily, teammateWindowDailyForProjects, teammateWindowProjects } from '../../../server/usage/me-usage-window'
import { drainUnitDirty, markPlacementMoves, unitUsageByUnit, unitUsageTotal } from '../../../server/usage/usage-unit-daily'


const REGION = '9a1e0000-0000-4000-8000-0000000b0001'
const UNIT_A = '9a1e0000-0000-4000-8000-0000000b00a1'
const UNIT_B = '9a1e0000-0000-4000-8000-0000000b00b1'
const PERSON = '9a1e0000-0000-4000-8000-0000000b00a2'
const LANE_PERSON = '9a1e0000-0000-4000-8000-0000000b00e2'
const OTEL_PERSON = '9a1e0000-0000-4000-8000-0000000b00d2'
const MOVER = '9a1e0000-0000-4000-8000-0000000b00d3'
const INSTANCE = '9a1e0000-0000-4000-8000-0000000b00f1'
const PROJECT = '9a1e0000-0000-4000-8000-0000000b00c1'

const JUNE = '2025-06-01'
const JULY = '2025-07-01'
const AUG = '2025-08-01'
const SEP = '2025-09-01'
const NOW = new Date('2026-11-25T05:00:00.000Z')
// why(invariant): every run here carries a budget under the test timeout, so a slow run ends as a refusal and rolls back instead of staying alive in the database and holding locks the next test waits on.
const RUN_BUDGET_MS = 90_000
const TEST_TIMEOUT_MS = 120_000
const budget = () => Date.now() + RUN_BUDGET_MS
const ANTHROPIC = 'anthropic-analytics-api:org-r'
const GITHUB = 'copilot-consumption:ent-r'

let t: TestDb
let laneTotalBefore = 0

const laneTotal = async () =>
  (await fetchTeammateContribution(t.db, wholeCompanyUsage, LANE_PERSON, { startIso: `${JUNE}T00:00:00.000Z`, endIso: `${SEP}T00:00:00.000Z` })).headlineUsd

function tokenRow(date: string, over: Partial<FactRow>): FactRow {
  return fact(date, { costType: null, costUsd: null, inputTokens: 100, outputTokens: 50, requests: 3, ...over })
}

function fact(date: string, over: Partial<FactRow>): FactRow {
  return {
    source: ANTHROPIC,
    provider: 'anthropic',
    providerOrgId: null,
    providerEnterpriseId: null,
    teammateId: PERSON,
    actorRef: null,
    date,
    tool: 'claude-code',
    model: 'claude-sonnet-4-6',
    costType: 'tokens',
    contextWindow: null,
    costUsd: 5,
    currency: 'USD',
    inputTokens: null,
    outputTokens: null,
    cacheReadTokens: null,
    cacheCreationTokens: null,
    requests: null,
    webSearchRequests: null,
    ...over,
  }
}

const GOVERNANCE = {
  key: { providerOrgId: null, providerEnterpriseId: null },
  verdict: { exempt: false, source: 'legacy-heuristic' as const },
}

// why(invariant): the Anthropic cost rows come through the real provider-pull writer, so its clamp and its columns are the ones under test, not a hand-built row.
async function pull(teammateId: string, date: string, costUsd: number): Promise<boolean> {
  return upsertActualSpend(
    t.db,
    { teammateId, date, tool: 'claude-code', inputTokens: 100, outputTokens: 50, costUsd, rawPayload: { fixture: true } },
    'anthropic-analytics-api',
    GOVERNANCE,
  )
}

async function seedMonth(month: string, usd: number): Promise<void> {
  const d = (n: number) => `${month.slice(0, 8)}${String(n).padStart(2, '0')}`
  await upsertProviderUsageFact(t.db, fact(d(10), { costUsd: usd }))
  await pull(PERSON, d(10), usd + 4)
  await upsertProviderUsageFact(t.db, tokenRow(d(10), {}))
  await upsertProviderUsageFact(t.db, tokenRow(d(18), { teammateId: OTEL_PERSON }))
  await upsertProviderUsageFact(t.db, fact(d(12), { model: 'claude-opus-4-7', costUsd: 3 }))
  await upsertProviderUsageFact(t.db, fact(d(12), { model: 'claude-opus-4-7', costType: 'adjustment', costUsd: 0.5 }))
  await upsertProviderUsageFact(
    t.db,
    fact(d(14), { source: GITHUB, provider: 'github', tool: 'copilot-cli', model: null, costType: 'ai-credits', costUsd: 2, inputTokens: null, outputTokens: null }),
  )
  await upsertProviderUsageFact(t.db, fact(d(20), { teammateId: LANE_PERSON, costUsd: usd }))
  await pull(LANE_PERSON, d(20), usd + 3)
  await upsertProviderUsageFact(t.db, fact(d(16), { teammateId: null, actorRef: 'ghost@ar.test', costUsd: 1 }))
  await t.db.insert(schema.attributionRecord).values({
    instanceId: INSTANCE,
    claudeSessionId: `sess-${randomUUID().slice(0, 8)}`,
    teammateId: OTEL_PERSON,
    regionId: REGION,
    orgUnitId: UNIT_A,
    // why(invariant): the stamp puts this OTel row under the Business Unit; reconciled rows carry a null unit, so only this row gives the Business Unit readers a figure to keep.
    costOwningUnitId: UNIT_A,
    tool: 'claude-code',
    model: 'claude-opus-4-7',
    tokenType: 'output',
    tokens: 10n,
    costUsd: '2.000000',
    fidelityTier: 'tier-1',
    costBasis: 'estimated',
    tsEvent: new Date(`${d(18)}T12:00:00.000Z`),
    sourceRunId: randomUUID(),
    billingLane: 'provider-billed',
  })
  await upsertProviderUsageFact(t.db, fact(d(18), { teammateId: OTEL_PERSON, costUsd: 6 }))
  await pull(OTEL_PERSON, d(18), 6)
}

// why(invariant): one tagged OTel row on the last day below the floor and one on the first day at it, so a window across the floor shows a day counted twice or dropped.
async function seedEdgeDay(day: string, usd: number): Promise<void> {
  await t.db.insert(schema.attributionRecord).values({
    instanceId: INSTANCE,
    claudeSessionId: `edge-${day}`,
    teammateId: OTEL_PERSON,
    regionId: REGION,
    orgUnitId: UNIT_A,
    costOwningUnitId: UNIT_A,
    projectId: PROJECT,
    tool: 'claude-code',
    model: 'claude-opus-4-7',
    tokenType: 'output',
    tokens: 10n,
    costUsd: usd.toFixed(6),
    fidelityTier: 'tier-1',
    costBasis: 'estimated',
    tsEvent: new Date(`${day}T12:00:00.000Z`),
    sourceRunId: randomUUID(),
    billingLane: 'provider-billed',
  })
}

// why(invariant): the four person-window readers, run live (no rollup gate), over a day-aligned window across the floor and a window that starts mid-day.
async function edgeReaders(): Promise<{ whole: { claude: unknown }; midday: { claude: unknown } }> {
  const whole = { startIso: '2025-06-30T00:00:00.000Z', endIso: '2025-07-02T00:00:00.000Z' }
  const midday = { startIso: '2025-06-30T06:00:00.000Z', endIso: '2025-07-02T00:00:00.000Z' }
  const run = async (w: { startIso: string; endIso: string }) => {
    const daily = await teammateWindowDaily(t.db, OTEL_PERSON, w)
    const projects = await teammateWindowProjects(t.db, OTEL_PERSON, w)
    const forProjects = await teammateWindowDailyForProjects(t.db, OTEL_PERSON, w, [PROJECT])
    const claude = await teammateClaudeWindow(t.db, OTEL_PERSON, w, { from: '2025-06-30', to: '2025-07-01' })
    return {
      days: daily.days.map((d) => [d.day, d.costUsd]),
      projects: projects.map((x) => [x.code, x.mineUsd]),
      forProjects: [...forProjects.entries()].sort(),
      claude: { activeDays: claude.activeDays, surfaces: claude.surfaces },
    }
  }
  return { whole: await run(whole), midday: await run(midday) }
}

async function settle(): Promise<void> {
  await buildUsageRollup(t.db)
  await reconcileUnaccountedUsage(t.db, { startDate: JUNE, endDate: '2025-09-30' })
  await t.client`UPDATE unaccounted_usage SET project_id = ${PROJECT}::uuid WHERE teammate_id = ${PERSON}::uuid`
  await buildUsageRollup(t.db)
  // why(invariant): the helper back-dates every source write by 10 minutes, so a day's slice built before the reconcile reads as newer than the reconciled write and the incremental run skips it; production writes carry real times and are picked up, so the fixture requests the refresh itself.
  await t.client`
    INSERT INTO usage_rollup_refresh (teammate_id) VALUES (${PERSON}::uuid), (${OTEL_PERSON}::uuid), (${LANE_PERSON}::uuid)
    ON CONFLICT (teammate_id) DO UPDATE SET requested_at = now()`
  await buildUsageRollup(t.db)
  const gaps = await t.client<{ p: string; d: string; view_cents: string; rollup_cents: string }[]>`
    SELECT COALESCE(v.p, r.p) AS p, COALESCE(v.d, r.d) AS d, COALESCE(v.c, 0)::text AS view_cents, COALESCE(r.c, 0)::text AS rollup_cents
      FROM (SELECT teammate_id::text AS p, (ts_event AT TIME ZONE 'UTC')::date::text AS d, round(sum(cost_usd) * 100) AS c
              FROM v_resolved_usage GROUP BY 1, 2) v
      FULL JOIN (SELECT teammate_id::text AS p, day::text AS d, round(sum(cost_usd) * 100) AS c
                   FROM usage_rollup_daily GROUP BY 1, 2) r ON r.p = v.p AND r.d = v.d
     WHERE COALESCE(v.c, 0) <> COALESCE(r.c, 0)
     ORDER BY 1, 2 LIMIT 5`
  if (gaps.length > 0) throw new Error(`the fixture rollup does not match the live view: ${JSON.stringify(gaps)}`)
  await markPlacementMoves(t.db)
  for (let i = 0; i < 20; i++) if (!(await drainUnitDirty(t.db)).remaining) break
  for (let i = 0; i < 20; i++) if (!(await runBilledUnitRollup(t.db, { now: NOW })).remaining) break
}

async function figures(from: string, to: string): Promise<Record<string, unknown>> {
  const sum = async (query: string) => {
    const [row] = await t.client.unsafe<{ v: string | null }[]>(query)
    return Number(row!.v ?? 0)
  }
  const w = `>= '${from}'::date AND day < '${to}'::date`
  return {
    rollup: await sum(`SELECT sum(cost_usd)::text AS v FROM usage_rollup_daily WHERE day ${w}`),
    rollupTokens: await sum(`SELECT sum(tokens)::text AS v FROM usage_rollup_daily WHERE day ${w}`),
    unitUsage: await sum(`SELECT sum(cost_usd)::text AS v FROM usage_unit_daily WHERE day ${w}`),
    billed: await sum(`SELECT sum(amount_usd)::text AS v FROM billed_unit_daily WHERE day ${w}`),
    unaccounted: await sum(`SELECT sum(cost_usd)::text AS v FROM unaccounted_usage WHERE day ${w}`),
    gapReasons: (
      await t.client<{ r: string | null }[]>`
        SELECT model_gap_reason AS r FROM unaccounted_usage WHERE day >= ${from}::date AND day < ${to}::date ORDER BY id`
    ).map((r) => r.r),
    monthFloor: (await t.client<{ m: string | null }[]>`SELECT (SELECT min(month_floor)::text FROM v_usage_month_floor) AS m`)[0]!.m,
  }
}

async function floor(): Promise<string | null> {
  const [row] = await t.client<{ at: string | null }[]>`
    SELECT archived_through::text AS at FROM provider_usage_archive_state WHERE id = 'singleton'`
  return row!.at
}

async function laneRows(from: string, to: string): Promise<number> {
  const [r] = await t.client<{ n: number }[]>`
    SELECT count(*)::int AS n FROM provider_usage_fact WHERE date >= ${from}::date AND date < ${to}::date`
  return r!.n
}

// why(invariant): a mix is compared row by row with money rounded to the cent, so a moved model row cannot hide behind an equal total.
const rounded = (v: unknown): unknown =>
  typeof v === 'number'
    ? Math.round(v * 100) / 100
    : Array.isArray(v)
      ? v.map(rounded).map((x) => JSON.stringify(x)).sort().map((x) => JSON.parse(x))
      : v && typeof v === 'object'
        ? Object.fromEntries(Object.entries(v).map(([k, x]) => [k, rounded(x)]))
        : v

// why(invariant): the total-only consumers read these views at person, day, tool and unit grain, so their actual output is compared before and after, not inferred from the rollup comparison.
async function viewTotals(from: string, to: string): Promise<unknown> {
  const out: Record<string, unknown> = {}
  for (const view of ['v_complete_usage', 'v_resolved_usage', 'v_resolved_usage_current', 'v_teammate_usage_daily']) {
    const dayCol = view === 'v_teammate_usage_daily' ? 'day' : "(ts_event AT TIME ZONE 'UTC')::date"
    const unit = 'cost_owning_unit_id'
    const money = view === 'v_teammate_usage_daily' ? 'usage_usd' : 'cost_usd'
    out[view] = await t.client.unsafe(
      `SELECT teammate_id::text AS p, ${dayCol}::text AS d, tool AS t, ${unit}::text AS u,
              round(COALESCE(sum(${money}), 0) * 100)::text AS cents, COALESCE(sum(tokens), 0)::text AS tokens
         FROM ${view}
        WHERE ${dayCol} >= '${from}'::date AND ${dayCol} < '${to}'::date
        GROUP BY 1, 2, 3, 4
       HAVING COALESCE(sum(${money}), 0) <> 0 OR COALESCE(sum(tokens), 0) <> 0
        ORDER BY 1, 2, 3, 4`,
    )
  }
  return out
}

// why(invariant): a probe that answers differently once the lane is gone stands in for any reader whose figure the delete would change.
function flakyReader(): LaneReader {
  // why(invariant): the proof calls each probe once per covered month in each phase, so only the July calls change the figure: $1.25 before, $2.50 after, whatever months the run covers.
  let julyCalls = 0
  const probe: LaneProbe = async (_db, month) => {
    if (month !== '2025-07-01') return { keys: [], cells: [] }
    julyCalls += 1
    return { keys: [], cells: [cellOf('Unit A', '2025-07-10', 'mutant', { n: julyCalls }, 1.25 * julyCalls)] }
  }
  return { ...PROVIDER_LANE_READERS[0]!, id: 'mutant', label: 'a reader that changes', proof: 'probed', probes: [probe], floorProbe: undefined }
}

beforeAll(async () => {
  t = await startTestDb()
  await t.client`INSERT INTO region (id, code, display_name) VALUES (${REGION}::uuid, 'ar', 'Archive retire')`
  await t.client`
    INSERT INTO org_unit (id, region_id, path, code, display_name, unit_type, is_cost_owning_unit) VALUES
      (${UNIT_A}::uuid, ${REGION}::uuid, 'ara', 'ara', 'Unit A', 'bu', TRUE),
      (${UNIT_B}::uuid, ${REGION}::uuid, 'arb', 'arb', 'Unit B', 'bu', TRUE)`
  await t.client`
    INSERT INTO teammate (id, entra_oid, email, display_name, region_id, org_unit_id, role, signed_in_at, joined_at) VALUES
      (${PERSON}::uuid, 'oid-ar-p', 'p@ar.test', 'Pat', ${REGION}::uuid, ${UNIT_A}::uuid, 'developer', now(), '2025-01-01'),
      (${OTEL_PERSON}::uuid, 'oid-ar-s', 's@ar.test', 'Sam', ${REGION}::uuid, ${UNIT_A}::uuid, 'developer', now(), '2025-01-01')`
  // why(invariant): a person who never signed in has no reconciled rows, so the provider lane's own rows carry the usage and the cost owner follows the person's current Business Unit.
  await t.client`
    INSERT INTO teammate (id, entra_oid, email, display_name, region_id, org_unit_id, role, signed_in_at, joined_at)
    VALUES (${LANE_PERSON}::uuid, 'oid-ar-l', 'l@ar.test', 'Lee', ${REGION}::uuid, ${UNIT_A}::uuid, 'developer', NULL, '2025-01-01')`
  await t.db.insert(schema.instanceAttestation).values({
    instanceId: INSTANCE,
    principalOid: 'oid-ar-s',
    teammateId: OTEL_PERSON,
    projectCodeHash: 'h-ar',
    rawProjectCode: 'AR',
    tool: 'claude-code',
    // why(invariant): enrolled months before the first usage; an enrolment date is not history, so the proof still covers only the two months with usage.
    tsStart: new Date('2025-01-01T00:00:00.000Z'),
    regionId: REGION,
    orgUnitId: UNIT_A,
  })
  await t.client`
    INSERT INTO preview_feature_setting (key, m365_copilot) VALUES ('policy', false)
    ON CONFLICT (key) DO UPDATE SET m365_copilot = false`
  await t.client`
    INSERT INTO project (id, code, code_hash, display_name, type, region_id, cost_owning_unit_id)
    VALUES (${PROJECT}::uuid, 'AR-P', 'h-ar-p', 'Archive project', 'billable', ${REGION}::uuid, ${UNIT_A}::uuid)`
  await seedMonth(JUNE, 5)
  await seedMonth(JULY, 7)
  await seedMonth(AUG, 11)
  await seedEdgeDay('2025-06-30', 1.25)
  await seedEdgeDay('2025-07-01', 2.75)
  await settle()
  laneTotalBefore = await laneTotal()
}, 240_000)

afterAll(async () => {
  await stopTestDb(t)
})

describe('the proof is the transaction: the real readers run before and after the delete', () => {
  it('moving the floor to the end of a month proves every month below it as well', async () => {
    const covered = await coveredMonths(t.db, JULY)
    expect(covered).toEqual([JUNE, JULY])
  })

  it('a reader whose figure changes once the lane is gone refuses the month and rolls everything back', async () => {
    const rows = await laneRows(JULY, AUG)
    const floorBefore = await floor()
    const figuresBefore = await figures(JULY, AUG)
    const out = await retireMonth(t.db, JULY, { deadline: budget(), readers: [...PROVIDER_LANE_READERS, flakyReader()] })
    expect(out.retired).toBe(false)
    expect(!out.retired && out.reason).toMatch(/a reader that changes.*2025-07-10.*\$1\.25/)
    expect(await laneRows(JULY, AUG)).toBe(rows)
    expect(await floor()).toBe(floorBefore)
    expect(await figures(JULY, AUG)).toEqual(figuresBefore)
    const [rec] = await t.client<{ ready: boolean; reader: string | null; day: string | null }[]>`
      SELECT ready, reader, day::text AS day FROM provider_lane_month_check WHERE month = ${JULY}::date`
    expect(rec).toMatchObject({ ready: false, reader: 'mutant', day: '2025-07-10' })
    const [ev] = await t.client<{ n: number }[]>`SELECT count(*)::int AS n FROM provider_usage_retired_month WHERE month = ${JULY}::date`
    expect(ev!.n).toBe(0)
  }, TEST_TIMEOUT_MS)
  it('money moved between two people of one Business Unit refuses the month, naming the person, the day and the amount, and deletes nothing', async () => {
    // why(invariant): the test makes its own pair: one Unit A rollup row is copied to a second Unit A person on the same day and grain, so moving $1 between them keeps every unit, region, tool and day total equal and only the person-day comparison can see it.
    const [src] = await t.client<{ id: string; teammate_id: string; day: string }[]>`
      SELECT id::text AS id, teammate_id::text AS teammate_id, day::text AS day FROM usage_rollup_daily
       WHERE cost_owning_unit_id = ${UNIT_A}::uuid AND day >= ${JULY}::date AND day < ${AUG}::date AND cost_usd >= 1
       ORDER BY day, id LIMIT 1`
    expect(src, 'a July Unit A rollup row of at least $1').toBeDefined()
    await t.client`
      INSERT INTO teammate (id, entra_oid, email, display_name, region_id, org_unit_id, role, signed_in_at, joined_at)
      VALUES (${MOVER}::uuid, 'oid-ar-m', 'm@ar.test', 'Max', ${REGION}::uuid, ${UNIT_A}::uuid, 'developer', now(), '2025-01-01')`
    const [copy] = await t.client<{ id: string }[]>`
      INSERT INTO usage_rollup_daily
      SELECT (jsonb_populate_record(NULL::usage_rollup_daily,
                to_jsonb(r) || jsonb_build_object('id', gen_random_uuid(), 'teammate_id', ${MOVER}::uuid, 'cost_usd', 0))).*
        FROM usage_rollup_daily r WHERE r.id = ${src!.id}::uuid
      RETURNING id::text AS id`
    const from = { id: src!.id, day: src!.day }
    const to = { id: copy!.id, day: src!.day }
    const unitBefore = await t.client<{ usd: string }[]>`
      SELECT COALESCE(sum(cost_usd), 0)::text AS usd FROM usage_rollup_daily WHERE cost_owning_unit_id = ${UNIT_A}::uuid`
    const rows = await laneRows(JULY, AUG)
    const floorBefore = await floor()
    try {
      await t.client`UPDATE usage_rollup_daily SET cost_usd = cost_usd - 1 WHERE id = ${from.id}::uuid`
      await t.client`UPDATE usage_rollup_daily SET cost_usd = cost_usd + 1 WHERE id = ${to.id}::uuid`
      const unitMoved = await t.client<{ usd: string }[]>`
        SELECT COALESCE(sum(cost_usd), 0)::text AS usd FROM usage_rollup_daily WHERE cost_owning_unit_id = ${UNIT_A}::uuid`
      expect(Number(unitMoved[0]!.usd)).toBeCloseTo(Number(unitBefore[0]!.usd), 6)
      const out = await retireMonth(t.db, JULY, { deadline: budget() })
      expect(out.retired).toBe(false)
      const reason = out.retired ? '' : out.reason
      expect(reason).toMatch(new RegExp(`(${src!.teammate_id}|${MOVER}), ${from.day}, by \\$1`))
      const [rec] = await t.client<{ ready: boolean; reader: string | null; unit: string | null; amount: string | null }[]>`
        SELECT ready, reader, unit, amount::text AS amount FROM provider_lane_month_check WHERE month = ${JULY}::date`
      expect(rec).toMatchObject({ ready: false, reader: 'person-day-data' })
      expect([src!.teammate_id, MOVER]).toContain(rec!.unit)
      expect(Number(rec!.amount)).toBeCloseTo(1, 6)
      expect(await laneRows(JULY, AUG)).toBe(rows)
      expect(await floor()).toBe(floorBefore)
    } finally {
      await t.client`UPDATE usage_rollup_daily SET cost_usd = cost_usd + 1 WHERE id = ${from.id}::uuid`
      await t.client`DELETE FROM usage_rollup_daily WHERE id = ${to.id}::uuid`
      await t.client`DELETE FROM teammate WHERE id = ${MOVER}::uuid`
    }
  }, TEST_TIMEOUT_MS)
})

describe('retiring a month', () => {
  it('is off by default: it records readiness and removes nothing', async () => {
    const before = await laneRows(JUNE, SEP)
    const r = await runArchiveProviderLane(t.db, { deadline: budget() })
    expect(r.enabled).toBe(false)
    expect(r.archived).toEqual([])
    expect(await laneRows(JUNE, SEP)).toBe(before)
    const [rec] = await t.client<{ ready: boolean; reason: string | null }[]>`
      SELECT ready, reason FROM provider_lane_month_check WHERE month = ${JUNE}::date`
    expect(rec!.ready, `June refused: ${rec!.reason}`).toBe(true)
  }, TEST_TIMEOUT_MS)

  it('before and after the retirement every reader returns the same figures, and the lane rows are gone', async () => {
    const before = await figures(JUNE, JULY)
    expect(before.rollup).not.toBe(0)
    const win = { startIso: `${JUNE}T00:00:00.000Z`, endIso: `${JULY}T00:00:00.000Z` }
    const mixBefore = await completeTeammateModelMix(t.db, PERSON, win)
    const buModels = () =>
      t.db.transaction((tx) => fetchCostCentreBurnDrivers(tx as never, UNIT_A, win, 'model', 100))
    const buBefore = await buModels()
    const viewsBefore = await viewTotals(JUNE, JULY)
    const edgeBefore = await edgeReaders()
    expect(edgeBefore).toMatchObject({
      whole: {
        days: [['2025-06-30', 1.25], ['2025-07-01', 2.75]],
        projects: [['AR-P', 4]],
        forProjects: [['2025-06-30', 1.25], ['2025-07-01', 2.75]],
        claude: { activeDays: 2 },
      },
      // why(invariant): while the lane is whole the live view cuts at the instant, so the half day counts.
      midday: { days: [['2025-06-30', 1.25], ['2025-07-01', 2.75]], projects: [['AR-P', 4]], forProjects: [['2025-06-30', 1.25], ['2025-07-01', 2.75]] },
    })
    expect(buBefore.rows.length, `Business Unit model drivers before retirement: ${JSON.stringify(buBefore)}`).toBeGreaterThan(0)
    const projBefore = await completeProjectModelMix(t.db, PROJECT, win)
    const projPageBefore = await completeProjectModelMix(t.db, PROJECT, win, ONE_PROJECT_PAGE)
    expect(projBefore.length).toBeGreaterThan(0)
    const resBefore = await contextWindowResidency(t.db, PERSON, { from: JUNE, to: '2025-06-30' })
    const [rec] = await t.client<{ id: string }[]>`
      SELECT id::text AS id FROM unaccounted_usage WHERE teammate_id = ${PERSON}::uuid AND day = '2025-06-10'::date LIMIT 1`
    expect(rec, 'the fixture must leave an unaccounted record to read the provider detail of').toBeDefined()
    expect(mixBefore.totalUsd).toBeGreaterThan(0)
    expect(resBefore.totalUsd).toBeGreaterThan(0)
    const out = await retireMonth(t.db, JUNE, { deadline: budget() })
    expect(out.retired).toBe(true)
    expect(await laneRows(JUNE, JULY)).toBe(0)
    expect(await floor()).toBe(JULY)
    expect(await figures(JUNE, JULY)).toEqual(before)
    const mixAfter = await completeTeammateModelMix(t.db, PERSON, win)
    expect(rounded(mixAfter)).toEqual(rounded(mixBefore))
    expect(rounded(await buModels())).toEqual(rounded(buBefore))
    expect(await viewTotals(JUNE, JULY)).toEqual(viewsBefore)
    const edgeAfter = await edgeReaders()
    expect(edgeAfter.whole).toEqual(edgeBefore.whole)
    // why(invariant): below the floor only whole days exist, so a window starting mid-day gets no figure for the partial day there, only the day at the floor.
    expect(edgeAfter.midday).toMatchObject({ days: [['2025-07-01', 2.75]], projects: [['AR-P', 2.75]], forProjects: [['2025-07-01', 2.75]] })
    // why(invariant): the Claude window reads the same two arms (the live view from the floor, the rollup by whole days below it), so a mid-day start leaves one active day: the day at the floor.
    expect(edgeAfter.midday).toMatchObject({ claude: { activeDays: 1 } })
    const surfacesAfter = (edgeAfter.midday.claude as { surfaces: Array<{ usd: number }> }).surfaces
    expect(surfacesAfter.reduce((n, x) => n + x.usd, 0)).toBeCloseTo(2.75, 6)
    expect(await completeProjectModelMix(t.db, PROJECT, win)).toEqual(projBefore)
    expect(await completeProjectModelMix(t.db, PROJECT, win, ONE_PROJECT_PAGE)).toEqual(projPageBefore)
    const resAfter = await contextWindowResidency(t.db, PERSON, { from: JUNE, to: '2025-06-30' })
    expect(resAfter.totalUsd).toBeNull()
    expect(resAfter.segments).toEqual([])
    expect(resAfter.remainder).toBeNull()
    expect(resAfter.detailNote).toBe('Model and person detail is kept for 13 months. Totals by Business Unit go further back.')
    const detail = await fetchProviderDayDetail(t.db, PERSON, rec!.id)
    expect(detail?.detail_state).toBe('retired')
    expect(detail?.detail_note).toContain('kept for 13 months')
    expect(detail?.by_token_type).toEqual([])
    expect(detail?.by_model[0]?.cost_usd).toBe(detail?.unallocated_cost_usd)
    // why(invariant): the retained July part must be nonzero, or a reader that returns only the kept part would pass the crossing check.
    const retained = await contextWindowResidency(t.db, PERSON, { from: JULY, to: '2025-07-31' })
    expect(retained.totalUsd).toBeGreaterThan(0)
    const crossing = await contextWindowResidency(t.db, PERSON, { from: '2025-06-20', to: '2025-07-31' })
    expect(crossing.totalUsd).toBeNull()
    expect(crossing.segments).toEqual([])
    expect(crossing.detailNote).toContain('kept for 13 months')
    const [evidence] = await t.client<{ lane_rows: string; readers_checked: string[] }[]>`
      SELECT lane_rows::text, readers_checked FROM provider_usage_retired_month WHERE month = ${JUNE}::date`
    expect(Number(evidence!.lane_rows)).toBeGreaterThan(0)
    expect(evidence!.readers_checked).toContain('usage-rollup')
  }, TEST_TIMEOUT_MS)

  it('records the named sample with the retirement: ids, counts and the offset, the same twice for the same month', async () => {
    const [rec] = await t.client<{ sample: { kind: string; month: string; of: number; head: number; offset: number; ids: string[] }[] }[]>`
      SELECT sample FROM provider_usage_retired_month WHERE month = ${JUNE}::date`
    const people = rec!.sample.find((n) => n.kind === 'teammates' && n.month === JUNE)!
    expect(people.of).toBeGreaterThanOrEqual(2)
    expect(people.ids.length).toBeLessThanOrEqual(people.of)
    expect(people.head).toBeLessThanOrEqual(people.ids.length)
    expect(people.offset).toBe(0)
    expect(new Set(people.ids).size).toBe(people.ids.length)
    const spend = await t.client<{ id: string; usd: string }[]>`
      SELECT teammate_id::text AS id, sum(cost_usd)::text AS usd FROM usage_rollup_daily
       WHERE day >= ${JUNE}::date AND day < ${JULY}::date GROUP BY 1 ORDER BY sum(cost_usd) DESC, 1`
    const ranked = spend.map((r) => r.id)
    const first = pickSample(ranked, 100, JUNE)
    expect(pickSample(ranked, 100, JUNE)).toEqual(first)
    expect(people.ids.slice(0, first.head).every((id) => ranked.includes(id))).toBe(true)
  })

  // why(invariant): this run retires several months in one go, so it gets the production run budget (150 s) and a test timeout above it.
  it('the next month retires through a run that is switched on, in order', async () => {
    const r = await runArchiveProviderLane(t.db, { enabled: true, maxMonths: 5, deadline: Date.now() + 150_000 })
    expect(r.archived.slice(0, 2)).toEqual([JULY, AUG])
    expect(r.skipped).toEqual([])
  }, 180_000)

  it('a person who never signed in keeps the same total in a total-only reader once their months are retired', async () => {
    expect(laneTotalBefore).toBeGreaterThan(0)
    expect(await laneRows(JUNE, SEP)).toBe(0)
    expect(await laneTotal()).toBeCloseTo(laneTotalBefore, 2)
  })

  it('refuses a retention under a year', async () => {
    const short = await runArchiveProviderLane(t.db, { enabled: true, retentionMonths: 6, deadline: budget() })
    expect(short.refused).toBe('retention-too-short')
  }, TEST_TIMEOUT_MS)
})

describe('nothing writes below the floor', () => {
  it('a re-transform of an old payload writes nothing below the floor and logs it as arrived after archive', async () => {
    await upsertProviderUsageFact(t.db, fact('2025-06-20', { costUsd: 9 }))
    expect(await laneRows('2025-06-20', '2025-06-21')).toBe(0)
    const [late] = await t.client<{ passes: number }[]>`
      SELECT passes FROM provider_usage_late_arrival WHERE source = ${ANTHROPIC} AND date = '2025-06-20'::date`
    expect(late!.passes).toBe(1)
    await upsertProviderUsageFact(t.db, fact('2026-11-20', { costUsd: 9 }))
    expect(await laneRows('2026-11-20', '2026-11-21')).toBe(1)
  })

  it('a provider correction to a retired day is logged as arrived after archive and not applied', async () => {
    const spend = async () =>
      (await t.client<{ c: string }[]>`
        SELECT sum(cost_usd)::text AS c FROM actual_spend WHERE date = '2025-06-10'::date AND teammate_id = ${PERSON}::uuid`)[0]!.c
    const before = await spend()
    expect(await pull(PERSON, '2025-06-10', 99)).toBe(false)
    expect(await spend()).toBe(before)
    const [late] = await t.client<{ passes: number }[]>`
      SELECT passes FROM provider_usage_late_arrival WHERE source = 'anthropic-analytics-api' AND date = '2025-06-10'::date`
    expect(late!.passes).toBe(1)
    expect(await pull(PERSON, '2026-11-20', 4)).toBe(true)
  })

  it('the rollup and unaccounted reconciliation never rebuild, empty or re-split a retired day', async () => {
    const before = await figures(JUNE, SEP)
    await t.client`INSERT INTO usage_rollup_refresh (teammate_id) VALUES (${PERSON}::uuid)
      ON CONFLICT (teammate_id) DO UPDATE SET requested_at = now()`
    await buildUsageRollup(t.db)
    await reconcileUnaccountedUsage(t.db, { startDate: JUNE, endDate: '2025-09-30' })
    await buildUsageRollup(t.db)
    expect(await figures(JUNE, SEP)).toEqual(before)
    expect(await laneRows(JUNE, SEP)).toBe(0)
  })
})

describe('a project choice below the floor', () => {
  it('is refused for a day below the floor, whether it sets a project or clears it, and changes nothing', async () => {
    const [rec] = await t.client<{ id: string; project_id: string | null }[]>`
      SELECT id::text AS id, project_id::text AS project_id FROM unaccounted_usage
       WHERE teammate_id = ${PERSON}::uuid AND day = '2025-06-10'::date LIMIT 1`
    for (const projectVal of [PROJECT, null]) {
      await expect(
        t.db.transaction((tx) =>
          tagUnaccountedTx(tx as never, PERSON, rec!.id, { setProject: true, projectVal, setActivity: false, activityVal: null }),
        ),
      ).rejects.toMatchObject({ statusCode: 409, statusMessage: 'This day is archived' })
    }
    const [after] = await t.client<{ project_id: string | null }[]>`
      SELECT project_id::text AS project_id FROM unaccounted_usage WHERE id = ${rec!.id}::uuid`
    expect(after!.project_id).toBe(rec!.project_id)
  })
})

describe('archived months follow the person (ruling on issue 699, question 1)', () => {
  it('after a re-home the archived months show under the new Business Unit; company, bill and provider totals below the floor do not move', async () => {
    const window = { from: JUNE, to: SEP }
    const units = sql`ARRAY[${UNIT_A}::uuid, ${UNIT_B}::uuid]`
    const byUnit = async () => {
      const rows = await t.db.execute<{ unit_id: string; usd: string }>(unitUsageByUnit(units, window))
      return new Map([...rows].map((r) => [r.unit_id, Number(r.usd)]))
    }
    const company = async () => {
      const [row] = [...(await t.db.execute<{ usd: string }>(unitUsageTotal(null, window)))]
      return Number(row!.usd)
    }
    const a0 = (await byUnit()).get(UNIT_A) ?? 0
    expect(a0).toBeGreaterThan(0)
    const companyBefore = await company()
    const totals = await figures(JUNE, SEP)

    await t.client`UPDATE teammate SET org_unit_id = ${UNIT_B}::uuid WHERE id = ${LANE_PERSON}::uuid`
    await t.client`INSERT INTO usage_rollup_refresh (teammate_id) VALUES (${LANE_PERSON}::uuid)
      ON CONFLICT (teammate_id) DO UPDATE SET requested_at = now()`
    await buildUsageRollup(t.db)
    await markPlacementMoves(t.db)
    for (let i = 0; i < 20; i++) if (!(await drainUnitDirty(t.db)).remaining) break
    for (let i = 0; i < 20; i++) if (!(await runBilledUnitRollup(t.db, { now: NOW })).remaining) break

    const after = await byUnit()
    expect(after.get(UNIT_B) ?? 0).toBeGreaterThan(0)
    expect(after.get(UNIT_A) ?? 0).toBeLessThan(a0)
    expect(await company()).toBe(companyBefore)
    await t.client`UPDATE teammate SET org_unit_id = ${UNIT_B}::uuid WHERE id = ${OTEL_PERSON}::uuid`
    await t.client`INSERT INTO usage_rollup_refresh (teammate_id) VALUES (${OTEL_PERSON}::uuid)
      ON CONFLICT (teammate_id) DO UPDATE SET requested_at = now()`
    await buildUsageRollup(t.db)
    await markPlacementMoves(t.db)
    for (let i = 0; i < 20; i++) if (!(await drainUnitDirty(t.db)).remaining) break
    const movedAll = await byUnit()
    // why(invariant): provider rows follow the person at every age and OTel rows keep their stamped unit, so the second move can only take what is left of the first.
    expect(movedAll.get(UNIT_A) ?? 0).toBeLessThanOrEqual(after.get(UNIT_A) ?? 0)
    expect(await company()).toBe(companyBefore)
    expect(await figures(JUNE, SEP)).toMatchObject({
      rollup: totals.rollup,
      unitUsage: totals.unitUsage,
      billed: totals.billed,
    })
  })
})

describe('the worker does not touch any person', () => {
  it('name and email are as they were', async () => {
    const [p] = await t.client<{ email: string; display_name: string }[]>`
      SELECT email, display_name FROM teammate WHERE id = ${PERSON}::uuid`
    expect(p).toEqual({ email: 'p@ar.test', display_name: 'Pat' })
  })
})
