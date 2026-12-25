import type { PostgresJsDatabase } from 'drizzle-orm/postgres-js'
import { sql } from 'drizzle-orm'
import type * as schema from '../../drizzle/schema'
import { reportCondition, clearUnseen, startRun } from '../alerts'
import { monthStartIso as monthStartIsoFor, monthToDateWindow } from '../utils/period'
import { completeProjectSpend } from '../usage/complete-spend'
import { codexLowerBoundUsd } from '../../shared/usage/openai-surface'
import { fetchProjectAllocations } from '../usage/consumption'
import { agentCostOn } from '../agent-cost/config'
import { fetchAgentTotalsForProjects } from '../agent-cost/project-agent-totals'
import { resolveServerClock } from '../../shared/reports/clock'
import { evaluateBaseAllowance, type BaseAllowanceResult } from '../alerts/base-allowance'

export interface BudgetAlertResult {
  projectsScanned: number
  alertsDispatched: number
  skippedExisting: number
  nearlyUsedDispatched: number
  nearlyUsedSkippedExisting: number
  cleared: number
  incompleteSkipped?: number
  baseAllowance: BaseAllowanceResult
}

export const BUDGET_NEARLY_USED_AT = 0.8

interface ProjectRow extends Record<string, unknown> {
  project_id: string
  project_code: string
  display_name: string
  region_id: string | null
}

export async function runBudgetAlert(
  db: PostgresJsDatabase<typeof schema>,
  opts?: { now?: Date },
): Promise<BudgetAlertResult> {
  const now = opts?.now ?? new Date()
  const monthStartIso = monthStartIsoFor(now)
  const runStarted = await startRun(db)
  const spendWindow = monthToDateWindow(now)

  const spendByProject = await completeProjectSpend(db, spendWindow)

  const spentOn = [...spendByProject.keys()].filter((id): id is string => !!id)
  const clock = resolveServerClock(now)
  // why(invariant): a project with only agent cost still has a total to judge, so projects with agent links join the scan; off, this reads nothing.
  const agentTotals = await fetchAgentTotalsForProjects(db, await projectsWithAgentLinks(db, spentOn, monthStartIso.slice(0, 10)), monthStartIso.slice(0, 10), clock.today, clock.settledThrough)
  for (const id of agentTotals.keys()) if (!spentOn.includes(id)) spentOn.push(id)
  const capByProject = await fetchProjectAllocations(db, spentOn, spendWindow)
  const capped = [...capByProject].filter(([, cap]) => cap > 0).map(([id]) => id)
  const rows =
    capped.length === 0
      ? []
      : await db.execute<ProjectRow>(sql`
          SELECT id::text AS project_id, code AS project_code, display_name, region_id::text AS region_id
          FROM project
          WHERE id = ANY(${sql.param(capped)}::uuid[])
            AND (end_date IS NULL OR end_date > ${now.toISOString()}::timestamptz)
        `)

  let alertsDispatched = 0
  let skippedExisting = 0
  let nearlyUsedDispatched = 0
  let nearlyUsedSkippedExisting = 0
  const projectsScanned = rows.length
  const month = monthStartIso.slice(0, 7)

  let incompleteSkipped = 0
  for (const r of rows) {
    const subjectKey = `project:${r.project_id}:${month}`
    const agents = agentTotals.get(r.project_id)
    const spend = spendByProject.get(r.project_id)
    const capUsd = capByProject.get(r.project_id) ?? 0
    const pricedUsd = (spend?.costUsd ?? 0) + (agents?.costUsd ?? 0)
    const creditsUnpriced = (spend?.m365?.unpricedMonths.length ?? 0) > 0
    // why(invariant): Microsoft credits with no price leave a project unjudged unless what is priced already passes the budget.
    if ((creditsUnpriced && pricedUsd <= capUsd) || (agents?.incomplete.length ?? 0) > 0) {
      await keepUnjudged(db, subjectKey, { key: subjectKey, projectId: r.project_id, regionId: r.region_id }, now)
      incompleteSkipped += 1
      continue
    }
    // why(invariant): with usage that has no price the total is a floor. The exact sum is compared with the budget, and only the amounts said are rounded down.
    const atLeast = spend?.unpricedLeftOut === true || creditsUnpriced
    const said = (usd: number) => (atLeast ? codexLowerBoundUsd(usd) : usd)
    const usedUsd = said(pricedUsd)
    const subject = { key: subjectKey, projectId: r.project_id, regionId: r.region_id }
    const href = `/projects/${encodeURIComponent(r.project_code)}`
    if (pricedUsd <= capUsd) {
      if (usedUsd >= capUsd * BUDGET_NEARLY_USED_AT) {
        const usedPct = usedUsd / capUsd
        const nearly = await reportCondition(db, 'budget-nearly-used', subject, {
          line: `${r.display_name} has used ${atLeast ? 'at least ' : ''}${Math.floor(usedPct * 100)}% of its ${utcMonthName(now)} budget`,
          project: r.project_code,
          projectName: r.display_name,
          usedUsd,
          capUsd,
          usedPct,
          ...(atLeast ? { atLeast: true } : {}),
          thresholdPct: BUDGET_NEARLY_USED_AT,
          checkedAt: now.toISOString(),
          month,
          dayOfMonth: now.getUTCDate(),
          daysInMonth: new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 1, 0)).getUTCDate(),
          href,
        })
        if (nearly.opened) nearlyUsedDispatched += 1
        else nearlyUsedSkippedExisting += 1
      }
      continue
    }

    const overBy = said(pricedUsd - capUsd)
    const denom = usedUsd > 0 ? usedUsd : 1
    const over = await reportCondition(db, 'over-budget', subject, {
      line: overBudgetSubject(r.display_name, overBy, now, atLeast),
      project: r.project_code,
      month,
      usedUsd,
      capUsd,
      overBy,
      ...(atLeast ? { atLeast: true } : {}),
      checkedAt: now.toISOString(),
      otelPct: (spend?.otelUsd ?? 0) / denom,
      anthroPct: (spend?.reconciledUsd ?? 0) / denom,
      href,
    })
    if (over.opened) alertsDispatched += 1
    else skippedExisting += 1
  }

  const cleared =
    (await clearUnseen(db, 'over-budget', runStarted)) + (await clearUnseen(db, 'budget-nearly-used', runStarted))

  // why(invariant): a person's base-allowance pass rides this hourly run (no worker of its own to install); it comes last so a failure there never holds back the project alerts above.
  const baseAllowance = await evaluateBaseAllowance(db, now)

  return {
    projectsScanned,
    alertsDispatched,
    skippedExisting,
    nearlyUsedDispatched,
    nearlyUsedSkippedExisting,
    cleared,
    baseAllowance,
    ...(incompleteSkipped ? { incompleteSkipped } : {}),
  }
}

