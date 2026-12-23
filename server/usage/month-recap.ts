import { sql } from 'drizzle-orm'
import type { PostgresJsDatabase } from 'drizzle-orm/postgres-js'
import { resolveReportWindow } from '../reporting/params'
import { monthRangeUtc } from '../utils/period'
import { resolveClosedWindowGates, resolveRollupCoverage } from './rollup-gate'
import { teammateWindowDaily, teammateWindowProjects } from './me-usage-window'
import { fetchInsightCellsFromWindow } from './consumption'
import { detectFindings, fetchCatalog, outputCohortFor, fetchRateLines, fetchSignalCells, resolveTier, type CatalogEntry, type Finding, type InsightCell } from './insights'
import { habitTrend, reviewTone, type HabitId, type ReviewHabit, type ReviewTone } from '../../shared/usage/month-review'
import { codexLowerBoundUsd } from '../../shared/usage/openai-surface'
import { shiftUtcDay, utcDayOfMonth, utcMonthOf, type ServerClock } from '../../shared/reports/clock'

type Tx = PostgresJsDatabase<Record<string, unknown>>

export const RECAP_FINDING_ID = 'month-recap'
export const RECAP_SEEN_ID = 'month-recap-seen'
export const THIN_MONTH_ACTIVE_DAYS = 5
export const UNTAGGED_NUDGE_SHARE = 0.1
export const MAX_EXPERIMENTS = 3
export const RECAP_LAST_DAY = 7

// why(invariant): the recapped month is the UTC month before the server's today, never read from the browser or SQL now(), so every device and the dismissal agree on it.
export function recapMonthFor(today: string): { month: string; open: boolean } {
  const month = utcMonthOf(shiftUtcDay(`${utcMonthOf(today)}-01`, -1))
  return { month, open: utcDayOfMonth(today) <= RECAP_LAST_DAY }
}

export function previousMonthWindow(month: string): { startIso: string; endIso: string } {
  const r = monthRangeUtc(utcMonthOf(shiftUtcDay(`${month}-01`, -1)))
  return { startIso: r.startIso, endIso: r.endIso }
}

export interface RecapExperiment {
  id: string
  text: string
  href: string
  savings_usd: string | null
}

export type MonthRecap =
  | { show: false; month: string; reason: 'outside-window' | 'dismissed' | 'no-usage' }
  | {
      show: true
      month: string
      previous_month: string
      first_view: boolean
      total_usd: string
      previous_total_usd: string | null
      change_pct: number | null
      thin: boolean
      habits: ReviewHabit[]
      tone: ReviewTone
      sentence: string
      experiments: RecapExperiment[]
    }

const usdWords = (n: number) => n.toLocaleString('en-US', { style: 'currency', currency: 'USD', maximumFractionDigits: 0 })
const COUNT_WORDS = ['no', 'one', 'two', 'three']

// why(invariant): same formula as the My usage hero tile (pctDelta in me-usage-window), so the recap's change equals the figure My usage shows for that month.
function pctDelta(cur: number, prev: number | null): number | null {
  if (prev == null || prev <= 0) return null
  return Number(((cur - prev) / prev).toFixed(4))
}

const share4 = (n: number) => Number(n.toFixed(4))

// why(invariant): the review never scolds: it names the spend, then only what improved.
export function recapSentence(totalUsd: number, tone: ReviewTone, improved: number, habitCount: number, atLeast = false): string {
  // why(invariant): a floor is rounded down to the whole dollar, and under a dollar to the cent, so the sentence never claims more than is known.
  const floor = codexLowerBoundUsd(totalUsd)
  const spent = atLeast && floor === 0 ? "What you spent on AI tools isn't known yet" : atLeast
    ? `You spent at least ${floor < 1 ? `$${floor.toFixed(2)}` : usdWords(Math.floor(floor))} on AI tools`
    : `You spent ${usdWords(totalUsd)} on AI tools`
  if (habitCount === 0) return `${spent}.`
  const of = `${COUNT_WORDS[improved] ?? improved} of your ${COUNT_WORDS[habitCount] ?? habitCount} habits improved`
  if (tone === 'good') return `${spent} and got more out of it: ${of}.`
  if (improved > 0) return `${spent}, and ${of}.`
  if (tone === 'steady') return `${spent}, and your habits held steady.`
  return `${spent}.`
}

// why(invariant): keeping context warm is the share of cache spend that reuses context (cache reads) rather than rebuilding it (cache writes), in dollars at the rate card. The token ratio of reads to prompt tokens sits near 100% for almost every Claude Code user and could never move; rebuild spend is what a person changes, by working in one active stretch (R3) and clearing between unrelated tasks (R6). A month with no cache spend has no figure, and the row is hidden.
export function cacheReuseShare(cells: readonly InsightCell[]): number | null {
  let read = 0
  let write = 0
  for (const c of cells) {
    if (c.token_type === 'cache-read') read += c.cost_usd
    else if (c.token_type === 'cache-write') write += c.cost_usd
  }
  return read + write > 0 ? share4(read / (read + write)) : null
}

