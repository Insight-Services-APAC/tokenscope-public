import { createError } from 'h3'
import { sql } from 'drizzle-orm'
import type { PostgresJsDatabase } from 'drizzle-orm/postgres-js'
import { isPlatformAdmin } from '../../shared/auth/roles'
import {
  BUDGET_TOOLS,
  type BudgetToolKey,
  fromCents,
  monthRange,
  splitYearEvenly,
  toCents,
  yearRange,
  type BudgetYearPutBody,
} from '../../shared/schemas/ai-budget'
import { getActiveOwnedCostCentreIds } from '../auth/org-roles'
import { isPreviewOn, requirePreviewOn } from '../db/preview-features'
import { recordAuditEvent } from '../db/audit'
import { translatePgConstraintError } from '../utils/pg-constraint-error'

type Tx = PostgresJsDatabase<Record<string, unknown>>

export interface BudgetActor {
  teammateId: string
  role: string
}

export interface BudgetScope {
  company: boolean
  unitIds: string[] | 'all'
}

export interface BudgetRow {
  months: (string | null)[]
  total: string
}

function forbidden(detail: string): never {
  throw createError({
    statusCode: 403,
    statusMessage: 'Forbidden',
    data: { type: 'https://tokenscope.example.com/errors/forbidden', title: 'Forbidden', status: 403, detail },
  })
}

export async function requireBudgetsOn(tx: Tx): Promise<void> {
  await requirePreviewOn(tx, 'ai-budget')
}

export async function resolveBudgetScope(tx: Tx, actor: BudgetActor): Promise<BudgetScope> {
  if (isPlatformAdmin(actor.role)) return { company: true, unitIds: 'all' }
  const owned = await getActiveOwnedCostCentreIds(tx, actor.teammateId)
  if (owned.length === 0) forbidden('Budgets can be set by an Admin or a Business Unit owner.')
  return { company: false, unitIds: owned }
}

export async function enabledBudgetTools(tx: Tx): Promise<{ key: BudgetToolKey; label: string }[]> {
  const m365 = await isPreviewOn(tx, 'm365-copilot')
  return BUDGET_TOOLS.filter((t) => t.preview === null || (t.preview === 'm365-copilot' && m365)).map((t) => ({
    key: t.key,
    label: t.label,
  }))
}

function foldMonths(rows: RawRow[]): BudgetRow {
  const months: (string | null)[] = Array.from({ length: 12 }, () => null)
  let total = 0
  for (const r of rows) {
    months[r.month - 1] = r.budget_usd
    total += toCents(r.budget_usd)
  }
  return { months, total: fromCents(total) }
}

interface RawRow extends Record<string, unknown> {
  scope_type: string
  scope_id: string | null
  tool: string | null
  month: number
  budget_usd: string
}

export async function readYear(tx: Tx, year: number, scope: BudgetScope, tools: { key: string }[]) {
  const rows = [
    ...(await tx.execute<RawRow>(sql`
      SELECT scope_type, scope_id::text AS scope_id, tool,
             EXTRACT(MONTH FROM lower(effective) AT TIME ZONE 'UTC')::int AS month,
             budget_usd::text AS budget_usd
      FROM allocation
      WHERE scope_type IN ('company', 'cou')
        AND allocation_kind = 'baseline'
        AND teammate_id IS NULL
        AND effective <@ ${yearRange(year)}::tstzrange
    `)),
  ]
  const pick = (f: (r: RawRow) => boolean) => foldMonths(rows.filter(f))
  const companyRows = rows.filter((r) => r.scope_type === 'company')
  const units = [
    ...(await tx.execute<{ id: string; code: string; display_name: string }>(sql`
      SELECT id::text AS id, code, display_name FROM org_unit
      WHERE is_cost_owning_unit = TRUE AND retired_at IS NULL
      ORDER BY display_name, id
    `)),
  ].filter((u) => scope.unitIds === 'all' || scope.unitIds.includes(u.id))
  return {
    company: scope.company ? pick((r) => r.scope_type === 'company' && r.tool === null) : null,
    tools: scope.company
      ? tools.map((t) => ({ key: t.key, ...pick((r) => r.scope_type === 'company' && r.tool === t.key) }))
      : [],
    units: units.map((u) => ({
      id: u.id,
      code: u.code,
      display_name: u.display_name,
      ...pick((r) => r.scope_type === 'cou' && r.scope_id === u.id),
    })),
    unrecognised_tool_rows: scope.company
      ? companyRows.filter((r) => r.tool !== null && !tools.some((t) => t.key === r.tool)).length
      : 0,
  }
}

