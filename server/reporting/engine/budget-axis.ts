import { sql, type SQL } from 'drizzle-orm'
import type { PostgresJsDatabase } from 'drizzle-orm/postgres-js'
import type { SpendLens } from '../../../shared/usage/lens'
import type { DriverRow } from '../../../shared/reports/types'
import {
  UNALLOCATED_BUDGET_KEY,
  UNALLOCATED_BUDGET_LABEL,
  NO_PROJECT_ROW_KEY,
  NO_PROJECT_ROW_LABEL,
  NO_PROJECT_ROW_NOTE,
  NOT_BROKEN_DOWN_ROW_KEY,
  NOT_BROKEN_DOWN_ROW_LABEL,
  notBrokenDownNote,
} from '../../../shared/reports/vocabulary'
import {
  completeProjectAxisSpend,
  projectAxisRemainderLabel,
  PROJECT_AXIS_REMAINDER_KEY,
} from '../../usage/complete-spend'
import type { UsageWindow } from '../params'

type Tx = PostgresJsDatabase<Record<string, unknown>>

export const UNTAGGED_LABEL = 'Untagged'
export const UNTAGGED_KEY = '__null_project'

function splitUnallocated(
  whole: DriverRow,
  r: { costUsd: number; notTaggableUsd: number; notBrokenDownUsd: number; notBrokenDownPeople: number },
  lens: SpendLens,
  headlineUsd: number,
): DriverRow[] {
  if (lens === 'chargeback') return [whole]
  const share = (usd: number) => (headlineUsd > 0 ? usd / headlineUsd : 0)
  const untaggedUsd = r.costUsd - r.notTaggableUsd - r.notBrokenDownUsd
  const part = (key: string, label: string, usd: number, note?: string): DriverRow => ({
    ...whole,
    key,
    label,
    usd,
    sharePct: share(usd),
    ...(note ? { note } : {}),
  })
  const rows: DriverRow[] = []
  if (untaggedUsd > 0 || (r.notTaggableUsd <= 0 && r.notBrokenDownPeople === 0)) {
    rows.push(part(whole.key, whole.label, untaggedUsd))
  }
  if (r.notBrokenDownPeople > 0) {
    rows.push(
      part(NOT_BROKEN_DOWN_ROW_KEY, NOT_BROKEN_DOWN_ROW_LABEL, r.notBrokenDownUsd, notBrokenDownNote(r.notBrokenDownPeople)),
    )
  }
  if (r.notTaggableUsd > 0) {
    rows.push(part(NO_PROJECT_ROW_KEY, NO_PROJECT_ROW_LABEL, r.notTaggableUsd, NO_PROJECT_ROW_NOTE))
  }
  return rows
}

export async function fetchProjectBudgets(
  tx: Tx,
  projectIds: string[],
): Promise<Map<string, number>> {
  if (projectIds.length === 0) return new Map()
  const ids = sql`${sql.param(projectIds)}::uuid[]`
  const rows = await tx.execute<{ project_id: string; alloc: string }>(sql`
    SELECT a.scope_id::text AS project_id, COALESCE(SUM(a.budget_usd), 0)::text AS alloc
    FROM allocation a
    WHERE a.scope_type = 'project'
      AND a.allocation_kind IN ('baseline', 'top-up')
      AND a.teammate_id IS NULL
      AND a.effective @> now()
      AND a.scope_id = ANY(${ids})
    GROUP BY a.scope_id`)
  return new Map([...rows].map((r) => [r.project_id, Number(r.alloc)]))
}

export interface ProjectFacts {
  wbsCode: string | null
  projectType: string
}

// why(invariant): one read for every project row of a table, so the WBS code and type that ride in a row's dims (and so into its CSV) come from the same place on every report.
export async function fetchProjectFacts(tx: Tx, projectIds: string[]): Promise<Map<string, ProjectFacts>> {
  if (projectIds.length === 0) return new Map()
  const ids = sql`${sql.param(projectIds)}::uuid[]`
  const rows = await tx.execute<{ id: string; wbs_code: string | null; ptype: string }>(sql`
    SELECT p.id::text AS id, NULLIF(btrim(p.wbs_code), '') AS wbs_code, p.type AS ptype
    FROM project p
    WHERE p.id = ANY(${ids})`)
  return new Map([...rows].map((r) => [r.id, { wbsCode: r.wbs_code, projectType: r.ptype }]))
}

export function projectFactsDims(facts: ProjectFacts | undefined): Record<string, string | null> {
  return facts ? { wbs_code: facts.wbsCode, project_type: facts.projectType } : {}
}

export interface BudgetAxisResult {
  rows: DriverRow[]
  headlineUsd: number
  unallocatedUsd: number
}

export async function fetchBudgetAxis(
  tx: Tx,
  clamp: SQL,
  range: UsageWindow,
  lens: SpendLens,
): Promise<BudgetAxisResult> {
  const raw = await completeProjectAxisSpend(tx, range, { scope: clamp, source: 'rollup' })

  const nullKey = lens === 'chargeback' ? UNALLOCATED_BUDGET_KEY : UNTAGGED_KEY
  const nullLabel = lens === 'chargeback' ? UNALLOCATED_BUDGET_LABEL : UNTAGGED_LABEL

  const headlineUsd = raw.reduce((a, r) => a + r.costUsd, 0)
  let unallocatedUsd = 0

  const projects: DriverRow[] = []
  let remainderRow: DriverRow | null = null
  const unallocatedRows: DriverRow[] = []

  for (const r of raw) {
    const isRemainder = r.remainderProjects > 0
    const isUnallocated = !isRemainder && r.projectId === null
    if (isUnallocated) unallocatedUsd += r.costUsd
    const row: DriverRow = {
      key: isRemainder ? PROJECT_AXIS_REMAINDER_KEY : (r.projectId ?? nullKey),
      label: isRemainder
        ? projectAxisRemainderLabel(r.remainderProjects)
        : (r.label ?? nullLabel),
      usd: r.costUsd,
      sharePct: headlineUsd > 0 ? r.costUsd / headlineUsd : 0,
      spendClass: 'indicative',
      indicativeReason: 'usage-not-yet-billed',
      ...(!isRemainder && !isUnallocated && r.code ? { dims: { project_code: r.code } } : {}),
    }
    if (isRemainder) remainderRow = row
    else if (isUnallocated) unallocatedRows.push(...splitUnallocated(row, r, lens, headlineUsd))
    else projects.push(row)
  }

  const budgets = await fetchProjectBudgets(
    tx,
    projects.map((p) => p.key),
  )
  for (const p of projects) p.budgetUsd = budgets.get(p.key) ?? null
  const facts = await fetchProjectFacts(
    tx,
    projects.map((p) => p.key),
  )
  for (const p of projects) {
    const f = projectFactsDims(facts.get(p.key))
    if (Object.keys(f).length) p.dims = { ...p.dims, ...f }
  }

  const rows: DriverRow[] = [
    ...projects,
    ...(remainderRow ? [remainderRow] : []),
    ...unallocatedRows,
  ]

  return { rows, headlineUsd, unallocatedUsd }
}
