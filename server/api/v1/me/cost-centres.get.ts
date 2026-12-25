import { defineEventHandler } from 'h3'
import { sql } from 'drizzle-orm'
import { z } from 'zod'
import { requireAuth } from '../../../auth/rbac'
import { withRequestRls } from '../../../db/request-rls'
import { activeProjectPredicate } from '../../../db/project-predicates'
import { exhaustionDate } from '../../../usage/projections'
import { getValidated } from '../../../utils/validated-body'
import {
  fetchProjectAllocations,
  fetchProjectVelocities,
  type VelocityState,
} from '../../../usage/consumption'
import {
  completeCostCentreProjectResiduals,
  completeProjectSpend,
  pageTotalsFreshness,
  projectTotalUsd,
  projectTotalsBasis,
  projectTotalsFreshness,
  zeroCostCentreResidual,
  type ProjectAssignedFreshness,
} from '../../../usage/complete-spend'
import { resolveReportRange, DATE_REGEX } from '../../../reporting/params'
import {
  calendarMonthWindow,
  monthToDateWindow,
  monthStartIso,
  monthKeyUtc,
  MONTH_REGEX,
  type IsoWindow,
} from '../../../utils/period'
import {
  GOV_VELOCITY_SPIKE_THRESHOLD,
  loadGovernanceSettingResolver,
} from '../../../utils/governance-settings'
import { requestClock } from '../../../utils/request-clock'
import { timePhase } from '../../../observability/request-timing'
import type { CostCentreCard, CostCentreProject } from '../../../../shared/schemas/cost-centres'
import { m365IncompleteNote } from '../../../../shared/usage/microsoft-surface'

const Query = z.object({
  count: z.enum(['1']).optional(),
  month: z.string().regex(MONTH_REGEX).optional(),
  from: z.string().regex(DATE_REGEX).optional(),
  to: z.string().regex(DATE_REGEX).optional(),
})

export interface OwnerWindow extends IsoWindow {
  runsToNow: boolean
  isMonthToDate: boolean
  month: string | null
}

function wholeCalendarMonth(win: IsoWindow): string | null {
  const start = new Date(win.startIso)
  if (Number.isNaN(start.getTime())) return null
  const cal = calendarMonthWindow(start)
  return cal.startIso === win.startIso && cal.endIso === win.endIso ? monthKeyUtc(start) : null
}

function ownerWindow(win: IsoWindow, now: Date): OwnerWindow {
  const nowIso = now.toISOString()
  return {
    ...win,
    runsToNow: win.endIso === nowIso,
    isMonthToDate: win.endIso === nowIso && win.startIso === monthStartIso(now),
    month: wholeCalendarMonth(win),
  }
}

export function resolveOwnerWindow(
  query: { month?: string; from?: string; to?: string },
  now: Date,
): OwnerWindow {
  const nowIso = now.toISOString()
  const range = resolveReportRange(query)
  if (range) {
    const endIso = range.endIso > nowIso ? nowIso : range.endIso
    return ownerWindow(
      {
        startIso: range.startIso,
        endIso: endIso < range.startIso ? range.startIso : endIso,
      },
      now,
    )
  }
  if (query.month && query.month !== monthKeyUtc(now)) {
    const monthStart = new Date(`${query.month}-01T00:00:00.000Z`)
    const win = calendarMonthWindow(monthStart)
    if (win.endIso > nowIso) {
      const endIso = win.startIso > nowIso ? win.startIso : nowIso
      return ownerWindow({ startIso: win.startIso, endIso }, now)
    }
    return ownerWindow(win, now)
  }
  return ownerWindow(monthToDateWindow(now), now)
}

export function ownerWindowDates(win: IsoWindow): { from: string; to: string } {
  const from = win.startIso.slice(0, 10)
  const lastInstant = Date.parse(win.endIso) - 1
  const to = new Date(Math.max(lastInstant, Date.parse(win.startIso))).toISOString().slice(0, 10)
  return { from, to: to < from ? from : to }
}

export const OWNER_PROJECT_ROW_CAP = 25

interface CouRow extends Record<string, unknown> {
  id: string
  code: string
  display_name: string
  region_code: string
  region_id: string
}

const ZERO_VELOCITY: VelocityState = {
  current_week_usd: '0.00',
  trailing_mean_usd: '0.00',
  delta_pct: null,
  is_flagged: false,
}

interface ProjectRow extends Record<string, unknown> {
  cou_id: string
  id: string
  code: string
  display_name: string
  type: string
  wbs_code: string | null
  end_date: string | null
  ended: boolean
}

