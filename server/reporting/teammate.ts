import { createError, getHeader } from 'h3'
import { sql, type SQL } from 'drizzle-orm'
import { laneOnProjectArraySql } from '../usage/ladder'
import { splitBounds, type RollupGate } from '../usage/rollup-gate'
import { consola } from 'consola'
import type { H3Event } from 'h3'
import type { PostgresJsDatabase } from 'drizzle-orm/postgres-js'
import { recordAuditEvent } from '../db/audit'
// why(invariant): the request-scoped helpers are loaded inside the two handler-only functions, so the archiver worker (which probes through this module) never loads the Nitro auth chain.
import { csvEscape } from '../utils/csv-escape'
import { isUuid } from '../utils/uuid'
import type { Session } from '../utils/auth'
import type { ReportScopeGrants } from '../../shared/auth/report-visibility'
import { toolToVendor, VENDOR_LABELS, VENDOR_LANES, type Vendor } from '../../shared/usage/vendor'
import { scopeSql, wholeCompanyUsage, clampedUsage, type UsageScope } from './engine/scope'
import { resolveRegionalScope } from './regional'
import { resolveCostCentreDrill } from './cost-centres'
import type { UsageWindow } from './params'
import { clientAddress } from '../utils/client-address'
import { liveOf } from '../usage/m365-lane'

type Tx = PostgresJsDatabase<Record<string, unknown>>


export interface DrillScope {
  token: string
  label: string
  usage: UsageScope
  key: string
}

const SRC_TOKEN_RE = /^(?:across|finance|cc:[\w.:-]+|region:[\w.:-]+)$/

export function isScopeSrcToken(v: string): boolean {
  return SRC_TOKEN_RE.test(v)
}

function forbidSrc(detail: string): never {
  throw createError({
    statusCode: 403,
    statusMessage: 'Forbidden',
    data: {
      type: 'https://tokenscope.example.com/errors/forbidden',
      title: 'Forbidden',
      status: 403,
      detail,
    },
  })
}

// why(security): the ?src= token selects among frames the caller already holds; a frame they lack is a 403, never a narrower fallback.
export async function resolveDrillScope(
  tx: Tx,
  session: Session,
  grants: ReportScopeGrants,
  src: string,
): Promise<DrillScope> {
  if (!isScopeSrcToken(src)) {
    throw createError({
      statusCode: 400,
      statusMessage: 'Bad Request',
      data: {
        type: 'https://tokenscope.example.com/errors/bad-request',
        title: 'Bad Request',
        status: 400,
        detail: '`src` must be one of: across | finance | cc:{id} | region:{id}.',
      },
    })
  }

  if (src === 'across') {
    if (!grants.across) forbidSrc('Your role does not grant the whole-company frame.')
    return { token: src, label: 'All regions', usage: wholeCompanyUsage, key: 'across' }
  }

  if (src === 'finance') {
    if (!grants.finance) forbidSrc('Your role does not grant the finance frame.')
    return { token: src, label: 'Finance · whole company', usage: wholeCompanyUsage, key: 'finance' }
  }

  if (src.startsWith('cc:')) {
    if (grants.costCentre === false) forbidSrc('Your role does not grant a Business Unit view.')
    const ccId = src.slice(3)
    if (!isUuid(ccId)) {
      throw createError({ statusCode: 400, statusMessage: 'invalid Business Unit id' })
    }
    // why(security): absent, retired, foreign and unowned cost units raise the same 403, so ids are no existence oracle.
    const { costCentreScopeOpts } = await import('../auth/report-scope')
    const cc = await resolveCostCentreDrill(tx, session, ccId, costCentreScopeOpts(session, grants))
    return {
      token: src,
      label: `Business Unit · ${cc.displayName}`,
      usage: clampedUsage(sql`u.cost_owning_unit_id = ${cc.id}::uuid`),
      key: `cc:${cc.id}`,
    }
  }

  if (grants.regional === false) forbidSrc('Your role does not grant a regional frame.')
  const regionId = src.slice('region:'.length)
  if (!isUuid(regionId)) {
    throw createError({ statusCode: 400, statusMessage: 'invalid region id' })
  }
  const scope = await resolveRegionalScope(
    tx,
    { role: session.role, regionId: session.regionId },
    { region: regionId },
    { crossRegion: grants.regional === 'all-regions' },
  )
  // why(rbac): a region frame is checked against the caller's own region, not clamped, so the page never echoes a region nothing was computed for.
  if (scope.effectiveRegionId !== regionId) {
    forbidSrc('Your role does not grant that region as a frame.')
  }
  return {
    token: src,
    label: `Region · ${scope.region?.displayName ?? scope.effectiveRegionId}`,
    usage: clampedUsage(scope.usageScope('u.teammate_id')),
    key: `region:${scope.scopeKey}`,
  }
}


