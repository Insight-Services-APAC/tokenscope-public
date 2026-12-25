import { createHash } from 'node:crypto'
import { PROJECT_NAME_MAX, cleanDisplayText } from '../../shared/schemas/display-text'
import type { PostgresJsDatabase } from 'drizzle-orm/postgres-js'
import type { ServerClock } from '../../shared/reports/clock'
import type { SuggestionsResponse, WorklistResponse } from '../../shared/schemas/worklist'
import { WORKLIST_BULK_MAX_ITEMS, WORKLIST_LIST_LIMIT } from '../../shared/schemas/worklist'
import { groupSuggested, suggestionLookup, type SuggestionGroup } from '../../shared/usage/suggestion-groups'
import { suggestionReason } from '../../shared/usage/project-suggestion'
import { UNPRICED_USAGE_NOTE } from '../../shared/usage/openai-surface'
import { COPILOT_SURFACE_LABELS, type CopilotSurface } from '../../shared/usage/copilot-surface'
import { loadUntaggedWorklist } from '../usage/untagged-worklist'
import { suggestProjects } from '../usage/project-suggestions'
import { applyWorklistBulk } from '../utils/worklist-bulk'
import { loadMyProjectCards } from '../usage/my-project-cards'
import { fileBudgetRequest, NOT_A_MEMBER_DETAIL } from '../projects/budget-requests'
import type { RlsIsolation } from '../db/rls'
import type * as schema from '../../drizzle/schema'

type Tx = PostgresJsDatabase<Record<string, unknown>>
export type InRls = <T>(fn: (tx: Tx) => Promise<T>, opts?: { isolationLevel?: RlsIsolation }) => Promise<T>

export const MCP_BULK_ACTOR = 'mcp-worklist-bulk'

// why(invariant): amounts add up in millionths of a dollar and round once, so many small items never round away to nothing.
const micros = (v: string | number) => Math.round(Number(v) * 1_000_000)
const usd = (m: number) => (m / 1_000_000).toFixed(2)

export interface UntaggedGroupWire {
  project_id: string
  project_code: string
  project_name: string
  sessions: number
  provider_days: number
  cost_usd: string
  reasons: string[]
  session_ids: string[]
  approval: string
}

export interface UntaggedSummaryWire {
  today: string
  settled_through: string
  waiting: number
  waiting_usd: string
  suggested: number
  groups: UntaggedGroupWire[]
  no_suggestion: { count: number; cost_usd: string; session_ids: string[]; provider_days: number; microsoft_sessions: number }
  more_waiting: boolean
  amounts_incomplete: boolean
  price_incomplete_session_ids?: string[]
  provider_day_surfaces?: { surface: CopilotSurface; label: string; provider_days: number; cost_usd: string }[]
  provider_day_surfaces_used?: { surface: CopilotSurface; label: string; provider_days: number }[]
}

// why(invariant): a group's approval names exactly the items shown, so accepting after the list moved tags nothing the person did not see.
export function groupApproval(g: Pick<SuggestionGroup, 'project' | 'sessions' | 'unaccounted'>): string {
  const ids = [g.project.project_id, ...[...g.sessions].sort(), '|', ...[...g.unaccounted].sort()].join('\n')
  return createHash('sha256').update(ids).digest('hex').slice(0, 16)
}

