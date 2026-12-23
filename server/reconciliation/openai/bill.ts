import { sql } from 'drizzle-orm'
import { openaiWorkspaceDaysSql } from '../../usage/spend/openai-unread'
import type { createOpenAiWorkspaceClient } from './client'
import type { WorkspaceBillingPlan, WorkspaceTransaction } from './workspace-slice'

type UsageRow = Awaited<ReturnType<ReturnType<typeof createOpenAiWorkspaceClient>['readUsage']>>[number]

export interface BillSlice {
  connectionId: string
  billingPlan: WorkspaceBillingPlan
  pulledAt: Date
  days: string[]
  userRows: UsageRow[]
  workspaceRows: UsageRow[]
}

const DOLLAR_PLAN = 'enterprise-usd' satisfies WorkspaceBillingPlan

const utcDayOf = (seconds: number) => new Date(seconds * 1000).toISOString().slice(0, 10)

function partOf(row: UsageRow, codex: boolean): string | null {
  const priced = row.clients
    .filter((c) => c.client_id.startsWith('CODEX_') === codex)
    .flatMap((c) => (c.cost_usd == null ? [] : [c.cost_usd]))
  if (priced.length === 0) return null
  return String(Number(priced.reduce((a, v) => a + v, 0).toFixed(10)))
}

function billRecords(slice: BillSlice) {
  const days = new Set(slice.days)
  const of = (rows: UsageRow[], workspace: boolean) =>
    rows.flatMap((row) => {
      const usageDay = utcDayOf(row.start_time)
      if (!days.has(usageDay)) return []
      return [
        {
          usage_day: usageDay,
          provider_user_id: workspace ? '' : row.user_id!,
          total: row.totals.cost_usd == null ? null : String(row.totals.cost_usd),
          codex: partOf(row, true),
          other: partOf(row, false),
        },
      ]
    })
  return [...of(slice.userRows, false), ...of(slice.workspaceRows, true)]
}

// why(invariant): each row, a person's or the workspace's own, is replaced only by a later read that returned it. So a call that answers nothing, or a person OpenAI has deleted and leaves out, never lowers a day; the workspace total stays the control total and the difference stays in "not matched". A day keeps the plan it was first read under: once it has bill rows, a read under another plan leaves them.
// why(provider): the first read after a switch still returns the last days before it, so a day OpenAI priced only in dollars is a dollar day whatever the workspace is on when it is read.
export async function writeOpenAiBillDays(tx: WorkspaceTransaction, slice: BillSlice): Promise<{ billDaysWritten: number }> {
  const plans = await storedPlans(tx, slice.connectionId, slice.days)
  await markDaysRead(tx, slice, plans)
  const pricedIn = planPricedIn(slice)
  const underPlan = daysUnderPlan(plans, slice.billingPlan, slice)
  const onCredits = creditDays(slice, plans)
  const rows = billRecords(slice).flatMap((r) => {
    if (onCredits.has(r.usage_day)) return []
    const have = plans.byDay.get(r.usage_day)
    const plan = pricedIn(r.usage_day) === DOLLAR_PLAN ? DOLLAR_PLAN : slice.billingPlan
    if (have?.billed && have.plan !== plan) return []
    if (!have && slice.billingPlan === DOLLAR_PLAN && !underPlan(r.usage_day)) return []
    return [{ ...r, billing_plan: have?.plan ?? plan }]
  })
  if (rows.length === 0) return { billDaysWritten: 0 }

  const written = await tx.execute<{ day: string }>(sql`
    INSERT INTO openai_workspace_bill_day AS b
      (connection_id, usage_day, provider_user_id, billing_plan, total_cost_usd, codex_cost_usd, other_cost_usd, charged, pulled_at)
    SELECT p.id, r.usage_day, r.provider_user_id, r.billing_plan, r.total, r.codex, r.other,
           r.usage_day <@ p.openai_charged, ${slice.pulledAt.toISOString()}::timestamptz
      FROM jsonb_to_recordset(${JSON.stringify(rows)}::jsonb)
           AS r(usage_day date, provider_user_id text, billing_plan text, total numeric, codex numeric, other numeric)
     CROSS JOIN provider_enterprise p
     WHERE p.id = ${slice.connectionId}::uuid
    ON CONFLICT (connection_id, usage_day, provider_user_id) DO UPDATE
      SET total_cost_usd = EXCLUDED.total_cost_usd, codex_cost_usd = EXCLUDED.codex_cost_usd,
          other_cost_usd = EXCLUDED.other_cost_usd, charged = EXCLUDED.charged, pulled_at = EXCLUDED.pulled_at
      WHERE b.pulled_at < EXCLUDED.pulled_at
    RETURNING b.usage_day::text AS day`)
  return { billDaysWritten: new Set([...written].map((r) => r.day)).size }
}