interface OpenRow extends Record<string, unknown> {
  kind: 'over-budget' | 'budget-nearly-used'
  line: string | null
  since: string | null
}

const OLD_CLAIM = ' at the last hourly check'
export const NOT_JUDGED_TAIL = '; later checks could not judge it, because its month total is incomplete'

// why(invariant): the line is what the menus and emails show, so it says itself that later checks could not judge; an old line's claim about the last check is dropped.
export function unjudgedLine(line: string): string {
  if (line.endsWith(NOT_JUDGED_TAIL)) return line
  const base = line.endsWith(OLD_CLAIM) ? `${line.slice(0, -OLD_CLAIM.length)} at an hourly check` : line
  return `${base}${NOT_JUDGED_TAIL}`
}

// why(invariant): an open condition keeps the facts of the last check that could judge; notJudgedSince says from when checks could not. A judged check replaces the facts and the line.
async function keepUnjudged(db: PostgresJsDatabase<typeof schema>, subjectKey: string, subject: { key: string; projectId: string; regionId: string | null }, now: Date): Promise<void> {
  const open = await db.execute<OpenRow>(sql`
    SELECT kind, facts->>'line' AS line, facts->>'notJudgedSince' AS since
      FROM alert_condition
     WHERE kind IN ('over-budget', 'budget-nearly-used') AND subject_key = ${subjectKey} AND cleared_at IS NULL`)
  for (const o of open) {
    if (!o.line || (o.since && o.line.endsWith(NOT_JUDGED_TAIL))) {
      await db.execute(sql`UPDATE alert_condition SET last_seen_at = clock_timestamp() WHERE kind = ${o.kind} AND subject_key = ${subjectKey} AND cleared_at IS NULL`)
      continue
    }
    await reportCondition(db, o.kind, subject, { line: unjudgedLine(o.line), notJudgedSince: o.since ?? now.toISOString() }, { mergeFacts: true })
  }
}

export function overBudgetSubject(name: string, overBy: number, now: Date, atLeast = false): string {
  const usd = overBy.toLocaleString('en-US', { style: 'currency', currency: 'USD' })
  const amount = usd === '$0.00' ? (atLeast ? '' : 'less than $0.01') : `${atLeast ? 'at least ' : ''}${usd}`
  // why(invariant): the alert is a snapshot taken by one hourly check, named in the drawer (checkedAt); later checks may skip an incomplete total, so the line never claims the latest check.
  return `${name} was ${amount ? `${amount} ` : ''}over its ${utcMonthName(now)} budget at an hourly check`
}

function utcMonthName(now: Date): string {
  return new Intl.DateTimeFormat('en-US', { month: 'long', timeZone: 'UTC' }).format(now)
}

// why(invariant): only projects that already spent are scanned today; with the agent source on, a project whose only cost is an agent's run is scanned too, found through its link.
async function projectsWithAgentLinks(db: PostgresJsDatabase<typeof schema>, alreadyScanned: string[], monthStartDay: string): Promise<string[]> {
  if (!agentCostOn()) return alreadyScanned
  const rows = await db.execute<{ project_id: string }>(sql`SELECT DISTINCT project_id::text AS project_id FROM agent_project_link WHERE to_day IS NULL OR to_day >= ${monthStartDay}::date`)
  return [...new Set([...alreadyScanned, ...[...rows].map((r) => r.project_id)])]
}