// why(invariant): the same worklist and the same suggestions Home reads, grouped by the same function, so the terminal offers exactly what Home offers.
export function summarizeUntagged(
  worklist: WorklistResponse,
  suggestions: SuggestionsResponse,
  clock: Pick<ServerClock, 'today' | 'settledThrough'>,
): UntaggedSummaryWire {
  const lookup = suggestionLookup(suggestions)
  const groups = groupSuggested(lookup, worklist.sessions, worklist.unaccounted)
  const costOf = new Map<string, number>([
    ...worklist.sessions.map((s) => [`s:${s.session_id}`, micros(s.cost_usd)] as const),
    ...worklist.unaccounted.map((d) => [`d:${d.id}`, micros(d.cost_usd)] as const),
  ])
  const m365 = worklist.m365_sessions ?? []
  const all = [...costOf.values()].reduce((a, b) => a + b, 0) + m365.reduce((a, m) => a + micros(m.cost_usd), 0)
  const inGroup = new Set<string>()
  let suggestedMicros = 0
  const wire = groups.map((g) => {
    const reasons = new Set<string>()
    for (const sid of g.sessions) {
      const s = worklist.sessions.find((x) => x.session_id === sid)!
      reasons.add(suggestionReason(lookup.session(s)!, 'device'))
      inGroup.add(`s:${sid}`)
    }
    for (const id of g.unaccounted) {
      const d = worklist.unaccounted.find((x) => x.id === id)!
      reasons.add(suggestionReason(lookup.day(d)!, 'tool-day'))
      inGroup.add(`d:${id}`)
    }
    const m = [...g.sessions.map((id) => costOf.get(`s:${id}`) ?? 0), ...g.unaccounted.map((id) => costOf.get(`d:${id}`) ?? 0)].reduce((a, b) => a + b, 0)
    suggestedMicros += m
    return {
      project_id: g.project.project_id,
      project_code: g.project.project_code,
      project_name: g.project.project_name,
      sessions: g.sessions.length,
      provider_days: g.unaccounted.length,
      cost_usd: usd(m),
      reasons: [...reasons],
      session_ids: [...g.sessions],
      approval: groupApproval(g),
    }
  })
  const unpriced = worklist.sessions.filter((s) => s.price_incomplete).map((s) => s.session_id)
  const waiting = worklist.sessions.length + worklist.unaccounted.length + m365.length
  const suggested = wire.reduce((a, g) => a + g.sessions + g.provider_days, 0)
  return {
    today: clock.today,
    settled_through: clock.settledThrough,
    waiting,
    waiting_usd: usd(all),
    suggested,
    groups: wire,
    no_suggestion: {
      count: waiting - suggested,
      cost_usd: usd(all - suggestedMicros),
      session_ids: worklist.sessions.filter((s) => !inGroup.has(`s:${s.session_id}`)).map((s) => s.session_id),
      provider_days: worklist.unaccounted.filter((d) => !inGroup.has(`d:${d.id}`)).length,
      microsoft_sessions: m365.length,
    },
    // why(invariant): each list stops at the same limit, so any one of them full means more may be waiting than is shown.
    more_waiting: [worklist.sessions, worklist.unaccounted, m365].some((l) => l.length >= WORKLIST_LIST_LIMIT),
    amounts_incomplete: unpriced.length > 0 || [...worklist.unaccounted, ...m365].some((x) => !!x.dollars_incomplete),
    ...(unpriced.length > 0 ? { price_incomplete_session_ids: unpriced } : {}),
    ...surfaceBreakdown(worklist),
  }
}

async function readWorklistAndSuggestions(inRls: InRls, teammateId: string, clock: ServerClock) {
  const nowIso = new Date(clock.now).toISOString()
  // why(invariant): one repeatable-read snapshot, as the suggestions route takes, so the list and its suggestions cannot disagree about a tag landing between the two reads.
  return inRls(
    async (tx) => ({
      worklist: await loadUntaggedWorklist(tx, teammateId, nowIso),
      suggestions: await suggestProjects(tx, teammateId, nowIso),
    }),
    { isolationLevel: 'repeatable read' },
  )
}

export async function listUntagged(inRls: InRls, teammateId: string, clock: ServerClock): Promise<UntaggedSummaryWire> {
  const { worklist, suggestions } = await readWorklistAndSuggestions(inRls, teammateId, clock)
  return summarizeUntagged(worklist, suggestions, clock)
}

