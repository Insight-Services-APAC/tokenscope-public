import { createError } from 'h3'
import { sql } from 'drizzle-orm'
import { isProjectAdmin } from '../auth/project-authority'
import { conversationKeyExpr } from '../db/conversation-key'
import { findProjectForAdmin, requireProjectMembership, type MemberProject } from '../usage/consumption'
import {
  ONE_PROJECT_PAGE,
  completeOneProjectSpend,
  completeProjectPeople,
  type SpendWindow,
} from '../usage/complete-spend'
import { resolveProjectOwnGate } from '../usage/rollup-gate'
import { archivedThroughOnce, leavesOutUnpriced, spendByActivity, spendModelMix, toKindRows, toModelRows, type SpendQuery } from '../usage/spend'
import { fetchUntaggedPressure } from '../usage/project-detail'
import { timePhase } from '../observability/request-timing'
import { loadProjectOutlook, type OutlookClock } from './outlook-load'
import { isCreditPriced } from '../../shared/usage/provider-capabilities'
import { csvEscape } from '../utils/csv-escape'
import { shiftUtcDay } from '../../shared/reports/clock'
import { OUTLOOK_NO_KIND_LABEL, type ProjectOutlookResponse } from '../../shared/schemas/project-outlook'
import { formatMonthWords } from '../../shared/format/month-words'
import { atLeastWords, incompleteUnknownSentence, unknownSpendSentence, usdWords } from './outlook'
import { isSpendFloor } from '../../shared/projects/spend-floor'
import { UNPRICED_USAGE_NOTE, codexLowerBoundUsd } from '../../shared/usage/openai-surface'
import type { StatementRange } from './statement-range'
import { modelDisplay } from '../../shared/format/model-display'
import { BILLED_NO_MODEL_KEY, PROVIDER_USAGE_MODEL_KEY, UNATTRIBUTED_MODEL_KEY } from '../../shared/reports/model-attribution'
import { CLOSE_OUT_CSV_HEADER, type ProjectCloseOutResponse, type RowAmount } from '../../shared/schemas/project-close-out'
import type { batchedReads } from '../db/batched-reads'
import type { Session } from '../utils/auth'

type Reads = ReturnType<typeof batchedReads>

const DAY_MS = 86_400_000
const money = (n: number): string => n.toFixed(2)

// why(invariant): a row says for itself what its amount leaves out: with a price missing it is a floor, rounded down, and one that cost something but under a cent is not free.
const rowAmount = (usd: number, unpriced: boolean, shown = money(usd)): RowAmount =>
  unpriced
    ? { cost_usd: money(codexLowerBoundUsd(usd)), lower_bound: true }
    : { cost_usd: shown, ...(usd > 0 && Number(shown) === 0 ? { under_cent: true as const } : {}) }
const dayWords = (day: string): string =>
  formatMonthWords('en-US', { month: 'short', day: 'numeric', year: 'numeric', timeZone: 'UTC' }, new Date(`${day}T00:00:00Z`))