const daySet = (days: string[]) =>
  sql`COALESCE((SELECT range_agg(daterange(d, d + 1)) FROM unnest(${sql.param(days)}::text[]::date[]) AS d), '{}'::datemultirange)`

// why(provider): OpenAI can publish a day some time after it ended, so an answer sooner than this does not say the day is final.
const PUBLISHED_AFTER_MS = 12 * 3_600_000

// why(invariant): a finished day counts as read once OpenAI answered for it, whatever it answered, so a day nobody used and a day never read can be told apart. A day left to an earlier plan has no dollar bill, so it does not count.
// why(provider): a read on the credits plan also answers for dollar days before the switch: those priced only in dollars or with nothing in them are read. A day priced only in credits was not a dollar day, whatever the plan it is read on, so no dollar bill is due for it.
async function markDaysRead(tx: WorkspaceTransaction, slice: BillSlice, plans: StoredPlans): Promise<void> {
  const today = slice.pulledAt.toISOString().slice(0, 10)
  const ended = slice.days.filter((d) => d < today)
  const published = ended.filter((d) => Date.parse(`${d}T00:00:00Z`) + 86_400_000 + PUBLISHED_AFTER_MS <= slice.pulledAt.getTime())
  const onDollars = slice.billingPlan === DOLLAR_PLAN
  const underPlan = daysUnderPlan(plans, slice.billingPlan, slice)
  const onCredits = creditDays(slice, plans)
  const pricedIn = planPricedIn(slice)
  const returned = new Set([...slice.userRows, ...slice.workspaceRows].map((r) => utcDayOf(r.start_time)))
  const read = onDollars
    ? published.filter((d) => underPlan(d) && !onCredits.has(d))
    : published.filter((d) => plans.byDay.get(d)?.plan !== slice.billingPlan && (pricedIn(d) === DOLLAR_PLAN || !returned.has(d)))
  const notDue = onDollars ? published.filter((d) => onCredits.has(d)) : ended.filter((d) => !plans.byDay.has(d) && pricedIn(d) === slice.billingPlan)
  if (read.length > 0) {
    await tx.execute(sql`
      UPDATE provider_enterprise p
         SET openai_bill_read = p.openai_bill_read + r.days, openai_on_credits = p.openai_on_credits - r.days
        FROM (SELECT e.id, ${onDollars ? daySet(read) : sql`${daySet(read)} * e.openai_bill_due`} AS days
                FROM provider_enterprise e WHERE e.id = ${slice.connectionId}::uuid) r
       WHERE p.id = r.id AND NOT r.days <@ p.openai_bill_read`)
  }
  await markDaysOnCredits(tx, slice.connectionId, notDue)
}

// why(invariant): these days have no dollar bill: they are not due, not read and never a gap. A day with a bill row stays what it is.
export async function markDaysOnCredits(tx: Pick<WorkspaceTransaction, 'execute'>, connectionId: string, days: string[]): Promise<void> {
  if (days.length === 0) return
  await tx.execute(sql`
    UPDATE provider_enterprise p
       SET openai_on_credits = p.openai_on_credits + r.days,
           openai_bill_due = p.openai_bill_due - r.days,
           openai_bill_read = p.openai_bill_read - r.days
      FROM (SELECT ${daySet(days)} - COALESCE((SELECT range_agg(daterange(b.usage_day, b.usage_day + 1)) FROM openai_workspace_bill_day b
                                                WHERE b.connection_id = ${connectionId}::uuid), '{}'::datemultirange) AS days) r
     WHERE p.id = ${connectionId}::uuid AND (NOT r.days <@ p.openai_on_credits OR r.days && p.openai_bill_due)`)
}

interface StoredPlans {
  byDay: Map<string, { plan: WorkspaceBillingPlan; billed: boolean }>
  // why(provider): the asked days with no dollar bill to read (openaiWorkspaceDaysSql).
  away: ReadonlySet<string>
}

