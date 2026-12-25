import { sql } from 'drizzle-orm'
import type { PostgresJsDatabase } from 'drizzle-orm/postgres-js'
import { createError } from 'h3'
import { z } from 'zod'
import { MONTH_REGEX } from '../utils/period'
import { isProjectAdmin } from '../auth/project-authority'
import type { Session } from '../utils/auth'
import {
  completeOneProjectSpend,
  oneProjectRowsSql,
  type OneProjectReadOptions,
  type SpendWindow,
} from './complete-spend'
import { activityKey, activityLabel } from './activity-key'
import { rowLeavesOutPriceSql } from './m365-lane'
import { spendByActivity, toKindRows } from './spend'
import { findProjectForAdmin, requireProjectMembership, type MemberProject } from './consumption'
import { fetchCatalog, resolveTier, type CatalogEntry } from './insights'
import { timePhase } from '../observability/request-timing'
import { VENDOR_LABELS, toolToVendor } from '../../shared/usage/vendor'
import { UNSPECIFIED_USE_CASE } from '../../shared/work/stretch'
import {
  amountOf,
  buildClassifiedOnlyReport,
  buildWorkItemsReport,
  isInferredSource,
  isReleaseActivity,
  weeklyTrend,
  type ModelTier,
  type WorkItemDetail,
  type WorkItemFacts,
  type WorkItemsResponse,
  type WorkScanRow,
} from '../../shared/work/report'

type Tx = PostgresJsDatabase<Record<string, unknown>>

export interface WorkItemsWindow extends SpendWindow {
  from: string
  to: string
}

const num = (v: unknown): number => Number(v ?? 0)

// why(invariant): the window parameters are the project page's own (a month, or from and to), read by the same resolver, so the section and the page cover the same days.
export const WorkItemsQuery = z.object({
  month: z.string().regex(MONTH_REGEX).optional(),
  from: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
  to: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
})

export async function requireWorkItemsProject(tx: Tx, session: Session, code: string): Promise<MemberProject> {
  let project = await timePhase('mp-work-project', () => requireProjectMembership(tx, session.teammateId, code))
  if (!project) {
    const asAdmin = await timePhase('mp-work-project-admin', () => findProjectForAdmin(tx, code))
    if (asAdmin && isProjectAdmin(session, asAdmin.region_id)) project = asAdmin
  }
  if (!project) {
    throw createError({
      statusCode: 404,
      statusMessage: 'Project not found',
      data: {
        type: 'https://tokenscope.example.com/errors/not-found',
        title: 'Project not found',
        status: 404,
        detail: 'No project with this code among your current memberships.',
      },
    })
  }
  return project
}

// why(invariant): the project's rows come through the page's own lane, predicate and window; the work item filter is the only addition.
async function scanWorkRows(tx: Tx, projectId: string, window: SpendWindow, item: string | null): Promise<WorkScanRow[]> {
  const src = oneProjectRowsSql(projectId, window, 'live')
  const rows = await tx.execute<Record<string, unknown>>(sql`
    SELECT g.*, ${activityLabel(sql`g.k`)} AS activity FROM (
    SELECT u.work_item, u.teammate_id::text AS teammate_id, ${activityKey(sql`u.activity`)} AS k,
           u.use_case, u.work_source, u.tool, u.model,
           COALESCE(SUM(u.cost_usd), 0)::text AS cost_usd, bool_or(${rowLeavesOutPriceSql()}) AS unpriced
      FROM ${src.rows} u
     WHERE ${src.where}
       AND u.work_item IS NOT NULL${item === null ? sql`` : sql` AND u.work_item = ${item}`}
     GROUP BY u.work_item, u.teammate_id, ${activityKey(sql`u.activity`)}, u.use_case, u.work_source, u.tool, u.model
    ) g
  `)
  return [...rows].map((r) => ({
    work_item: String(r.work_item),
    teammate_id: String(r.teammate_id),
    activity: (r.activity as string | null) ?? null,
    use_case: (r.use_case as string | null) ?? null,
    work_source: (r.work_source as string | null) ?? null,
    tool: (r.tool as string | null) ?? null,
    model: (r.model as string | null) ?? null,
    cost_usd: num(r.cost_usd),
    ...(r.unpriced === true ? { unpriced: true } : {}),
  }))
}