// why(rbac): the same door as the outlook: a current member, a unit owner or an admin of the project's region; anyone else cannot tell the project exists. Whether people are named is decided later, from `access`.
export async function requireStatementProject(tx: Reads, session: Pick<Session, 'teammateId' | 'role' | 'regionId'>, code: string): Promise<MemberProject> {
  let project = await requireProjectMembership(tx, session.teammateId, code)
  if (!project) {
    const asAdmin = await findProjectForAdmin(tx, code)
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

export async function requireCloseOutProject(tx: Reads, session: Pick<Session, 'teammateId' | 'role' | 'regionId'>, code: string): Promise<MemberProject> {
  const project = await requireStatementProject(tx, session, code)
  if (!project.ended || !project.end_date) {
    throw createError({ statusCode: 409, statusMessage: 'This project has not ended, so it has no close-out.' })
  }
  return project
}

// why(invariant): the only session-level rows are attribution_record's rows of every tool tagged to the project; the resolved spend (defaults, assignments, provider days, Microsoft 365) is day-grain with no session to count, so the figure is labelled for what it counts and leaves out sessions the quarantine holds back.
async function countSessions(tx: Reads, projectId: string, window: SpendWindow): Promise<number> {
  const [row] = [
    ...(await tx.execute<{ n: string }>(sql`
      SELECT COUNT(DISTINCT ${conversationKeyExpr('ar')})::text AS n
        FROM attribution_record ar
       WHERE ar.project_id = ${projectId}::uuid
         AND ar.ts_event >= ${window.startIso}::timestamptz
         AND ar.ts_event <  ${window.endIso}::timestamptz
         AND NOT EXISTS (
           SELECT 1 FROM session_quarantine sq
            WHERE sq.teammate_id = ar.teammate_id
              AND sq.conversation_id = ${conversationKeyExpr('ar')}
              AND sq.resolved_at IS NULL
         )`)),
  ]
  return Number(row?.n ?? 0)
}

export async function loadCloseOut(tx: Reads, project: MemberProject, clock: OutlookClock): Promise<ProjectCloseOutResponse> {
  // why(invariant): the life of the project is the outlook's own frame (earlier of creation and first spend, to the end date), so the close-out and the outlook state the same span.
  const outlook = await timePhase('mco-outlook', () => loadProjectOutlook(tx, project, clock, null))
  return statementOver(tx, project, clock, outlook, outlook.sentence)
}

// why(invariant): the statement of a running project is the close-out's own reader run over the chosen dates, so for one range the two cannot disagree.
export async function loadStatement(tx: Reads, project: MemberProject, clock: OutlookClock, range: StatementRange): Promise<ProjectCloseOutResponse> {
  const outlook = await timePhase('mco-outlook', () => loadProjectOutlook(tx, project, clock, null, { from: range.from, to: range.to }))
  const name = project.display_name || project.code
  const span = `from ${dayWords(range.from)} to ${dayWords(range.to)}`
  const spent = outlook.lower_bound ? atLeastWords(Number(outlook.used_usd)) : usdWords(Number(outlook.used_usd))
  const sentence = outlook.dollars_incomplete
    ? Number(outlook.used_usd) === 0 ? incompleteUnknownSentence(name, span, 'no budget status is shown') : `${name} spent at least ${usdWords(Number(outlook.used_usd))} ${span}. The total is incomplete, so no budget status is shown.`
    : outlook.lower_bound && Number(outlook.used_usd) === 0
      ? unknownSpendSentence(name, span, Number(outlook.budget_usd ?? 0))
      : outlook.budget_usd && outlook.used_pct !== null
        ? `${name} spent ${spent} ${span}, ${outlook.lower_bound ? 'at least ' : ''}${outlook.used_pct}% of the ${usdWords(Number(outlook.budget_usd))} AI budget for the months these dates touch.`
        : `${name} spent ${spent} ${span}. No AI budget is set for the months these dates touch.`
  const out = await statementOver(tx, project, clock, outlook, sentence)
  return { ...out, window: { ...out.window, settled_through: range.settledThrough, left_out_day: range.leftOutDay } }
}

async function statementOver(tx: Reads, project: MemberProject, clock: OutlookClock, outlook: ProjectOutlookResponse, sentence: string): Promise<ProjectCloseOutResponse> {
  const { from, to } = outlook.frame
  const window: SpendWindow = { startIso: `${from}T00:00:00.000Z`, endIso: `${shiftUtcDay(to, 1)}T00:00:00.000Z` }
  const own = await timePhase('mco-gate', () => resolveProjectOwnGate(tx, clock.now, project.id, [window.startIso]))
  const page = { ...ONE_PROJECT_PAGE, own }
  const spendQuery: SpendQuery = { scope: { projectIds: [project.id], read: page }, window, clock, archivedThrough: archivedThroughOnce(tx) }
  const [spend, kinds, modelRows, people, untagged, sessions] = await Promise.all([
    timePhase('mco-spend', () => completeOneProjectSpend(tx, project.id, window, page)),
    timePhase('mco-kinds', async () => toKindRows((await spendByActivity(tx, spendQuery)).rows)),
    timePhase('mco-models', async () => (await spendModelMix(tx, spendQuery)).rows),
    timePhase('mco-people', () => completeProjectPeople(tx, project.id, window, page)),
    timePhase('mco-untagged', () => fetchUntaggedPressure(tx, project.id, window)),
    timePhase('mco-sessions', () => countSessions(tx, project.id, window)),
  ])
  // why(invariant): a model's row counts tokens and records with no price itself; credits with no price are known only for the project, so every row of a source billed by credits is then a floor.
  const creditsUnpriced = (spend.m365?.unpricedCredits ?? 0) > 0
  // why(invariant): the outlook drops its own flag when an agent's cost is missing too, so the people's part is asked of the people's read.
  const peopleFloor = outlook.lower_bound === true || spend.unpricedLeftOut === true || creditsUnpriced
  const models = toModelRows(modelRows).map((m, i) => {
    const r = modelRows[i]!
    return { ...m, ...rowAmount(r.usd, leavesOutUnpriced(r) || (creditsUnpriced && r.sources.some(isCreditPriced)), m.cost_usd) }
  })
  const named = project.access === 'member'
  const memberTotal = people.members.reduce((a, m) => a + m.costUsd, 0) + spend.assignedUsd
  const assignedUnpriced = people.assigned.some((a) => a.unpriced)
  // why(invariant): a share of a sum that leaves something out is not a share, so none is stated.
  const wholeSum = !assignedUnpriced && !people.members.some((m) => m.unpriced)
  const assigned = rowAmount(spend.assignedUsd, assignedUnpriced)
  const agentRun = outlook.parts?.find((p) => p.part === 'run')
  return {
    project: {
      id: project.id,
      code: project.code,
      display_name: project.display_name,
      type: project.type,
      wbs_code: project.wbs_code,
      end_date: project.end_date ? project.end_date.slice(0, 10) : null,
    },
    window: { from, to, days: Math.round((Date.parse(window.endIso) - Date.parse(window.startIso)) / DAY_MS), last_spend_day: outlook.frame.last_spend_day ?? null },
    spend: {
      total_usd: outlook.used_usd,
      people_usd: money(peopleFloor ? codexLowerBoundUsd(spend.costUsd) : spend.costUsd),
      ...(peopleFloor ? { people_lower_bound: true as const } : {}),
      agent_run_usd: agentRun?.cost_usd ?? '0.00',
      ...(agentRun?.lower_bound ? { agent_run_lower_bound: true as const } : {}),
      ...(agentRun?.under_cent ? { agent_run_under_cent: true as const } : {}),
      tokens: spend.tokens,
      budget_usd: outlook.budget_usd,
      used_pct: outlook.used_pct,
      sentence,
      ...(outlook.dollars_incomplete ? { dollars_incomplete: outlook.dollars_incomplete } : {}),
      ...(outlook.lower_bound ? { lower_bound: true as const } : {}),
    },
    people: { contributors: people.members.length, assigned_people: spend.assignedPeople, sessions },
    untagged,
    by_kind: kinds.map((k) => ({ activity: k.activity, label: k.activity ?? OUTLOOK_NO_KIND_LABEL, ...rowAmount(k.costUsd, k.unpriced === true), tokens: k.tokens })),
    by_model: models,
    members: named
      ? people.members.map((m) => ({
          display_name: m.displayName,
          email: m.email,
          ...rowAmount(m.costUsd, m.unpriced === true),
          tokens: m.tokens,
          active_days: m.activeDays,
          share_pct: !wholeSum ? null : memberTotal > 0 ? Number(((m.costUsd / memberTotal) * 100).toFixed(1)) : 0,
        }))
      : [],
    assigned_usd: assigned.cost_usd,
    ...(assigned.lower_bound ? { assigned_lower_bound: true as const } : {}),
    ...(assigned.under_cent ? { assigned_under_cent: true as const } : {}),
    viewer: { names_visible: named },
  }
}

const NO_MODEL_KEYS: ReadonlySet<string> = new Set([UNATTRIBUTED_MODEL_KEY, PROVIDER_USAGE_MODEL_KEY, BILLED_NO_MODEL_KEY])

function modelIdCell(m: ProjectCloseOutResponse['by_model'][number]): string {
  return m.gap_reason !== null || NO_MODEL_KEYS.has(m.key) ? '' : m.label
}

export function closeOutCsv(c: ProjectCloseOutResponse): string {
  const line = (cells: (string | number)[]): string => [...cells, ...Array(Math.max(0, 8 - cells.length)).fill('')].map((v) => csvEscape(String(v))).join(',')
  // why(invariant): a lower bound of $0.00 is not a figure, so the cell stays empty and the note under it says why.
  const known = (usd: string, floor = isSpendFloor(c.spend)): string => (floor && Number(usd) === 0 ? '' : usd)
  const cost = (r: RowAmount): string => known(r.cost_usd, r.lower_bound === true)
  const showAssigned = Number(c.assigned_usd) > 0 || c.assigned_lower_bound || c.assigned_under_cent
  const flagged = (flag: 'lower_bound' | 'under_cent'): string[] => [
    ...(flag === 'lower_bound' && c.spend.people_lower_bound ? ['People spend'] : []),
    ...(c.spend[`agent_run_${flag}`] ? ['Agent run cost'] : []),
    ...c.by_kind.filter((k) => k[flag]).map((k) => `kind ${k.label}`),
    ...c.by_model.filter((m) => m[flag]).map((m) => `model ${modelDisplay(m.label).label}`),
    ...c.members.filter((m) => m[flag]).map((m) => `member ${m.display_name ?? m.email}`),
    ...(c[`assigned_${flag}`] ? ['Assigned usage'] : []),
  ]
  const floors = flagged('lower_bound')
  const underCent = flagged('under_cent')
  const noShares = c.members.some((m) => m.share_pct === null)
  const rows: string[] = [
    CLOSE_OUT_CSV_HEADER,
    line(['project', c.project.display_name, '', '', '', '', '']),
    line(['project', `Code ${c.project.code}`, '', '', '', '', '']),
    line(['project', `Type ${c.project.type}`, '', '', '', '', '']),
    line(['project', `WBS code ${c.project.wbs_code ?? ''}`, '', '', '', '', '']),
    line(['project', `Dates ${c.window.from} to ${c.window.to}`, '', '', '', '', c.window.days]),
    ...(c.window.left_out_day ? [line(['summary', `Settled days only: ${c.window.left_out_day} is still filling and is left out`, '', '', '', '', ''])] : []),
    line(['summary', 'Total spend', '', known(c.spend.total_usd), c.spend.tokens, '', '']),
    line(['summary', 'People spend', '', known(c.spend.people_usd, c.spend.people_lower_bound === true), '', '', '']),
    line(['summary', 'Agent run cost', '', known(c.spend.agent_run_usd, c.spend.agent_run_lower_bound === true), '', '', '']),
    line(['summary', 'Budget', '', c.spend.budget_usd ?? '', '', c.spend.used_pct ?? '', '']),
    ...(c.spend.dollars_incomplete ? [line(['summary', c.spend.dollars_incomplete, '', '', '', '', ''])] : []),
    ...(c.spend.lower_bound ? [line(['summary', `Total spend is ${known(c.spend.total_usd) === '' ? 'not known yet' : 'a lower bound'}: ${UNPRICED_USAGE_NOTE}`, '', '', '', '', ''])] : []),
    ...(floors.length > 0 ? [line(['summary', `Lower bounds, or empty when nothing is known (${UNPRICED_USAGE_NOTE}): ${floors.join('; ')}`, '', '', '', '', ''])] : []),
    ...(underCent.length > 0 ? [line(['summary', `Under one cent, shown as 0.00: ${underCent.join('; ')}`, '', '', '', '', ''])] : []),
    ...(noShares ? [line(['summary', 'No shares are given, because some usage has no price', '', '', '', '', ''])] : []),
    line(['summary', 'People with their own usage', '', '', '', '', c.people.contributors]),
    line(['summary', 'People whose usage an assignment placed', '', '', '', '', c.people.assigned_people]),
    line(['summary', 'Sessions tagged to the project, all tools', '', '', '', '', c.people.sessions]),
    line(['untagged', 'Members session usage in these dates on no project (not provider-reported days or Microsoft 365)', '', c.untagged.cost_usd, c.untagged.tokens, '', c.untagged.conversations]),
    ...c.by_kind.map((k) => line(['kind', k.label, '', cost(k), k.tokens, '', ''])),
    ...c.by_model.map((m) => line(['model', modelDisplay(m.label).label, '', cost(m), m.tokens, '', '', modelIdCell(m)])),
    ...c.members.map((m) => line(['member', m.display_name ?? m.email, m.email, cost(m), m.tokens, m.share_pct ?? '', m.active_days])),
    ...(showAssigned ? [line(['assigned', 'Assigned usage', '', known(c.assigned_usd, c.assigned_lower_bound === true), '', '', c.people.assigned_people])] : []),
  ]
  return rows.join('\n') + '\n'
}