// why(security): this manager-facing view drops provisional identity rows, like every other manager-facing figure.
export const CONFIRMED_ONLY = sql`u.identity_state IS DISTINCT FROM 'provisional'`

export function subjectLane(
  scope: UsageScope,
  subjectId: string,
  win: UsageWindow,
  gate: RollupGate | null,
  extra: SQL = sql`TRUE`,
): SQL {
  const b = gate ? splitBounds(gate, win) : null
  const live = (from: string) => sql`
    SELECT (u.ts_event AT TIME ZONE 'UTC')::date AS day, u.tool, u.usage_provenance,
           u.project_id, u.activity, u.cost_usd
      FROM ${liveOf('v_resolved_usage_current')} u
     WHERE u.teammate_id = ${subjectId}::uuid
       AND ${scopeSql(scope)}
       AND ${CONFIRMED_ONLY}
       AND ${extra}
       AND u.ts_event >= ${from}::timestamptz
       AND u.ts_event <  ${win.endIso}::timestamptz`
  if (!b) return live(win.startIso)
  if (b.rollupTo === null) return live(b.liveFrom)
  return sql`
    SELECT u.day, u.tool, u.usage_provenance, u.project_id, u.activity, u.cost_usd
      FROM v_usage_rollup_current u
     WHERE u.teammate_id = ${subjectId}::uuid
       AND ${scopeSql(scope)}
       AND ${CONFIRMED_ONLY}
       AND ${extra}
       AND u.day >= ${b.rollupFrom}::date
       AND u.day <= ${b.rollupTo}::date
    UNION ALL ${live(b.liveFrom)}`
}

export interface TeammateIdentity {
  id: string
  displayName: string
  email: string
  isActive: boolean
  isProvisional: boolean
  practice: string | null
  region: string | null
  costOwningUnit: string | null
}

export async function fetchTeammateIdentity(
  tx: Tx,
  subjectId: string,
): Promise<TeammateIdentity | null> {
  const rows = await tx.execute<{
    id: string
    display_name: string | null
    email: string
    is_active: boolean
    provisional: boolean
    practice: string | null
    region: string | null
    cou: string | null
  }>(sql`
    SELECT t.id::text AS id, t.display_name, t.email, t.is_active, t.provisional,
           ou.display_name AS practice, r.display_name AS region,
           cou.cost_owning_unit_name AS cou
      FROM teammate t
      LEFT JOIN org_unit ou ON ou.id = t.org_unit_id
      LEFT JOIN region r ON r.id = t.region_id
      LEFT JOIN v_org_unit_cost_owner cou ON cou.org_unit_id = t.org_unit_id
     WHERE t.id = ${subjectId}::uuid
     LIMIT 1`)
  const r = [...rows][0]
  if (!r) return null
  return {
    id: r.id,
    displayName: r.display_name || r.email,
    email: r.email,
    isActive: r.is_active,
    isProvisional: r.provisional === true,
    practice: r.practice,
    region: r.region,
    costOwningUnit: r.cou,
  }
}

export async function subjectHasInScopeRow(
  tx: Tx,
  scope: UsageScope,
  subjectId: string,
  win: UsageWindow,
): Promise<boolean> {
  const rows = await tx.execute<{ present: boolean }>(sql`
    SELECT EXISTS (
      SELECT 1 FROM ${liveOf('v_resolved_usage_current')} u
       WHERE u.teammate_id = ${subjectId}::uuid
         AND ${scopeSql(scope)}
         AND ${CONFIRMED_ONLY}
         AND u.ts_event >= ${win.startIso}::timestamptz
         AND u.ts_event <  ${win.endIso}::timestamptz
    ) AS present`)
  return [...rows][0]?.present === true
}


export interface TokenSheetRow {
  projectId: string
  projectCode: string
  projectName: string
  wbsCode: string | null
  projectType: string
  contributionUsd: number
  projectWindowUsd: number
  allocationUsd: number | null
  sharePct: number | null
}