// why(invariant): a day's plan is its bill rows' own, or the one its usage was read under when it has none.
async function storedPlans(tx: Pick<WorkspaceTransaction, 'execute'>, connectionId: string, days: string[]): Promise<StoredPlans> {
  const rows = await tx.execute<{ day: string; plan: WorkspaceBillingPlan; billed: boolean }>(sql`
    SELECT COALESCE(b.usage_day, u.usage_day)::text AS day, COALESCE(b.billing_plan, u.billing_plan) AS plan, b.usage_day IS NOT NULL AS billed
      FROM (SELECT usage_day, MIN(billing_plan) AS billing_plan FROM openai_workspace_bill_day
             WHERE connection_id = ${connectionId}::uuid GROUP BY usage_day) b
      FULL JOIN (SELECT usage_day, billing_plan FROM openai_workspace_usage_day
                  WHERE connection_id = ${connectionId}::uuid) u ON u.usage_day = b.usage_day`)
  const away = await tx.execute<{ day: string }>(sql`
    SELECT d::text AS day FROM (${openaiWorkspaceDaysSql}) w, unnest(${sql.param(days)}::text[]::date[]) AS d
     WHERE w.id = ${connectionId}::uuid AND d <@ w.away`)
  return {
    byDay: new Map([...rows].map((r) => [r.day, { plan: r.plan, billed: r.billed }])),
    away: new Set([...away].map((r) => r.day)),
  }
}

type UsageRead = Pick<BillSlice, 'userRows' | 'workspaceRows'>

const priced = (row: UsageRow): boolean => row.totals.cost_usd != null || row.clients.some((c) => c.cost_usd != null)

// why(provider): the days a read on the dollar plan shows were still on credits: credits were used and no dollars. A day with nothing priced goes with the next priced day of the read, because a quiet day before the switch has no amount to tell it by. A day that already has a bill row stays a dollar day.
function creditDays(slice: BillSlice, plans: StoredPlans): ReadonlySet<string> {
  const out = new Set<string>()
  if (slice.billingPlan !== DOLLAR_PLAN) return out
  const rows = [...slice.userRows, ...slice.workspaceRows]
  const daysWith = (test: (row: UsageRow) => boolean) => new Set(rows.filter(test).map((r) => utcDayOf(r.start_time)))
  const above0 = (unit: 'cost_usd' | 'credits') => daysWith((row) => [row.totals, ...row.clients].some((m) => (m[unit] ?? 0) > 0))
  const inDollars = above0('cost_usd')
  const inCredits = above0('credits')
  const given = daysWith(priced)
  let next = false
  for (const day of [...slice.days].sort().reverse()) {
    if (inDollars.has(day) || plans.byDay.get(day)?.billed) next = false
    else if (inCredits.has(day)) next = true
    else if (given.has(day)) next = false
    if (next) out.add(day)
  }
  return out
}

// why(provider): the one plan OpenAI priced a day in, by the amounts above 0 or, on a day with none, by which amount is there at all; null when that is neither or both.
function planPricedIn(read: UsageRead): (day: string) => WorkspaceBillingPlan | null {
  const onlyIn = (counts: (amount: number | null | undefined) => boolean) => {
    const daysIn = (unit: 'cost_usd' | 'credits') =>
      new Set(
        [...read.userRows, ...read.workspaceRows]
          .filter((row) => [row.totals, ...row.clients].some((m) => counts(m[unit])))
          .map((row) => utcDayOf(row.start_time)),
      )
    const dollars = daysIn('cost_usd')
    const credits = daysIn('credits')
    return (day: string) => (dollars.has(day) === credits.has(day) ? null : dollars.has(day) ? DOLLAR_PLAN : 'enterprise-credits')
  }
  const used = onlyIn((amount) => (amount ?? 0) > 0)
  const given = onlyIn((amount) => amount != null)
  return (day) => used(day) ?? given(day)
}

// why(invariant): the days of a dollar read that belong to the dollar plan. A day stored under another plan is done; so is an unstored day the workspace was away from the dollar plan, unless OpenAI priced it in dollars.
function daysUnderPlan(plans: StoredPlans, plan: WorkspaceBillingPlan, read: UsageRead): (day: string) => boolean {
  const pricedDays = new Set([...read.userRows, ...read.workspaceRows].filter(priced).map((r) => utcDayOf(r.start_time)))
  return (day) => {
    const have = plans.byDay.get(day)
    return have ? have.plan === plan : !plans.away.has(day) || pricedDays.has(day)
  }
}

export async function openAiDaysUnderPlan(
  tx: Pick<WorkspaceTransaction, 'execute'>,
  connectionId: string,
  plan: WorkspaceBillingPlan,
  days: string[],
): Promise<(read: UsageRead) => UsageRead> {
  const plans = await storedPlans(tx, connectionId, days)
  return (read) => {
    const underPlan = daysUnderPlan(plans, plan, read)
    const keep = (row: UsageRow): boolean => underPlan(utcDayOf(row.start_time))
    return { userRows: read.userRows.filter(keep), workspaceRows: read.workspaceRows.filter(keep) }
  }
}
