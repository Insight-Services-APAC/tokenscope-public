import { sql, type SQL } from 'drizzle-orm'
import type { PostgresJsDatabase } from 'drizzle-orm/postgres-js'
import type * as schema from '../../drizzle/schema'
import { resolveServerClock, shiftUtcDay } from '../../shared/reports/clock'
import {
  DOLLAR_LEVERS,
  FINDING_DOLLAR_LEVER,
  FINOPS_WINDOW_DAYS,
  rangeFromHigh,
  type DollarLever,
} from '../../shared/finops/levers'
import type { PersonFinding } from '../../shared/finops/opportunities'
import { fetchInsightCellsFromWindow } from '../usage/consumption'
import {
  THRESHOLDS,
  arithmeticSavings,
  detectFindings,
  fetchCatalog,
  fetchRateLines,
  fetchSignalCells,
  frontierPricingOf,
  outputCohortFor,
  type CatalogEntry,
  type Finding,
} from '../usage/insights'
import { CONFIRMED_ONLY } from '../reporting/teammate'
import { personLevers, projectLevers, toolModelKey, type LeverDollars } from './person-levers'
import { refreshCampaignResults } from './campaign-result'

type Db = PostgresJsDatabase<typeof schema>

export interface FinopsLeversResult {
  leverDay: string
  people: number
  projectRows: number
  peopleFailed: number
  remaining: number
  campaignsRefreshed: number
  campaignPeopleSnapshotted: number
  partsFailed: number
  firstPartFailure?: string
}

export const FINOPS_RUN_BUDGET_MS = 150_000

function failedParts(people: number, campaigns: { campaignsFailed: number; firstFailure?: string } = { campaignsFailed: 0 }) {
  return {
    partsFailed: (people > 0 ? 1 : 0) + campaigns.campaignsFailed,
    firstPartFailure: people > 0 ? `People whose savings failed: ${people}` : campaigns.firstFailure,
  }
}
const BATCH = 200

export function leverWindow(day: string): { startIso: string; endIso: string; firstDay: string } {
  const firstDay = shiftUtcDay(day, -(FINOPS_WINDOW_DAYS - 1))
  return {
    firstDay,
    startIso: `${firstDay}T00:00:00.000Z`,
    endIso: `${shiftUtcDay(day, 1)}T00:00:00.000Z`,
  }
}

// why(invariant): one pending set serves the worker's queue and every reader's "not worked out yet" count: people with usage in the day's window and no person row that day. It starts from teammate, so an aggregate row that outlived its teammate is never queued.
// why(perf): each person is one probe of the aggregate index (scope_type, scope_id, period_start), so the screens can read it on every load.
// why(security): a provisional enrolment stand-in carries an unverified claimed email, so it never enters FinOps totals or the named list, as manager-facing figures drop provisional identities.
export function pendingPersonIds(day: SQL): SQL {
  return sql`
    SELECT t.id
      FROM teammate t
     WHERE NOT t.provisional
       AND EXISTS (SELECT 1 FROM attribution_aggregate a
                    WHERE a.scope_type = 'teammate' AND a.scope_id = t.id AND a.period_kind = 'day'
                      AND a.period_start >= (((${day}) - ${FINOPS_WINDOW_DAYS - 1}::int)::timestamp AT TIME ZONE 'UTC')
                      AND a.period_start <  (((${day}) + 1)::timestamp AT TIME ZONE 'UTC'))
       AND NOT EXISTS (SELECT 1 FROM finops_lever_day f
                        WHERE f.day = (${day}) AND f.teammate_id = t.id AND f.project_id IS NULL)`
}

export const PROJECT_SPEND_ROW = sql`u.model IS NOT NULL AND ${CONFIRMED_ONLY}`

async function pendingPeople(db: Db, day: string, limit: number, skip: ReadonlySet<string>): Promise<string[]> {
  const rows = await db.execute<{ teammate_id: string }>(sql`
    SELECT p.id::text AS teammate_id FROM (${pendingPersonIds(sql`${day}::date`)}) p
     ORDER BY 1
     LIMIT ${limit + skip.size}
  `)
  return [...rows].map((r) => r.teammate_id).filter((id) => !skip.has(id)).slice(0, limit)
}

export async function countPending(db: Db, day: string): Promise<number> {
  const [row] = [
    ...(await db.execute<{ n: string }>(sql`
      SELECT count(*)::text AS n FROM (${pendingPersonIds(sql`${day}::date`)}) p
    `)),
  ]
  return Number(row?.n ?? 0)
}

interface ProjectSpendRow extends Record<string, unknown> {
  project_id: string | null
  tool: string
  model: string
  cost_usd: string
}