// why(invariant): right-sized is the share of classified spend on models below the frontier tier, the complement of the frontier-overreliance finding's share; spend on unclassified models is left out of both sides.
export function rightSizedShare(cells: readonly InsightCell[], catalog: CatalogEntry[]): number | null {
  let classified = 0
  let frontier = 0
  for (const c of cells) {
    const tier = resolveTier(c.model, catalog)
    if (!tier) continue
    classified += c.cost_usd
    if (tier === 'frontier') frontier += c.cost_usd
  }
  return classified > 0 ? share4(1 - frontier / classified) : null
}

interface ExperimentCopy {
  text: string
  lever: string
  habit?: HabitId
}

// why(invariant): one "when X, do Y" per finding, each pointing at the playbook lever that shows how; a finding without copy here is not offered.
export const EXPERIMENT_COPY: Record<string, ExperimentCopy> = {
  'frontier-overreliance': { text: 'When a task is a routine edit or review, start it on a lighter model.', lever: 'R1', habit: 'right-sized' },
  'model-concentration': { text: 'When a task is routine, try it once on a lighter model and compare the result.', lever: 'R1', habit: 'right-sized' },
  'cache-hit-starvation': { text: 'When you work through related questions, ask them in one active stretch of the same session, so its context is read from cache.', lever: 'R3', habit: 'cache-reuse' },
  'cache-write-churn': { text: 'When you switch to an unrelated task, start it with /clear or a new session instead of carrying the old context.', lever: 'R6', habit: 'cache-reuse' },
  'context-saturation': { text: 'When a session passes about 60% of its context, run /compact at the next natural break.', lever: 'R2', habit: 'cache-reuse' },
  'aux-overhead': { text: 'When a command prints a long log, cap tool output in your settings so it is not paid for on every later turn.', lever: 'R4' },
  'tool-surface-bloat': { text: "When you start a session, turn off the MCP servers and tools you won't use in it.", lever: 'R7' },
  'turn-churn': { text: 'When you ask for a change, name the files, behaviour and limits up front, or plan it first.', lever: 'R8' },
  'thinking-on-routine-work': { text: 'When a task is routine, turn thinking and effort down before you start it.', lever: 'R5' },
  'subagents-on-frontier': { text: 'When you set up a subagent for searching or reading, give it a lighter model.', lever: 'R9', habit: 'right-sized' },
}

export const TAG_EXPERIMENT: RecapExperiment = {
  id: 'tag-a-repo',
  text: 'When you start work in a repo, set its project once.',
  href: '/account#tag-a-repo',
  savings_usd: null,
}

// why(invariant): the experiment is the month's own finding with the largest estimated saving, except that a finding about a habit that slipped goes first; with none, a person with a tenth or more of their usage on no project is asked to tag a repo, and anyone else is told to keep going (an empty list).
export function recapExperiments(
  findings: readonly Finding[],
  untaggedShare: number | null,
  slipped: ReadonlySet<HabitId> = new Set(),
): RecapExperiment[] {
  const slips = (id: string) => {
    const h = EXPERIMENT_COPY[id]?.habit
    return h !== undefined && slipped.has(h) ? 1 : 0
  }
  const offered = findings
    .filter((f) => EXPERIMENT_COPY[f.id])
    .map((f, i) => ({ f, i }))
    .sort((a, b) => {
      const slip = slips(b.f.id) - slips(a.f.id)
      if (slip !== 0) return slip
      const sa = a.f.estimated_monthly_savings_usd == null ? -1 : Number(a.f.estimated_monthly_savings_usd)
      const sb = b.f.estimated_monthly_savings_usd == null ? -1 : Number(b.f.estimated_monthly_savings_usd)
      return sb - sa || a.i - b.i
    })
    .slice(0, MAX_EXPERIMENTS)
    .map(({ f }) => {
      const copy = EXPERIMENT_COPY[f.id]!
      return { id: f.id, text: copy.text, href: `/usage/playbook#${copy.lever}`, savings_usd: f.estimated_monthly_savings_usd }
    })
  if (offered.length > 0) return offered
  return untaggedShare != null && untaggedShare >= UNTAGGED_NUDGE_SHARE ? [TAG_EXPERIMENT] : []
}

async function recapAcks(tx: Tx, teammateId: string, month: string): Promise<Set<string>> {
  const rows = await tx.execute<{ finding_id: string }>(sql`
    SELECT finding_id FROM insight_ack
     WHERE teammate_id = ${teammateId}::uuid AND month = ${month}
       AND finding_id IN (${RECAP_FINDING_ID}, ${RECAP_SEEN_ID})`)
  return new Set([...rows].map((r) => r.finding_id))
}

export async function isRecapDismissed(tx: Tx, teammateId: string, month: string): Promise<boolean> {
  return (await recapAcks(tx, teammateId, month)).has(RECAP_FINDING_ID)
}