interface ProjectCompositionRow extends Record<string, unknown> {
  id: string
  member_count: string
  cross_cou_member_count: string
  managers: string[] | null
}

export default defineEventHandler(async (event) => {
  const session = await requireAuth(event)
  const query = await getValidated(event, Query)
  const countOnly = query.count === '1'
  const clock = requestClock(event)
  const now = new Date(clock.now)
  const monthWindow = resolveOwnerWindow(query, now)
  const windowDates = ownerWindowDates(monthWindow)
  const effectiveWindow = {
    from: windowDates.from,
    to: windowDates.to,
    month: monthWindow.month,
    runs_to_now: monthWindow.runsToNow,
  }

  return await withRequestRls(event, async (tx) => {
    if (countOnly) {
      const rows = await timePhase('cc-count', () => tx.execute<{ n: string }>(sql`
        SELECT COUNT(*)::text AS n
        FROM cou_owner co
        JOIN org_unit ou ON ou.id = co.org_unit_id
        WHERE co.teammate_id = ${session.teammateId}::uuid
          AND co.revoked_at IS NULL
          AND ou.retired_at IS NULL AND ou.is_cost_owning_unit
      `))
      return { cost_centres: [], total: Number([...rows][0]?.n ?? 0), window: effectiveWindow }
    }

    const cous = await timePhase('cc-units', () => tx.execute<CouRow>(sql`
      SELECT ou.id::text AS id, ou.code, ou.display_name, r.code AS region_code,
             ou.region_id::text AS region_id
      FROM cou_owner co
      JOIN org_unit ou ON ou.id = co.org_unit_id
      JOIN region r ON r.id = ou.region_id
      WHERE co.teammate_id = ${session.teammateId}::uuid
        AND co.revoked_at IS NULL
        AND ou.retired_at IS NULL AND ou.is_cost_owning_unit
      ORDER BY ou.display_name
    `))
    if ([...cous].length === 0) {
      return { cost_centres: [], total: 0, window: effectiveWindow }
    }

    const thresholdFor = await timePhase('cc-gov', () => loadGovernanceSettingResolver(tx, GOV_VELOCITY_SPIKE_THRESHOLD))

    const couList = [...cous]
    const couIds = couList.map((c) => c.id)

    const projRows = await timePhase('cc-projects', () => tx.execute<ProjectRow>(sql`
      SELECT
        p.cost_owning_unit_id::text AS cou_id,
        p.id::text AS id, p.code, p.display_name, p.type, p.wbs_code,
        p.end_date::text AS end_date,
        (NOT ${activeProjectPredicate('p')}) AS ended
      FROM project p
      WHERE p.cost_owning_unit_id = ANY(ARRAY[${sql.join(
        couIds.map((id) => sql`${id}::uuid`),
        sql`, `,
      )}])
      ORDER BY p.code
    `))
    const allProjects = [...projRows]
    const projectIds = allProjects.map((p) => p.id)
    const couById = new Map(couList.map((c) => [c.id, c]))
    const projectCouId = new Map(allProjects.map((p) => [p.id, p.cou_id]))

    // why(perf): these windows can span a year; settled days come from the daily rollup and today live, past the refresh horizon too (pastHorizon, as the report beside the cards reads the rollup), instead of every owned unit's raw rows.
    const rollup = await timePhase('cc-basis', () =>
      projectTotalsBasis(tx, now.toISOString(), monthWindow, { pastHorizon: true }),
    )
    const [spendByProject, residualByCou, allocByProject, totalsFresh] = await Promise.all([
      timePhase('cc-spend', () => completeProjectSpend(tx, monthWindow, { projectIds, rollup })),
      timePhase('cc-residuals', () => completeCostCentreProjectResiduals(tx, couIds, monthWindow, rollup)),
      timePhase('cc-alloc', () => fetchProjectAllocations(tx, projectIds, monthWindow)),
      rollup
        ? timePhase('cc-fresh', () => projectTotalsFreshness(tx, projectIds, monthWindow, couIds))
        : Promise.resolve(new Map<string, ProjectAssignedFreshness>()),
    ])
    const pageFresh = pageTotalsFreshness(totalsFresh.values())

    const burnOf = (p: ProjectRow) => spendByProject.get(p.id)?.costUsd ?? 0
    const dormant = (p: ProjectRow) => p.ended && burnOf(p) === 0
    const visibleByCou = new Map<string, ProjectRow[]>()
    const omittedByCou = new Map<string, { count: number; costUsd: number; dormant: number }>()
    for (const cou of couList) {
      const mine = allProjects.filter((p) => p.cou_id === cou.id)
      const dormantRows = mine.filter(dormant)
      const live = mine
        .filter((p) => !dormant(p))
        .sort((a, b) => burnOf(b) - burnOf(a) || a.code.localeCompare(b.code))
      const shown = live.slice(0, OWNER_PROJECT_ROW_CAP)
      const tail = live.slice(OWNER_PROJECT_ROW_CAP)
      visibleByCou.set(cou.id, shown)
      omittedByCou.set(cou.id, {
        count: dormantRows.length + tail.length,
        costUsd: tail.reduce((s, p) => s + burnOf(p), 0),
        dormant: dormantRows.length,
      })
    }
    const visibleIds = [...visibleByCou.values()].flat().map((p) => p.id)

    const compositionById = new Map<string, ProjectCompositionRow>()
    if (visibleIds.length > 0) {
      const compRows = await timePhase('cc-composition', () => tx.execute<ProjectCompositionRow>(sql`
        SELECT
          p.id::text AS id,
          (SELECT COUNT(DISTINCT pa.teammate_id) FROM project_assignment pa
            WHERE pa.project_id = p.id AND pa.effective @> now())::text AS member_count,
          (SELECT COUNT(DISTINCT pa.teammate_id)
            FROM project_assignment pa
            JOIN teammate t ON t.id = pa.teammate_id
            JOIN org_unit tou ON tou.id = t.org_unit_id
            LEFT JOIN LATERAL (
              SELECT cou2.id FROM org_unit cou2
              WHERE cou2.path @> tou.path AND cou2.is_cost_owning_unit
                AND cou2.region_id = tou.region_id
              ORDER BY nlevel(cou2.path) DESC LIMIT 1
            ) home ON TRUE
            WHERE pa.project_id = p.id AND pa.effective @> now()
              AND home.id IS NOT NULL
              AND home.id IS DISTINCT FROM p.cost_owning_unit_id)::text AS cross_cou_member_count,
          (SELECT array_agg(COALESCE(t.display_name, t.email) ORDER BY t.display_name)
            FROM project_assignment pa
            JOIN teammate t ON t.id = pa.teammate_id
            WHERE pa.project_id = p.id AND pa.role = 'manager'
              AND pa.effective @> now()) AS managers
        FROM project p
        WHERE p.id = ANY(ARRAY[${sql.join(
          visibleIds.map((id) => sql`${id}::uuid`),
          sql`, `,
        )}])
      `))
      for (const r of compRows) compositionById.set(r.id, r)
    }

    const velocityByProject = monthWindow.runsToNow
      ? await timePhase('cc-velocity', () =>
          fetchProjectVelocities(tx, visibleIds, (id) => {
            const cou = couById.get(projectCouId.get(id) ?? '')
            return thresholdFor(cou?.region_id ?? couList[0]!.region_id)
          }, clock.settledThrough),
        )
      : new Map<string, VelocityState>()

    const memberTotals = await timePhase('cc-members', () => tx.execute<{ cou_id: string; members: string; cross: string }>(sql`
      SELECT
        p.cost_owning_unit_id::text AS cou_id,
        COUNT(DISTINCT pa.teammate_id)::text AS members,
        COUNT(DISTINCT pa.teammate_id) FILTER (
          WHERE home.id IS NOT NULL AND home.id IS DISTINCT FROM p.cost_owning_unit_id
        )::text AS cross
      FROM project_assignment pa
      JOIN project p ON p.id = pa.project_id
      JOIN teammate t ON t.id = pa.teammate_id
      JOIN org_unit tou ON tou.id = t.org_unit_id
      LEFT JOIN LATERAL (
        SELECT cou2.id FROM org_unit cou2
        WHERE cou2.path @> tou.path AND cou2.is_cost_owning_unit
          AND cou2.region_id = tou.region_id
        ORDER BY nlevel(cou2.path) DESC LIMIT 1
      ) home ON TRUE
      WHERE p.cost_owning_unit_id = ANY(ARRAY[${sql.join(
        couIds.map((id) => sql`${id}::uuid`),
        sql`, `,
      )}]) AND pa.effective @> now()
      GROUP BY p.cost_owning_unit_id
    `))
    const memberTotalsByCou = new Map([...memberTotals].map((r) => [r.cou_id, r]))

    const cards: CostCentreCard[] = couList.map((cou) => {
      const ccProjects = allProjects.filter((p) => p.cou_id === cou.id)
      const projects: CostCentreProject[] = (visibleByCou.get(cou.id) ?? []).map((m) => {
        const spend = spendByProject.get(m.id)
        const mtd = projectTotalUsd(spend)
        const lowerBound = spend?.unpricedLeftOut === true
        const incomplete = m365IncompleteNote(spend?.m365?.unpricedMonths)
        const allocation = allocByProject.get(m.id) ?? 0
        const comp = compositionById.get(m.id)
        return {
          id: m.id,
          code: m.code,
          display_name: m.display_name,
          type: m.type,
          wbs_code: m.wbs_code,
          end_date: m.end_date,
          ended: m.ended,
          member_count: Number(comp?.member_count ?? 0),
          cross_cou_member_count: Number(comp?.cross_cou_member_count ?? 0),
          managers: comp?.managers ?? [],
          mtd_cost_usd: mtd.toFixed(2),
          ...(incomplete ? { dollars_incomplete: incomplete } : {}),
          ...(lowerBound ? { lower_bound: true as const } : {}),
          assigned_usd: (spend?.assignedUsd ?? 0).toFixed(2),
          assigned_people: spend?.assignedPeople ?? 0,
          assigned_other_unit_people: spend?.assignedOtherUnitPeople ?? 0,
          allocation_usd: allocation.toFixed(2),
          utilisation: allocation > 0 && !incomplete ? Number((mtd / allocation).toFixed(4)) : null,
          projected_exhaustion_date: monthWindow.isMonthToDate && !incomplete && !lowerBound
            ? exhaustionDate(mtd, allocation, now)
            : null,
          velocity: monthWindow.runsToNow ? (velocityByProject.get(m.id) ?? ZERO_VELOCITY) : null,
        }
      })

      const omitted = omittedByCou.get(cou.id) ?? { count: 0, costUsd: 0, dormant: 0 }
      const centreLowerBound = ccProjects.some((p) => spendByProject.get(p.id)?.unpricedLeftOut === true)
      const mtdTotal = projectTotalUsd({
        costUsd: ccProjects.reduce((s, p) => s + (spendByProject.get(p.id)?.costUsd ?? 0), 0),
        ...(centreLowerBound ? { unpricedLeftOut: true as const } : {}),
      })
      const allocTotal = ccProjects.reduce((s, p) => s + (allocByProject.get(p.id) ?? 0), 0)
      const unpricedMonths = [...new Set(ccProjects.flatMap((p) => spendByProject.get(p.id)?.m365?.unpricedMonths ?? []))].sort()
      const centreIncomplete = m365IncompleteNote(unpricedMonths)
      const residual = residualByCou.get(cou.id) ?? zeroCostCentreResidual()
      const totals = memberTotalsByCou.get(cou.id)

      return {
        id: cou.id,
        code: cou.code,
        display_name: cou.display_name,
        region_code: cou.region_code,
        project_count: ccProjects.length,
        member_count: Number(totals?.members ?? 0),
        cross_cou_member_count: Number(totals?.cross ?? 0),
        mtd_cost_usd: mtdTotal.toFixed(2),
        allocation_usd: allocTotal.toFixed(2),
        utilisation: allocTotal > 0 && !centreIncomplete ? Number((mtdTotal / allocTotal).toFixed(4)) : null,
        ...(centreIncomplete ? { dollars_incomplete: centreIncomplete } : {}),
        ...(centreLowerBound ? { lower_bound: true as const } : {}),
        reconciliation: {
          burn_usd: residual.burnUsd.toFixed(2),
          ingest_only_usd: residual.ingestOnlyUsd.toFixed(2),
          not_broken_down_usd: residual.notBrokenDownUsd.toFixed(2),
          not_broken_down_people: residual.notBrokenDownPeople,
          untagged_usd: residual.untaggedUsd.toFixed(2),
          foreign_project_usd: residual.foreignProjectUsd.toFixed(2),
          off_centre_usd: residual.offCentreUsd.toFixed(2),
          member_untagged_usd: residual.memberUntaggedUsd.toFixed(2),
        },
        projects,
        omitted_projects: {
          count: omitted.count,
          cost_usd: omitted.costUsd.toFixed(2),
          dormant_count: omitted.dormant,
        },
      }
    })

    return {
      cost_centres: cards,
      total: cards.length,
      window: effectiveWindow,
      totals_freshness: pageFresh ? { state: pageFresh.state, as_of: pageFresh.asOf } : null,
    }
  })
})