// why(invariant): projects take their spend from usage_rollup_daily, the resolved lane the project pages read, so an assigned or defaulted session counts where the project sees it; the person's levers are priced per tool and model and shared out by that spend.
async function projectSpend(db: Db, teammateId: string, firstDay: string, day: string) {
  const rows = await db.execute<ProjectSpendRow>(sql`
    SELECT u.project_id::text AS project_id, u.tool, u.model, sum(u.cost_usd)::text AS cost_usd
      FROM usage_rollup_daily u
     WHERE u.teammate_id = ${teammateId}::uuid
       AND u.day BETWEEN ${firstDay}::date AND ${day}::date
       AND ${PROJECT_SPEND_ROW}
     GROUP BY u.project_id, u.tool, u.model
  `)
  const total = new Map<string, number>()
  const byProject = new Map<string, Map<string, number>>()
  for (const r of rows) {
    const key = toolModelKey(r.tool, r.model)
    const usd = Number(r.cost_usd)
    total.set(key, (total.get(key) ?? 0) + usd)
    if (!r.project_id || usd <= 0) continue
    const m = byProject.get(r.project_id) ?? new Map<string, number>()
    m.set(key, (m.get(key) ?? 0) + usd)
    byProject.set(r.project_id, m)
  }
  return { total, byProject }
}

function leverColumns(levers: LeverDollars, combined: number) {
  const out: Record<string, number> = {}
  for (const lever of DOLLAR_LEVERS) {
    const r = rangeFromHigh(levers[lever])
    out[`${lever.toLowerCase()}_low`] = r.low
    out[`${lever.toLowerCase()}_high`] = r.high
  }
  const c = rangeFromHigh(combined)
  out.combined_low = c.low
  out.combined_high = c.high
  return out
}

const col = (c: Record<string, number>, lever: DollarLever, end: 'low' | 'high') =>
  c[`${lever.toLowerCase()}_${end}`] ?? 0

// why(invariant): a person's findings are stored with the figures they explain, so the person page never pairs a snapshot's savings with findings worked out later from other data.
export function personFindings(findings: Finding[]): PersonFinding[] {
  return findings.map((f) => {
    const full = arithmeticSavings(f)
    const own = FINDING_DOLLAR_LEVER[f.id]
    const pricing = frontierPricingOf(f)
    return {
      id: f.id,
      headline: f.headline,
      levers: [...new Set([...(own ? [own] : []), ...f.related_levers])],
      range: full === null ? null : rangeFromHigh(full),
      ...(pricing ? { pricing } : {}),
    }
  })
}

export async function snapshotPerson(
  db: Db,
  teammateId: string,
  day: string,
  catalog: CatalogEntry[],
): Promise<number> {
  const window = leverWindow(day)
  const [cells, signals, lines, spend] = await Promise.all([
    fetchInsightCellsFromWindow(db, teammateId, window),
    fetchSignalCells(db, teammateId, window),
    fetchRateLines(db, { teammateId }),
    projectSpend(db, teammateId, window.firstDay, day),
  ])
  const cohort = await outputCohortFor(db, cells, catalog, window)
  const findings = detectFindings(cells, catalog, lines, signals, THRESHOLDS.MONTHLY_SCALE, cohort)
  const person = personLevers(cells, catalog, findings, THRESHOLDS.MONTHLY_SCALE)
  const p = leverColumns(person.levers, person.combined)
  const projects = [...spend.byProject].map(([projectId, bySpend]) => ({
    projectId,
    ...projectLevers(person, spend.total, bySpend),
  }))

  await db.transaction(async (tx) => {
    await tx.execute(
      sql`DELETE FROM finops_lever_day WHERE day = ${day}::date AND teammate_id = ${teammateId}::uuid`,
    )
    await tx.execute(sql`
      INSERT INTO finops_lever_day
        (day, teammate_id, project_id, spend_usd,
         r1_low_usd, r1_high_usd, r2_low_usd, r2_high_usd, r3_low_usd, r3_high_usd,
         r4_low_usd, r4_high_usd, r5_low_usd, r5_high_usd, r9_low_usd, r9_high_usd,
         combined_low_usd, combined_high_usd, practice_levers, findings,
         prompt_tokens, cache_read_tokens, classified_usd, frontier_usd, active_days, day_spends_usd, anomaly_usd)
      VALUES
        (${day}::date, ${teammateId}::uuid, NULL, ${person.spendUsd},
         ${col(p, 'R1', 'low')}, ${col(p, 'R1', 'high')}, ${col(p, 'R2', 'low')}, ${col(p, 'R2', 'high')},
         ${col(p, 'R3', 'low')}, ${col(p, 'R3', 'high')}, ${col(p, 'R4', 'low')}, ${col(p, 'R4', 'high')},
         ${col(p, 'R5', 'low')}, ${col(p, 'R5', 'high')}, ${col(p, 'R9', 'low')}, ${col(p, 'R9', 'high')},
         ${p.combined_low}, ${p.combined_high}, ${sql.param(person.practiceLevers)}::text[],
         ${JSON.stringify(personFindings(findings))}::jsonb,
         ${person.kpi.promptTokens}, ${person.kpi.cacheReadTokens}, ${person.kpi.classifiedUsd}, ${person.kpi.frontierUsd},
         ${person.kpi.activeDays}, ${sql.param(person.kpi.daySpends.map(String))}::text[]::numeric[], ${person.kpi.anomalyUsd})
    `)
    for (const proj of projects) {
      const c = leverColumns(proj.levers, proj.combined)
      await tx.execute(sql`
        INSERT INTO finops_lever_day
          (day, teammate_id, project_id, spend_usd,
           r1_low_usd, r1_high_usd, r2_low_usd, r2_high_usd, r3_low_usd, r3_high_usd,
           r4_low_usd, r4_high_usd, r5_low_usd, r5_high_usd, r9_low_usd, r9_high_usd,
           combined_low_usd, combined_high_usd)
        VALUES
          (${day}::date, ${teammateId}::uuid, ${proj.projectId}::uuid, ${proj.spendUsd},
           ${col(c, 'R1', 'low')}, ${col(c, 'R1', 'high')}, ${col(c, 'R2', 'low')}, ${col(c, 'R2', 'high')},
           ${col(c, 'R3', 'low')}, ${col(c, 'R3', 'high')}, ${col(c, 'R4', 'low')}, ${col(c, 'R4', 'high')},
           ${col(c, 'R5', 'low')}, ${col(c, 'R5', 'high')}, ${col(c, 'R9', 'low')}, ${col(c, 'R9', 'high')},
           ${c.combined_low}, ${c.combined_high})
      `)
    }
  })
  return projects.length
}