export function monthsFor(body: BudgetYearPutBody): (string | null)[] {
  return body.split.mode === 'even' ? splitYearEvenly(body.split.year_usd) : body.split.months_usd
}

export async function writeYear(
  tx: Tx,
  actor: BudgetActor,
  body: BudgetYearPutBody,
  ctx: { ip: string | null; ua: string | null },
): Promise<{ months: (string | null)[]; total: string; replaced: number }> {
  const scope = await resolveBudgetScope(tx, actor)
  let scopeId: string | null = null
  let tool: string | null = null
  let subjectId: string | null = null
  if (body.level === 'unit') {
    if (scope.unitIds !== 'all' && !scope.unitIds.includes(body.unit_id)) {
      forbidden('You can set the budget of your own Business Unit only.')
    }
    const [unit] = [
      ...(await tx.execute<{ id: string }>(sql`
        SELECT id::text AS id FROM org_unit
        WHERE id = ${body.unit_id}::uuid AND is_cost_owning_unit = TRUE AND retired_at IS NULL
      `)),
    ]
    if (!unit) throw createError({ statusCode: 404, statusMessage: 'Business Unit not found' })
    scopeId = body.unit_id
    subjectId = body.unit_id
  } else {
    if (!scope.company) forbidden('Company and tool budgets can be set by an Admin only.')
    if (body.level === 'tool') {
      const on = await enabledBudgetTools(tx)
      if (!on.some((t) => t.key === body.tool)) {
        throw createError({ statusCode: 404, statusMessage: 'Tool not available for budgets' })
      }
      tool = body.tool
    }
  }
  const scopeType = body.level === 'unit' ? 'cou' : 'company'
  const months = monthsFor(body)
  const total = months.reduce((n, m) => n + (m === null ? 0 : toCents(m)), 0)

  const deleted = [
    ...(await tx.execute<{ id: string }>(sql`
      DELETE FROM allocation
      WHERE scope_type = ${scopeType}
        AND scope_id IS NOT DISTINCT FROM ${scopeId}::uuid
        AND tool IS NOT DISTINCT FROM ${tool}::text
        AND allocation_kind = 'baseline'
        AND teammate_id IS NULL
        AND effective <@ ${yearRange(body.year)}::tstzrange
      RETURNING id::text AS id
    `)),
  ]

  const evt = await recordAuditEvent(tx, {
    eventType: 'ai-budget-year-set',
    actorTeammateId: actor.teammateId,
    subjectKind: body.level === 'unit' ? 'org_unit' : 'company',
    subjectId,
    payload: {
      level: body.level,
      tool,
      year: body.year,
      mode: body.split.mode,
      months_usd: months,
      total_usd: fromCents(total),
      rows_replaced: deleted.length,
    },
    ipAddress: ctx.ip,
    userAgent: ctx.ua,
  })

  try {
    for (let i = 0; i < 12; i++) {
      const amount = months[i]
      if (amount === null || amount === undefined) continue
      await tx.execute(sql`
        INSERT INTO allocation
          (scope_type, scope_id, tool, teammate_id, budget_usd, effective, allocation_kind, created_by, audit_event_id, created_event_id, source)
        VALUES
          (${scopeType}, ${scopeId}::uuid, ${tool}::text, NULL, ${amount}::numeric,
           ${monthRange(body.year, i + 1)}::tstzrange, 'baseline', ${actor.teammateId}::uuid, ${evt.id}::uuid, ${evt.id}::uuid, 'manual')
      `)
    }
  } catch (err: unknown) {
    translatePgConstraintError(err, {
      '23P01': {
        title: 'A budget already covers part of this year',
        detail: 'An overlapping budget for this level was saved at the same time. Reload and set the year again.',
      },
    })
  }
  return { months, total: fromCents(total), replaced: deleted.length }
}