export async function fetchTeammateTokenSheet(
  tx: Tx,
  scope: UsageScope,
  subjectId: string,
  win: UsageWindow,
  gate: RollupGate | null = null,
): Promise<TokenSheetRow[]> {
  const rows = await tx.execute<{
    project_id: string
    code: string
    display_name: string
    wbs_code: string | null
    ptype: string
    mine: string
    project_total: string
    alloc: string | null
  }>(sql`
    WITH mine AS (
      SELECT u.project_id, COALESCE(SUM(u.cost_usd), 0) AS usd
        FROM (${subjectLane(
          scope,
          subjectId,
          win,
          gate,
          // lane-project-ok: one person's rows, which the person filter already bounds
          sql`u.project_id IS NOT NULL`,
        )}) u
       GROUP BY u.project_id
    ),
    -- why(perf): the project list as ARRAY(SELECT ..), not IN, so the planner uses the raw lane's (project_id, ts_event) index.
    whole AS (
      SELECT w.project_id, COALESCE(SUM(w.cost_usd), 0) AS usd
        FROM (
          SELECT u.project_id, u.cost_usd
            FROM ${liveOf('v_resolved_usage_current')} u
           WHERE ${laneOnProjectArraySql(sql`ARRAY(SELECT project_id FROM mine)`)}
             AND ${CONFIRMED_ONLY}
             AND u.teammate_id IS DISTINCT FROM ${subjectId}::uuid
             AND u.ts_event >= ${win.startIso}::timestamptz
             AND u.ts_event <  ${win.endIso}::timestamptz
          UNION ALL
          SELECT u.project_id, u.cost_usd
            FROM (${subjectLane(
              wholeCompanyUsage,
              subjectId,
              win,
              gate,
              // lane-project-ok: one person's rows, on the projects of `mine`
              sql`u.project_id = ANY(ARRAY(SELECT project_id FROM mine))`,
            )}) u
        ) w
       GROUP BY w.project_id
    ),
    alloc AS (
      SELECT a.scope_id AS project_id, COALESCE(SUM(a.budget_usd), 0) AS usd
        FROM allocation a
       WHERE a.scope_type = 'project'
         AND a.scope_id IN (SELECT project_id FROM mine)
         AND a.allocation_kind IN ('baseline', 'top-up')
         AND a.teammate_id IS NULL
         AND a.effective @> now()
       GROUP BY a.scope_id
    )
    SELECT p.id::text AS project_id, p.code, p.display_name, NULLIF(btrim(p.wbs_code), '') AS wbs_code, p.type AS ptype,
           m.usd::text AS mine,
           COALESCE(w.usd, 0)::text AS project_total,
           al.usd::text AS alloc
      FROM mine m
      JOIN project p ON p.id = m.project_id
      LEFT JOIN whole w ON w.project_id = m.project_id
      LEFT JOIN alloc al ON al.project_id = m.project_id
     ORDER BY m.usd DESC, p.display_name ASC, p.code ASC`)

  return [...rows].map((r) => {
    const contributionUsd = Number(r.mine)
    const projectWindowUsd = Number(r.project_total)
    return {
      projectId: r.project_id,
      projectCode: r.code,
      projectName: r.display_name,
      wbsCode: r.wbs_code,
      projectType: r.ptype,
      contributionUsd,
      projectWindowUsd,
      allocationUsd: r.alloc == null ? null : Number(r.alloc),
      sharePct: projectWindowUsd > 0 ? contributionUsd / projectWindowUsd : null,
    }
  })
}


export interface MixSlice {
  key: string
  label: string
  usd: number
  sharePct: number
}

export interface TeammateContribution {
  headlineUsd: number
  activeDays: number
  surfaceMix: MixSlice[]
  provenanceMix: MixSlice[]
  worklist: {
    untaggedUsd: number
    activityTaggedUsd: number
    untaggableUsd: number
    untaggedDays: number
  }
}

const NO_PROJECT_STATE = sql`CASE
  WHEN u.project_id IS NOT NULL THEN 'tagged'
  WHEN u.usage_provenance = 'provider-usage' THEN 'untaggable'
  WHEN COALESCE(btrim(u.activity), '') <> '' THEN 'activity-tagged'
  ELSE 'untagged'
END`

export async function fetchTeammateContribution(
  tx: Tx,
  scope: UsageScope,
  subjectId: string,
  win: UsageWindow,
  gate: RollupGate | null = null,
): Promise<TeammateContribution> {
  const lane = subjectLane(scope, subjectId, win, gate)
  const rows = await tx.execute<{
    tool: string | null
    provenance: string | null
    usd: string
    state: string
    days: string
  }>(sql`
    SELECT u.tool AS tool, u.usage_provenance AS provenance,
           COALESCE(SUM(u.cost_usd), 0)::text AS usd,
           ${NO_PROJECT_STATE} AS state,
           COUNT(DISTINCT u.day)::text AS days
      FROM (${lane}) u
     GROUP BY u.tool, u.usage_provenance, ${NO_PROJECT_STATE}`)

  const dayRows = await tx.execute<{ active: string; untagged_days: string }>(sql`
    SELECT COUNT(DISTINCT u.day)::text AS active,
           COUNT(DISTINCT u.day)
             FILTER (WHERE ${NO_PROJECT_STATE} = 'untagged')::text AS untagged_days
      FROM (${lane}) u`)
  const dayRow = [...dayRows][0]

  const all = [...rows]
  const headlineUsd = all.reduce((a, r) => a + Number(r.usd), 0)
  const sumOf = (state: string) =>
    all.filter((r) => r.state === state).reduce((a, r) => a + Number(r.usd), 0)
  const untaggedUsd = sumOf('untagged')
  const activityTaggedUsd = sumOf('activity-tagged')
  const untaggableUsd = sumOf('untaggable')

  const bySurface = new Map<string, number>()
  const byProvenance = new Map<string, number>()
  for (const r of all) {
    const usd = Number(r.usd)
    const lane = toolLane(r.tool)
    bySurface.set(lane, (bySurface.get(lane) ?? 0) + usd)
    const prov = r.provenance ?? 'unknown'
    byProvenance.set(prov, (byProvenance.get(prov) ?? 0) + usd)
  }

  return {
    headlineUsd,
    activeDays: Number(dayRow?.active ?? 0),
    surfaceMix: toMix(bySurface, headlineUsd, surfaceLabel),
    provenanceMix: toMix(byProvenance, headlineUsd, provenanceLabel),
    worklist: {
      untaggedUsd,
      activityTaggedUsd,
      untaggableUsd,
      untaggedDays: Number(dayRow?.untagged_days ?? 0),
    },
  }
}

