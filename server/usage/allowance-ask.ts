import { sql, type SQL } from 'drizzle-orm'
import type { PostgresJsDatabase } from 'drizzle-orm/postgres-js'
import type { AllowanceAsk, AllowanceStep } from '../../shared/usage/allowance-ask'
import { AI_TOOL_CLASSES, aiToolClassOf, type AiToolClass } from '../../shared/usage/me-ai-budget'
import { codexLowerBoundUsd } from '../../shared/usage/openai-surface'
import { COPILOT_SURFACE_VIEW_TOOLS } from '../../shared/usage/github-surface'
import { capabilityOf, sourcesOfTool } from '../../shared/usage/provider-capabilities'
import { INFERRED_WORK_SOURCES } from '../../shared/work/report'
import { activeProjectPredicate } from '../db/project-predicates'
import { previewSwitches } from '../db/preview-features'
import { detectionOrgOn, detectionSwitchOf, detectionSwitchRowsSql, type DetectionSwitchRow } from '../work/settings'

type Tx = PostgresJsDatabase<Record<string, unknown>>

export interface AllowanceFactsRow extends Record<string, unknown> {
  covered?: boolean
  on_project?: boolean
  copilot_default?: boolean
  placing_switch?: DetectionSwitchRow[]
}

export interface SummaryRow extends AllowanceFactsRow {
  activity: string | null
  // why(invariant): true for a session whose activity was set by detection or an assistant and never by the person.
  automatic?: boolean
  kind: 'session' | 'day' | 'provider'
  dismissed: boolean
  frozen: boolean
  tool: string | null
  cost_usd: string
}

export interface OpenSpend {
  teammateId: string
  byTool: { tool: string; usd: number }[]
  onProject: boolean
  // why(invariant): the open money a step can move: an item waiting in the worklist, a Copilot day a default Copilot project would place, and work done in a repo.
  inWorklist: boolean
  copilotDefaultHelps: boolean
  fromRepos: boolean
}

// why(invariant): a stretch that names no activity says nothing, a person's or an orchestrator's stretch is a choice, an activity tagged on the whole session is the person's own, and so is the folder's default activity, which stays on the rows from before the first stretch with no work source; so only a session where every named activity was inferred is automatic. The rows are read from the month before the asked one, so a session that ran over a month's start keeps its answer without a read of every partition.
export function automaticActivitySql(teammateId: string, conv: SQL, monthStartIso: string): SQL {
  return sql`(
    COALESCE((SELECT bool_and(ws.source = ANY(${sql.param([...INFERRED_WORK_SOURCES])}::text[]))
                FROM work_stretch ws
               WHERE ws.claude_session_id = ${conv} AND ws.teammate_id = ${teammateId}::uuid
                 AND ws.activity IS NOT NULL), FALSE)
    AND NOT EXISTS (SELECT 1 FROM session_assignment own
                     WHERE own.claude_session_id = ${conv} AND own.teammate_id = ${teammateId}::uuid
                       AND COALESCE(own.activity, '') <> '')
    AND NOT EXISTS (SELECT 1 FROM attribution_record ar
                     WHERE ar.claude_session_id = ${conv} AND ar.teammate_id = ${teammateId}::uuid
                       AND ar.ts_event >= ${monthStartIso}::timestamptz - interval '1 month'
                       AND COALESCE(ar.activity, '') <> '' AND ar.work_source IS NULL))`
}

// why(rbac): every read here is keyed on the one person's id in the SQL, never left to RLS.
export function allowanceFactsSql(teammateId: string, at: string): SQL {
  const memberNow = (project: SQL) => sql`EXISTS (
    SELECT 1 FROM project_assignment pa
      JOIN project p ON p.id = pa.project_id
     WHERE pa.teammate_id = ${teammateId}::uuid
       AND ${project}
       AND pa.effective @> ${at}::timestamptz
       AND ${activeProjectPredicate('p', at)})`
  return sql`
    SELECT ${memberNow(sql`TRUE`)} AS on_project,
           ${memberNow(sql`pa.project_id = (SELECT d.project_id FROM copilot_default_project d WHERE d.teammate_id = ${teammateId}::uuid)`)} AS copilot_default,
           (SELECT COALESCE(jsonb_agg(to_jsonb(sw)), '[]'::jsonb) FROM (${detectionSwitchRowsSql(teammateId)}) sw) AS placing_switch`
}