// why(invariant): the day is marked whole only when every pending person was tried, and the mark carries the day's totals, so the screens and the history line never read a day still being written.
// why(invariant): people is the day's person rows, counted when the day completes, so a run that ran out of time is still counted.
async function completeDay(db: Db, day: string): Promise<void> {
  await db.execute(sql`
    WITH person AS (
      SELECT t.region_id::text AS region_id, f.combined_high_usd
        FROM finops_lever_day f JOIN teammate t ON t.id = f.teammate_id
       WHERE f.day = ${day}::date AND f.project_id IS NULL
    ), by_region AS (
      SELECT region_id, sum(combined_high_usd) AS high FROM person WHERE region_id IS NOT NULL GROUP BY region_id
    )
    INSERT INTO finops_lever_run (day, completed_at, people, history)
    VALUES (${day}::date, now(), (SELECT count(*)::int FROM person),
            jsonb_build_object(
              'total', (SELECT coalesce(sum(combined_high_usd), 0) FROM person),
              'regions', (SELECT coalesce(jsonb_object_agg(region_id, high), '{}'::jsonb) FROM by_region)))
    ON CONFLICT (day) DO UPDATE
      SET completed_at = now(),
          people = EXCLUDED.people,
          history = EXCLUDED.history
  `)
}

export async function runFinopsLevers(
  db: Db,
  opts?: { now?: Date; budgetMs?: number; snapshot?: typeof snapshotPerson; campaigns?: boolean },
): Promise<FinopsLeversResult> {
  const started = Date.now()
  const budget = opts?.budgetMs ?? FINOPS_RUN_BUDGET_MS
  const clock = resolveServerClock(opts?.now ?? new Date())
  const day = clock.settledThrough
  const catalog = await fetchCatalog(db)
  const snapshot = opts?.snapshot ?? snapshotPerson
  let people = 0
  let projectRows = 0
  // why(invariant): a person whose snapshot fails is logged and passed over for the rest of the run, so one bad row never holds back everyone after them in the queue.
  const failed = new Set<string>()
  for (;;) {
    const batch = await pendingPeople(db, day, BATCH, failed)
    if (!batch.length) break
    for (const teammateId of batch) {
      if (Date.now() - started > budget)
        return {
          leverDay: day,
          people,
          projectRows,
          peopleFailed: failed.size,
          remaining: await countPending(db, day),
          campaignsRefreshed: 0,
          campaignPeopleSnapshotted: 0,
          ...failedParts(failed.size),
        }
      try {
        projectRows += await snapshot(db, teammateId, day, catalog)
        people += 1
      } catch (err) {
        failed.add(teammateId)
        console.error('[finops-levers] snapshot failed', { teammateId, day, error: err instanceof Error ? err.message : String(err) })
      }
    }
  }
  await completeDay(db, day)
  // why(invariant): campaigns are refreshed only after the day is whole, in the time the run has left, so a campaign never reads a day F1 is still writing.
  const campaigns = opts?.campaigns === false ? { refreshed: 0, peopleSnapshotted: 0, campaignsFailed: 0 } : await refreshCampaignResults(db, clock, started + budget)
  return {
    leverDay: day,
    people,
    projectRows,
    peopleFailed: failed.size,
    remaining: 0,
    campaignsRefreshed: campaigns.refreshed,
    campaignPeopleSnapshotted: campaigns.peopleSnapshotted,
    ...failedParts(failed.size, campaigns),
  }
}
