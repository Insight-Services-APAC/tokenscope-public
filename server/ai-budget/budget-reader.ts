import { sql } from 'drizzle-orm'
import type { PostgresJsDatabase } from 'drizzle-orm/postgres-js'
import { monthRange, yearRange } from '../../shared/schemas/ai-budget'

type Tx = PostgresJsDatabase<Record<string, unknown>>

export interface CompanyBudgets {
  company: (number | null)[]
  tools: Record<string, (number | null)[]>
}

const empty = (): (number | null)[] => Array.from({ length: 12 }, () => null)

export const sumBudget = (months: readonly (number | null)[]): number | null =>
  months.every((m) => m === null) ? null : Math.round(months.reduce<number>((a, m) => a + (m ?? 0), 0) * 100) / 100

// why(rbac): company and tool budgets are for the platform audience only; the caller gates.
export async function readCompanyBudgets(tx: Tx, year: number): Promise<CompanyBudgets> {
  const rows = await tx.execute<{ tool: string | null; month: number; usd: string }>(sql`
    SELECT tool, EXTRACT(MONTH FROM lower(effective) AT TIME ZONE 'UTC')::int AS month, budget_usd::text AS usd
      FROM allocation
     WHERE scope_type = 'company' AND allocation_kind = 'baseline' AND teammate_id IS NULL
       AND effective <@ ${yearRange(year)}::tstzrange`)
  const out: CompanyBudgets = { company: empty(), tools: {} }
  for (const r of rows) {
    const target = r.tool === null ? out.company : (out.tools[r.tool] ??= empty())
    target[r.month - 1] = Number(r.usd)
  }
  return out
}

export interface PeriodRange {
  kind: 'year' | 'month'
  range: string
}

export const periodRange = (year: number, month: string | null): PeriodRange =>
  month ? { kind: 'month', range: monthRange(year, Number(month.slice(5, 7))) } : { kind: 'year', range: yearRange(year) }

// why(rbac): scope is written into the SQL; an owner passes only their own unit ids.
export async function readUnitBudgets(tx: Tx, period: PeriodRange, unitIds: readonly string[] | 'all'): Promise<Map<string, number>> {
  const rows = await tx.execute<{ unit_id: string; usd: string }>(sql`
    SELECT a.scope_id::text AS unit_id, SUM(a.budget_usd)::text AS usd
      FROM allocation a
     WHERE a.scope_type = 'cou' AND a.allocation_kind = 'baseline' AND a.teammate_id IS NULL
       AND a.effective <@ ${period.range}::tstzrange
       AND ${unitIds === 'all' ? sql`TRUE` : sql`a.scope_id = ANY(${sql.param([...unitIds])}::uuid[])`}
     GROUP BY a.scope_id`)
  return new Map([...rows].map((r) => [r.unit_id, Number(r.usd)]))
}

// why(rbac): scope is written into the SQL; project budgets are the usage-lane context for a unit with no budget of its own.
export async function readProjectBudgets(tx: Tx, period: PeriodRange, unitIds: readonly string[] | 'all'): Promise<Map<string, number>> {
  const rows = await tx.execute<{ unit_id: string; usd: string }>(sql`
    SELECT p.cost_owning_unit_id::text AS unit_id, SUM(a.budget_usd)::text AS usd
      FROM allocation a
      JOIN project p ON p.id = a.scope_id
     WHERE a.scope_type = 'project' AND a.allocation_kind IN ('baseline', 'top-up') AND a.teammate_id IS NULL
       AND a.effective && ${period.range}::tstzrange
       AND p.cost_owning_unit_id IS NOT NULL
       AND ${unitIds === 'all' ? sql`TRUE` : sql`p.cost_owning_unit_id = ANY(${sql.param([...unitIds])}::uuid[])`}
     GROUP BY p.cost_owning_unit_id`)
  return new Map([...rows].map((r) => [r.unit_id, Number(r.usd)]))
}

// why(rbac): one unit by id, written into the SQL; the caller has already clamped the id to the viewer's units. A month's figure is the baseline allocation that sits inside that month, the same rule as readUnitBudgets.
export async function readUnitBudgetMonths(tx: Tx, unitId: string, window: { from: string; to: string }): Promise<Map<string, number>> {
  const rows = await tx.execute<{ month: string; usd: string }>(sql`
    SELECT to_char(m.mstart AT TIME ZONE 'UTC', 'YYYY-MM') AS month, SUM(a.budget_usd)::text AS usd
      FROM generate_series(${`${window.from}T00:00:00Z`}::timestamptz, ${`${window.to}T00:00:00Z`}::timestamptz - interval '1 day', interval '1 month') AS m(mstart)
      JOIN allocation a ON a.effective <@ tstzrange(m.mstart, m.mstart + interval '1 month')
     WHERE a.scope_type = 'cou' AND a.scope_id = ${unitId}::uuid AND a.allocation_kind = 'baseline' AND a.teammate_id IS NULL
     GROUP BY m.mstart`)
  return new Map([...rows].map((r) => [r.month, Number(r.usd)]))
}