function toolLane(tool: string | null): string {
  return toolToVendor(tool)
}
function surfaceLabel(lane: string): string {
  return VENDOR_LABELS[lane as Vendor] ?? lane
}
const PROVENANCE_LABELS: Record<string, string> = {
  'otel-emitted': 'OTel-emitted',
  'api-reconciled': 'API-reconciled',
  'provider-usage': 'provider usage',
}
function provenanceLabel(p: string): string {
  return PROVENANCE_LABELS[p] ?? p
}

function toMix(
  by: Map<string, number>,
  total: number,
  label: (k: string) => string,
): MixSlice[] {
  return [...by.entries()]
    .filter(([, usd]) => usd !== 0)
    .sort((a, b) => {
      const ia = (VENDOR_LANES as readonly string[]).indexOf(a[0])
      const ib = (VENDOR_LANES as readonly string[]).indexOf(b[0])
      if (ia >= 0 && ib >= 0) return ia - ib
      return b[1] - a[1]
    })
    .map(([key, usd]) => ({ key, label: label(key), usd, sharePct: total > 0 ? usd / total : 0 }))
}


// why(security): every textual cell goes through the central csv-escape, which neutralises spreadsheet formula prefixes.
function csvCell(v: string | number | null): string {
  return csvEscape(v == null ? '' : String(v))
}

export function tokenSheetToCsv(
  subject: TeammateIdentity,
  scope: DrillScope,
  win: UsageWindow,
  rows: readonly TokenSheetRow[],
): string {
  const out: string[] = []
  out.push(`# teammate,${csvCell(subject.displayName)}`)
  out.push(`# scope,${csvCell(scope.label)}`)
  out.push(`# window,${csvCell(`${win.startIso.slice(0, 10)}..${win.endIso.slice(0, 10)}`)}`)
  out.push('project_code,project,their_contribution_usd,project_window_usd,share_of_project,allocation_usd,wbs_code,project_type')
  for (const r of rows) {
    out.push(
      [
        csvCell(r.projectCode),
        csvCell(r.projectName),
        r.contributionUsd.toFixed(2),
        r.projectWindowUsd.toFixed(2),
        r.sharePct == null ? '' : r.sharePct.toFixed(4),
        r.allocationUsd == null ? '' : r.allocationUsd.toFixed(2),
        csvCell(r.wbsCode),
        csvCell(r.projectType),
      ].join(','),
    )
  }
  return out.join('\n') + '\n'
}


export function teammateDrillKey(scope: DrillScope, subjectId: string): string {
  return `${scope.key}|subject:${subjectId}`
}


export type TeammateDrillAuditEvent = 'report-teammate-viewed' | 'report-teammate-export'

// why(security): audit rows carry ids and counts only, never row contents or dollars, and use a separate connection so a rollback keeps them.
export async function writeDrillAudit(
  event: H3Event,
  eventType: TeammateDrillAuditEvent,
  input: { actorTeammateId: string; subjectId: string; payload: Record<string, unknown> },
): Promise<void> {
  try {
    const { withRequestRls } = await import('../db/request-rls')
    await withRequestRls(event, (tx) =>
      recordAuditEvent(tx as unknown as Tx, {
        eventType,
        actorTeammateId: input.actorTeammateId,
        subjectKind: 'teammate',
        subjectId: input.subjectId,
        payload: input.payload,
        ipAddress: clientAddress(event) ?? null,
        userAgent: getHeader(event, 'user-agent') ?? null,
      }),
    )
  } catch (err) {
    consola.error('[SECURITY-AUDIT-WRITE-FAILED] teammate-drill audit write failed', {
      eventType,
      actorTeammateId: input.actorTeammateId,
      subjectId: input.subjectId,
      error: err instanceof Error ? err.message : String(err),
    })
  }
}