// why(invariant): the pairs come from the project's rows for these items up to the window's end, not only the window's own, so an item released by one person in an earlier month and reworked by another now still reads delivered and keeps its first start.
async function projectItemPairs(
  tx: Tx,
  projectId: string,
  window: SpendWindow,
  rows: readonly WorkScanRow[],
): Promise<Map<string, { teammate: string; item: string }>> {
  const pairs = new Map<string, { teammate: string; item: string }>()
  for (const r of rows) pairs.set(`${r.teammate_id}\u0000${r.work_item}`, { teammate: r.teammate_id, item: r.work_item })
  const items = [...new Set(rows.map((r) => r.work_item))]
  if (items.length === 0) return pairs
  const itemsParam = sql`${sql.param(items)}::text[]`
  const [first] = await tx.execute<{ from_iso: string | null }>(sql`
    SELECT to_char(MIN(ts_from) AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS from_iso
      FROM work_stretch WHERE work_item = ANY(${itemsParam}) AND ts_from < ${window.startIso}::timestamptz`)
  const fromIso = first?.from_iso ?? null
  if (!fromIso) return pairs
  const src = oneProjectRowsSql(projectId, { startIso: fromIso, endIso: window.startIso }, 'live')
  const earlier = await tx.execute<{ teammate_id: string; work_item: string }>(sql`
    SELECT DISTINCT u.teammate_id::text AS teammate_id, u.work_item
      FROM ${src.rows} u
     WHERE ${src.where} AND u.work_item = ANY(${itemsParam})`)
  for (const r of earlier) pairs.set(`${r.teammate_id}\u0000${r.work_item}`, { teammate: r.teammate_id, item: r.work_item })
  return pairs
}

// why(rbac): a stretch or a delivery mark counts only for the (teammate, work item) pairs that have rows on this project, so another project's item of the same name never moves this one's figures; one set after the window's end never marks it delivered.
async function loadFacts(
  tx: Tx,
  pairs: ReadonlyMap<string, { teammate: string; item: string }>,
  rows: readonly WorkScanRow[],
  endIso: string,
): Promise<Map<string, WorkItemFacts>> {
  const out = new Map<string, WorkItemFacts>()
  for (const r of rows) out.set(r.work_item, { first_from: null, released_stretch: false, marked_delivered: false })
  if (pairs.size === 0) return out
  const teammates = sql`${sql.param([...pairs.values()].map((p) => p.teammate))}::uuid[]`
  const items = sql`${sql.param([...pairs.values()].map((p) => p.item))}::text[]`
  const [stretches, deliveries] = await Promise.all([
    timePhase('mp-work-stretches', () =>
      tx.execute<Record<string, unknown>>(sql`
        SELECT ws.work_item,
               to_char(MIN(ws.ts_from) AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS first_from,
               COALESCE(BOOL_OR(lower(ws.activity) = 'release' AND ws.ts_from < ${endIso}::timestamptz), FALSE) AS released
          FROM work_stretch ws
          JOIN unnest(${teammates}, ${items}) AS p(teammate_id, work_item)
            ON ws.work_item = p.work_item AND ws.teammate_id = p.teammate_id
         GROUP BY ws.work_item
      `),
    ),
    timePhase('mp-work-deliveries', () =>
      tx.execute<Record<string, unknown>>(sql`
        SELECT DISTINCT d.work_item
          FROM work_item_delivery d
          JOIN unnest(${teammates}, ${items}) AS p(teammate_id, work_item)
            ON d.work_item = p.work_item AND d.teammate_id = p.teammate_id
         WHERE d.delivered_at < ${endIso}::timestamptz
      `),
    ),
  ])
  for (const s of stretches) {
    const f = out.get(String(s.work_item))
    if (f) {
      f.first_from = (s.first_from as string | null) ?? null
      f.released_stretch = s.released === true
    }
  }
  for (const d of deliveries) {
    const f = out.get(String(d.work_item))
    if (f) f.marked_delivered = true
  }
  return out
}

const tierFor = (catalog: CatalogEntry[]) => (model: string | null): ModelTier =>
  (model ? resolveTier(model, catalog) : null) ?? 'unclassified'

const activityKinds = async (tx: Tx, projectId: string, window: SpendWindow, page: OneProjectReadOptions) =>
  toKindRows((await spendByActivity(tx, { scope: { projectIds: [projectId], read: page }, window })).rows)

const vendorOfTool = (tool: string | null): string => toolToVendor(tool)

// why(invariant): with no work item in the window the section still shows when the project has classified activity, read from the same live lane and window as the page, with "Not tied to a work item" as its only row; one read, whose slices add up to the project's total.
async function loadClassifiedOnly(tx: Tx, project: Pick<MemberProject, 'id'>, window: WorkItemsWindow): Promise<WorkItemsResponse> {
  const page: OneProjectReadOptions = { assigned: 'live' }
  const byActivity = await timePhase('mp-work-activity-order', () => activityKinds(tx, project.id, window, page))
  return (
    buildClassifiedOnlyReport({
      window: { from: window.from, to: window.to },
      projectTotalUsd: byActivity.reduce((sum, a) => sum + a.costUsd, 0),
      byActivity: byActivity.map((a) => ({ activity: a.activity, costUsd: a.costUsd, ...(a.unpriced ? { unpriced: true } : {}) })),
    }) ?? { has_work_items: false }
  )
}