export interface AcceptReportWire {
  today: string
  settled_through: string
  tagged: number
  skipped_decided: number
  kept_on_ended: number
  projects: { project_code: string; project_name: string; tagged: number; failed: string | null }[]
  changed: { project_id: string; project_code: string | null; detail: string }[]
  left: number
  more_waiting: boolean
}

function errorDetail(err: unknown): string | null {
  const e = err as { statusCode?: number; statusMessage?: string; data?: { detail?: string } }
  return e?.statusCode ? (e.data?.detail ?? e.statusMessage ?? 'Refused.') : null
}

export const LIST_CHANGED =
  'This group changed since it was listed (new items, or a suggestion moved), so nothing in it was tagged. List again and ask the person before accepting.'

// why(invariant): accepts through the bulk writer Home uses, in chunks of at most the bulk limit, only on items still undecided and only for groups unchanged since the person saw them.
export async function acceptSuggestions(
  inRls: InRls,
  teammateId: string,
  clock: ServerClock,
  approvals: readonly { project_id: string; approval: string }[],
): Promise<AcceptReportWire> {
  const { worklist, suggestions } = await readWorklistAndSuggestions(inRls, teammateId, clock)
  const now = new Map(groupSuggested(suggestionLookup(suggestions), worklist.sessions, worklist.unaccounted).map((g) => [g.project.project_id, g]))
  const groups: SuggestionGroup[] = []
  const changed: AcceptReportWire['changed'] = []
  const seen = new Set<string>()
  for (const a of approvals) {
    // why(invariant): a group named twice is accepted once, so its items are never counted both tagged and already decided.
    if (seen.has(a.project_id)) continue
    seen.add(a.project_id)
    const g = now.get(a.project_id)
    if (g && groupApproval(g) === a.approval) groups.push(g)
    else changed.push({ project_id: a.project_id, project_code: g?.project.project_code ?? null, detail: LIST_CHANGED })
  }
  const report: AcceptReportWire['projects'] = []
  let tagged = 0
  let skipped = 0
  let kept = 0
  for (const g of groups) {
    const items = [...g.sessions.map((s) => ({ s })), ...g.unaccounted.map((d) => ({ d }))]
    let done = 0
    let failed: string | null = null
    for (let i = 0; i < items.length && !failed; i += WORKLIST_BULK_MAX_ITEMS) {
      const chunk = items.slice(i, i + WORKLIST_BULK_MAX_ITEMS)
      try {
        const res = await inRls((tx) =>
          applyWorklistBulk(
            tx,
            teammateId,
            {
              action: 'tag',
              sessions: chunk.flatMap((x) => ('s' in x ? [x.s] : [])),
              unaccounted: chunk.flatMap((x) => ('d' in x ? [x.d] : [])),
              m365_sessions: [],
              project_id: g.project.project_id,
              only_undecided: true,
            },
            { actorSystem: MCP_BULK_ACTOR },
          ),
        )
        done += res.total
        skipped += res.skipped_decided ?? 0
        kept += res.kept_on_ended
      } catch (err) {
        const detail = errorDetail(err)
        if (detail === null) throw err
        failed = detail
      }
    }
    tagged += done
    report.push({ project_code: g.project.project_code, project_name: g.project.project_name, tagged: done, failed })
  }
  const m365 = worklist.m365_sessions ?? []
  const waiting = worklist.sessions.length + worklist.unaccounted.length + m365.length
  return {
    today: clock.today,
    settled_through: clock.settledThrough,
    tagged,
    skipped_decided: skipped,
    kept_on_ended: kept,
    projects: report,
    changed,
    left: Math.max(0, waiting - tagged - skipped),
    more_waiting: [worklist.sessions, worklist.unaccounted, m365].some((l) => l.length >= WORKLIST_LIST_LIMIT),
  }
}

export const NOT_A_MEMBER = NOT_A_MEMBER_DETAIL