export async function buildMonthRecap(tx: Tx, teammateId: string, clock: ServerClock): Promise<MonthRecap> {
  const { month, open } = recapMonthFor(clock.today)
  if (!open) return { show: false, month, reason: 'outside-window' }
  const acks = await recapAcks(tx, teammateId, month)
  if (acks.has(RECAP_FINDING_ID)) return { show: false, month, reason: 'dismissed' }

  const now = new Date(clock.now)
  const resolved = resolveReportWindow({ month }, { now })
  const window = { startIso: resolved.startIso, endIso: resolved.endIso }
  const prevWindow = previousMonthWindow(month)
  const coverage = await resolveRollupCoverage(tx, clock.now, teammateId)
  const [gate] = await resolveClosedWindowGates(tx, coverage, [window], clock.now, teammateId, ['recap'])

  const [daily, projects] = await Promise.all([
    teammateWindowDaily(tx, teammateId, window, gate ?? null),
    teammateWindowProjects(tx, teammateId, window, gate ?? null),
  ])
  if (!(daily.totalUsd > 0)) return { show: false, month, reason: 'no-usage' }

  // why(invariant): the review is a complete month against the complete month before it; the pace window (first N days) belongs to a month still in progress, and with a sparse month it would compare against a handful of days.
  const [prevGate] = await resolveClosedWindowGates(tx, coverage, [prevWindow], clock.now, teammateId, ['recap-prev'])
  // why(perf): one read of the token cells covers both months; they split on the cell's UTC day.
  const [prevDaily, prevProjects, cells, signals, catalog, rateLines] = await Promise.all([
    teammateWindowDaily(tx, teammateId, prevWindow, prevGate ?? null),
    teammateWindowProjects(tx, teammateId, prevWindow, prevGate ?? null),
    fetchInsightCellsFromWindow(tx, teammateId, { startIso: prevWindow.startIso, endIso: window.endIso }),
    fetchSignalCells(tx, teammateId, window),
    fetchCatalog(tx),
    fetchRateLines(tx, { teammateId }),
  ])
  const monthCells = cells.filter((c) => utcMonthOf(c.day) === month)
  const prevCells = cells.filter((c) => utcMonthOf(c.day) !== month)

  const onProject = projects.reduce((a, p) => a + p.mineUsd, 0)
  const prevOnProject = prevProjects.reduce((a, p) => a + p.mineUsd, 0)
  const previousTotal = prevDaily.totalUsd
  const thin = daily.activeDays < THIN_MONTH_ACTIVE_DAYS

  // why(invariant): a change and a share of all usage need full amounts, so with some of either month unpriced neither is stated; the other two habits are shares of priced usage alone.
  const priced = !daily.unpriced && !prevDaily.unpriced
  const candidates: Array<ReviewHabit | null> = [
    !priced ? null : { id: 'on-project', share: share4(onProject / daily.totalUsd), previous_share: previousTotal > 0 ? share4(prevOnProject / previousTotal) : null },
    ((s) => (s == null ? null : { id: 'cache-reuse' as const, share: s, previous_share: previousTotal > 0 ? cacheReuseShare(prevCells) : null }))(cacheReuseShare(monthCells)),
    ((s) => (s == null ? null : { id: 'right-sized' as const, share: s, previous_share: previousTotal > 0 ? rightSizedShare(prevCells, catalog) : null }))(rightSizedShare(monthCells, catalog)),
  ]
  const habits = thin ? [] : candidates.filter((h): h is ReviewHabit => h !== null)
  const { tone, improved } = reviewTone(habits, previousTotal > 0, thin)
  const untaggedShare = Math.max(0, daily.totalUsd - onProject) / daily.totalUsd
  const slipped = new Set(habits.filter((h) => habitTrend(h) === 'down').map((h) => h.id))
  const outputCohort = thin ? null : await outputCohortFor(tx, monthCells, catalog, window)
  const experiments = thin ? [] : recapExperiments(detectFindings(monthCells, catalog, rateLines, signals, 1, outputCohort), untaggedShare, slipped)

  return {
    show: true,
    month,
    previous_month: utcMonthOf(shiftUtcDay(`${month}-01`, -1)),
    first_view: !acks.has(RECAP_SEEN_ID),
    total_usd: (daily.unpriced ? codexLowerBoundUsd(daily.totalUsd) : daily.totalUsd).toFixed(2),
    previous_total_usd: previousTotal > 0 ? (prevDaily.unpriced ? codexLowerBoundUsd(previousTotal) : previousTotal).toFixed(2) : null,
    change_pct: priced ? pctDelta(daily.totalUsd, previousTotal > 0 ? previousTotal : null) : null,
    thin,
    habits,
    tone,
    sentence: recapSentence(daily.totalUsd, tone, improved, habits.length, daily.unpriced === true),
    experiments,
  }
}