export async function loadProjectWorkItems(
  tx: Tx,
  project: Pick<MemberProject, 'id'>,
  window: WorkItemsWindow,
): Promise<WorkItemsResponse> {
  const rows = await timePhase('mp-work-scan', () => scanWorkRows(tx, project.id, window, null))
  if (rows.length === 0) return await loadClassifiedOnly(tx, project, window)
  // why(invariant): the total beside the items is read from the live lane the item costs come from, so the items never add up to more than the total while the rollup catches up.
  const page: OneProjectReadOptions = { assigned: 'live' }
  const pairs = await timePhase('mp-work-pairs', () => projectItemPairs(tx, project.id, window, rows))
  const [facts, catalog, total, byActivity] = await Promise.all([
    loadFacts(tx, pairs, rows, window.endIso),
    timePhase('mp-work-catalog', () => fetchCatalog(tx)),
    timePhase('mp-work-total', () => completeOneProjectSpend(tx, project.id, window, page)),
    timePhase('mp-work-activity-order', () => activityKinds(tx, project.id, window, page)),
  ])
  const report = buildWorkItemsReport({
    rows,
    facts,
    window,
    projectTotalUsd: total.costUsd,
    projectUnpriced: total.unpricedLeftOut === true || (total.m365?.unpricedMonths.length ?? 0) > 0,
    activityOrder: byActivity.map((a) => a.activity ?? 'untagged'),
    tierOf: tierFor(catalog),
    vendorOf: vendorOfTool,
  })
  return report ?? { has_work_items: false }
}

export async function loadWorkItemDetail(
  tx: Tx,
  project: Pick<MemberProject, 'id'>,
  window: WorkItemsWindow,
  item: string,
  settledThrough: string,
): Promise<WorkItemDetail | null> {
  const rows = await timePhase('mp-work-item-scan', () => scanWorkRows(tx, project.id, window, item))
  if (rows.length === 0) return null
  const src = oneProjectRowsSql(project.id, window, 'live')
  const pairs = await timePhase('mp-work-item-pairs', () => projectItemPairs(tx, project.id, window, rows))
  const [facts, catalog, dayRows] = await Promise.all([
    loadFacts(tx, pairs, rows, window.endIso),
    timePhase('mp-work-catalog', () => fetchCatalog(tx)),
    timePhase('mp-work-item-days', () =>
      tx.execute<Record<string, unknown>>(sql`
        SELECT ((u.ts_event AT TIME ZONE 'UTC')::date)::text AS day, COALESCE(SUM(u.cost_usd), 0)::text AS cost_usd
          FROM ${src.rows} u
         WHERE ${src.where} AND u.work_item = ${item}
         GROUP BY 1
      `),
    ),
  ])
  const tierOf = tierFor(catalog)
  const unpriced = rows.some((r) => r.unpriced)
  let total = 0
  let inferred = 0
  let release = 0
  const useCases = new Map<string, { activity: string; use_case: string; cost: number }>()
  const harness = new Map<string, number>()
  const models = new Map<string, { model: string; tier: ModelTier; cost: number }>()
  for (const r of rows) {
    total += r.cost_usd
    if (isInferredSource(r.work_source)) inferred += r.cost_usd
    if (isReleaseActivity(r.activity)) release += r.cost_usd
    const activity = r.activity ?? 'untagged'
    const useCase = r.use_case ?? UNSPECIFIED_USE_CASE
    const uc = useCases.get(`${activity}\u0000${useCase}`) ?? { activity, use_case: useCase, cost: 0 }
    uc.cost += r.cost_usd
    useCases.set(`${activity}\u0000${useCase}`, uc)
    const vendor = toolToVendor(r.tool)
    const label = vendor === 'other' ? (r.tool ?? 'Other') : VENDOR_LABELS[vendor]
    harness.set(label, (harness.get(label) ?? 0) + r.cost_usd)
    const model = r.model ?? 'unknown model'
    const m = models.get(model) ?? { model, tier: tierOf(r.model), cost: 0 }
    m.cost += r.cost_usd
    models.set(model, m)
  }
  const f = facts.get(item)
  const byCost = <T extends { cost: number }>(a: T, b: T) => b.cost - a.cost
  return {
    work_item: item,
    window: { from: window.from, to: window.to },
    cost_usd: amountOf(total, unpriced),
    ...(unpriced ? { unpriced: true as const } : {}),
    delivered: release > 0 || f?.released_stretch === true || f?.marked_delivered === true,
    inferred_usd: amountOf(inferred, unpriced),
    by_use_case: [...useCases.values()].sort(byCost).map((u) => ({ activity: u.activity, use_case: u.use_case, cost_usd: amountOf(u.cost, unpriced) })),
    by_harness: [...harness.entries()].sort((a, b) => b[1] - a[1]).map(([h, c]) => ({ harness: h, cost_usd: amountOf(c, unpriced) })),
    by_model: [...models.values()].sort(byCost).map((m) => ({ model: m.model, tier: m.tier, cost_usd: amountOf(m.cost, unpriced) })),
    // why(invariant): a week that may be short would read as a fall, so no trend is drawn.
    weeks: unpriced ? [] : weeklyTrend([...dayRows].map((d) => ({ day: String(d.day), cost_usd: num(d.cost_usd) })), settledThrough, window),
    settled_through: settledThrough,
  }
}