// why(invariant): open is what still needs the person's answer: an item the person left off a project or gave an activity is answered, an activity set automatically is not an answer, money left on an ended project can't be changed by anyone, and a tool a rule covers today is answered for the whole month, the days before the rule included. Money with no session behind it stays open until a rule covers its tool.
export function openSpendOf(teammateId: string, rows: readonly SummaryRow[], askAt: string): OpenSpend {
  const facts = rows[0]
  const { switchValue, onFromSeconds } = detectionSwitchOf(facts?.placing_switch ?? [])
  const onProject = facts?.on_project === true
  // why(invariant): Copilot days are placed on a person's default project only while auto-classification is on for their region; a Copilot session is never placed by it.
  const defaultPlaces = detectionOrgOn(switchValue, onFromSeconds, new Date(askAt))
  const byTool = new Map<string, number>()
  let inWorklist = false
  let copilotDefaultHelps = false
  let fromRepos = false
  for (const r of rows) {
    const named = (r.activity ?? '') !== ''
    const answered = r.kind !== 'provider' && (r.frozen || r.dismissed || (named && r.automatic !== true))
    const tool = r.tool ?? ''
    if (answered || r.covered === true) continue
    const placeable = defaultPlaces && r.kind === 'day' && COPILOT_SURFACE_VIEW_TOOLS.includes(tool)
    if (placeable && facts?.copilot_default === true) continue
    const usd = Number(r.cost_usd)
    byTool.set(tool, (byTool.get(tool) ?? 0) + usd)
    if (!(usd > 0)) continue
    if (r.kind !== 'provider' && !named) inWorklist = true
    if (placeable && onProject) copilotDefaultHelps = true
    if (sourcesOfTool(tool).some((k) => capabilityOf(k).work === 'coding')) fromRepos = true
  }
  return {
    teammateId,
    byTool: [...byTool].map(([tool, usd]) => ({ tool, usd })),
    onProject,
    inWorklist,
    copilotDefaultHelps,
    fromRepos,
  }
}

const cents = (usd: number) => Math.round(usd * 100)
const money = (usd: number) => Math.max(0, usd).toFixed(2)

// why(invariant): a step is named only when doing it helps. A default project, a default Copilot project and a repo's tag all need a project the person is on; a manager can assign anyone. Being added to a project places nothing by itself, so it is named only when it opens one of the others.
function stepsFor(open: OpenSpend, aiBudgetOn: boolean): AllowanceStep[] {
  const steps: AllowanceStep[] = []
  if (aiBudgetOn) steps.push(...(open.onProject ? ['default-project', 'ask-assignment'] as const : ['ask-assignment'] as const))
  else if (open.copilotDefaultHelps) steps.push('copilot-default')
  if (open.onProject) {
    if (open.fromRepos) steps.push('bind-repo')
  } else if (aiBudgetOn || open.fromRepos || open.inWorklist) steps.push('ask-to-be-added')
  if (open.inWorklist) steps.push('tag-items')
  return steps
}

export function buildAllowanceAsk(args: {
  month: string
  allowanceUsd: number
  totalUsd: string
  open: OpenSpend
  aiBudgetOn: boolean
  unpriced?: boolean
}): AllowanceAsk {
  const byClass = new Map<AiToolClass, number>()
  for (const { tool, usd } of args.open.byTool) {
    const cls = aiToolClassOf(tool)
    byClass.set(cls, (byClass.get(cls) ?? 0) + usd)
  }
  const tools = AI_TOOL_CLASSES.map((tool) => ({ tool, usd: byClass.get(tool) ?? 0 }))
    .filter((t) => cents(t.usd) > 0)
    .sort((a, b) => b.usd - a.usd)
  const allowance = money(args.allowanceUsd)
  const exact = args.open.byTool.reduce((a, t) => a + t.usd, 0)
  // why(invariant): with some of it unpriced the ask says "at least", so its amount is rounded down like the one beside it.
  const openUsd = money(args.unpriced ? codexLowerBoundUsd(exact) : exact)
  // why(invariant): a person is asked only when something they can do would help; otherwise the amount shows and nobody is told to act on it.
  const over = cents(Number(allowance)) > 0 && cents(Number(openUsd)) > cents(Number(allowance))
  const steps = over ? stepsFor(args.open, args.aiBudgetOn) : []
  return {
    month: args.month,
    allowance_usd: allowance,
    total_usd: args.totalUsd,
    open_usd: openUsd,
    asked: steps.length > 0,
    tools: tools.map((t) => ({ tool: t.tool, open_usd: money(t.usd) })),
    steps,
  }
}

// why(invariant): the one answer to "is this person asked to place their spend", used by the inbox item, Home and My usage; it takes the open spend from the summary the caller already read.
export async function readAllowanceAsk(
  tx: Tx,
  teammateId: string,
  args: { month: string; allowanceUsd: number; totalUsd: string; open: OpenSpend | null; unpriced?: boolean },
): Promise<AllowanceAsk> {
  // why(invariant): a summary read without its open spend must fail loudly, as an empty one would tell the person there is nothing to do.
  if (args.open === null) throw new Error('allowance ask: the summary was read without its open spend')
  // why(rbac): a person is only ever answered from their own spend.
  if (args.open.teammateId !== teammateId) throw new Error('allowance ask: the open spend belongs to someone else')
  const switches = await previewSwitches(tx)
  return buildAllowanceAsk({ ...args, open: args.open, aiBudgetOn: switches['ai-budget'] })
}

// why(invariant): Home, My usage and the assistant's my_usage tool ask the same question of the same read.
export function allowanceAskForUsage(
  tx: Tx,
  teammateId: string,
  read: { usage: { month_to_date: string; base_allowance_usd: string; unallocated: { total_cost_usd: string; at_least_usd?: string } }; openSpend: OpenSpend | null },
): Promise<AllowanceAsk> {
  return readAllowanceAsk(tx, teammateId, {
    month: read.usage.month_to_date,
    allowanceUsd: Number(read.usage.base_allowance_usd),
    totalUsd: read.usage.unallocated.total_cost_usd,
    open: read.openSpend,
    unpriced: read.usage.unallocated.at_least_usd !== undefined,
  })
}
