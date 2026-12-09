import type { PostgresJsDatabase } from 'drizzle-orm/postgres-js'
import type * as schema from '../../drizzle/schema'
import { reportCondition, clearUnseen, startRun } from '../alerts'
import { budgetEndKey, loadBudgetEndCandidates, loadBudgetEndRow, stateOfRow } from '../projects/budget-end'
import { lockProjectRow } from '../projects/last-manager'
import { budgetEndLine } from '../../shared/projects/budget-end'
import { resolveServerClock } from '../../shared/reports/clock'

export interface BudgetEndingResult {
  projectsScanned: number
  raised: number
  cleared: number
}

export async function runBudgetEnding(
  db: PostgresJsDatabase<typeof schema>,
  opts?: { now?: Date },
): Promise<BudgetEndingResult> {
  const clock = resolveServerClock(opts?.now ?? new Date())
  const runStarted = await startRun(db)
  const rows = await loadBudgetEndCandidates(db, clock)

  let raised = 0
  for (const candidate of rows) {
    // why(invariant): the project row lock is the one the answer route takes, and the row is read again under it, so a manager's answer given while this run was scanning is seen and the alert is not raised again.
    await db.transaction(async (tx) => {
      await lockProjectRow(tx, candidate.id)
      const r = await loadBudgetEndRow(tx, candidate.id, clock)
      const state = r ? stateOfRow(r, clock.today) : null
      if (!r || !state) return
      const result = await reportCondition(
        tx,
        'budget-ending',
        { key: budgetEndKey(r.id, state.lastBudgetDay), projectId: r.id, regionId: r.region_id },
        {
          line: budgetEndLine(r.display_name, state.lastBudgetDay),
          project: r.code,
          projectName: r.display_name,
          projectId: r.id,
          lastBudgetDay: state.lastBudgetDay,
          projectLastDay: state.projectLastDay,
          daysLeft: state.daysLeft,
          href: `/projects/${encodeURIComponent(r.code)}`,
          relatedEntityKind: 'project',
          relatedEntityId: r.id,
        },
      )
      if (result.opened) raised += 1
    })
  }

  // why(invariant): a condition the scan did not see again is closed: a budget was added, the end date moved, the manager answered, or the project ended.
  const cleared = await clearUnseen(db, 'budget-ending', runStarted)
  return { projectsScanned: rows.length, raised, cleared }
}