export type BudgetAsk =
  | { kind: 'refused'; detail: string }
  | {
      kind: 'context'
      today: string
      settled_through: string
      project: {
        id: string
        code: string
        display_name: string
        month_to_date_usd: string
        budget_usd: string
        projected_exhaustion_date: string | null
        ended: boolean
        amounts_incomplete?: string
      }
    }
  | { kind: 'filed'; request: { id: string; project_code: string; amount_usd: string; status: string; created_at: string } }

// why(invariant): the project is found among the caller's own current projects, so a code that is not theirs gets the page's member refusal and never says whether the project exists.
export async function askForBudget(
  inRls: InRls,
  args: { teammateId: string; clock: ServerClock; project: string; amountUsd?: string; reason?: string },
): Promise<BudgetAsk> {
  const { clock } = args
  const cards = await inRls((tx) => loadMyProjectCards(tx, { teammateId: args.teammateId, clock, period: 'current' }), {
    isolationLevel: 'repeatable read',
  })
  const key = args.project.trim().toLowerCase()
  const card = cards.projects.find((p) => p.id === key || p.code.toLowerCase() === key)
  if (!card) return { kind: 'refused', detail: NOT_A_MEMBER }
  if (args.amountUsd === undefined || args.reason === undefined) {
    return {
      kind: 'context',
      today: clock.today,
      settled_through: clock.settledThrough,
      project: {
        id: card.id,
        code: card.code,
        display_name: cleanDisplayText(card.display_name, PROJECT_NAME_MAX),
        month_to_date_usd: card.mtd_cost_usd,
        budget_usd: card.allocation_usd,
        projected_exhaustion_date: card.projected_exhaustion_date,
        ended: card.ended,
        ...(card.dollars_incomplete || card.lower_bound ? { amounts_incomplete: card.dollars_incomplete ?? UNPRICED_USAGE_NOTE } : {}),
      },
    }
  }
  try {
    const row = await inRls((tx) =>
      // why(invariant): the MCP server holds its database untyped; the transaction is the same one the page's route gets, so only the static type is restored here.
      fileBudgetRequest(tx as unknown as PostgresJsDatabase<typeof schema>, {
        projectId: card.id,
        requesterId: args.teammateId,
        amountUsd: args.amountUsd!,
        reason: args.reason!,
        at: clock.now,
        ipAddress: null,
        userAgent: 'tokenscope-mcp',
      }),
    )
    return {
      kind: 'filed',
      request: { id: row.id, project_code: card.code, amount_usd: row.amount_usd, status: row.status, created_at: row.created_at },
    }
  } catch (err) {
    const detail = errorDetail(err)
    if (detail === null) throw err
    return { kind: 'refused', detail }
  }
}

// why(provider): a classic-PAT provider day is one priced row per surface, so the list counts and prices them by surface; an App-mode day prices the person, not the surface, so it is only counted under each surface it used, never given a figure per surface.
export function surfaceBreakdown(worklist: Pick<WorklistResponse, 'unaccounted'>): Pick<UntaggedSummaryWire, 'provider_day_surfaces' | 'provider_day_surfaces_used'> {
  const by = new Map<CopilotSurface, { n: number; m: number }>()
  const used = new Map<CopilotSurface, number>()
  for (const d of worklist.unaccounted) {
    if (d.surfaces_used) {
      for (const s of d.surfaces_used) used.set(s, (used.get(s) ?? 0) + 1)
      continue
    }
    if (!d.surface) continue
    const cur = by.get(d.surface) ?? { n: 0, m: 0 }
    by.set(d.surface, { n: cur.n + 1, m: cur.m + micros(d.cost_usd) })
  }
  return {
    ...(by.size > 0
      ? { provider_day_surfaces: [...by].map(([surface, v]) => ({ surface, label: COPILOT_SURFACE_LABELS[surface], provider_days: v.n, cost_usd: usd(v.m) })) }
      : {}),
    ...(used.size > 0
      ? { provider_day_surfaces_used: [...used].map(([surface, n]) => ({ surface, label: COPILOT_SURFACE_LABELS[surface], provider_days: n })) }
      : {}),
  }
}
