import { sql, type SQL } from 'drizzle-orm'
import type { PostgresJsDatabase } from 'drizzle-orm/postgres-js'
import { BILL_PROVIDERS, OPENAI_BILL_PROVIDER } from '../../../shared/usage/provider-capabilities'
import { laneListSql } from '../../../shared/usage/vendor'
import { M365_SETTLE_DAYS, addDays } from '../../m365/days'
import { unitDailyLive } from '../m365-lane'

type Db = PostgresJsDatabase<Record<string, unknown>>

interface UnreadWindow {
  from: string
  to: string
  // why(invariant): the server's day; a day still settling is late, not unread.
  today: string
}

// why(provider): one row per OpenAI workspace with what follows from its stored due days (provider_enterprise.openai_bill_due) and the days read. A first read reaches back two months, so the days from the first one read to the first one stored are due too, but not from the first to the last day stored under another plan in between (`other_plan`), which was never recorded as a switch, nor for the days OpenAI turned out to have priced in credits (openai_on_credits).
// why(invariant): `missing` is due and not read, counted from the first day read, or from the first due day when none was. `away` is when there was no dollar bill to read: the days not due after the first due one, those before it when a day was stored under another plan or priced in credits then, and every day priced in credits.
const openaiWorkspaceDays = (usageDays: SQL): SQL => sql`
  SELECT e.id, e.openai_bill_read AS done, e.openai_charged AS charged,
         e.reconciliation_mode = 'reconciled' AND e.openai_billing_plan = 'enterprise-usd' AS reading,
         due.days * datemultirange(daterange(lower(e.openai_bill_read), NULL)) - e.openai_bill_read AS missing,
         CASE WHEN EXISTS (SELECT 1 FROM ${usageDays} d
                            WHERE d.connection_id = e.id AND d.billing_plan <> 'enterprise-usd'
                              AND d.usage_day < COALESCE(lower(due.days), 'infinity'::date))
                OR lower(e.openai_on_credits) < COALESCE(lower(due.days), 'infinity'::date)
              THEN '{(,)}'::datemultirange
              WHEN isempty(due.days) THEN due.days
              ELSE datemultirange(daterange(lower(due.days), NULL)) END + e.openai_on_credits - due.days AS away
    FROM provider_enterprise e
   CROSS JOIN LATERAL (SELECT e.openai_bill_due + e.openai_bill_read AS days) k
   CROSS JOIN LATERAL (
     SELECT CASE WHEN COUNT(*) = 0 THEN '{}'::datemultirange ELSE datemultirange(daterange(MIN(d.usage_day), MAX(d.usage_day) + 1)) END AS days
       FROM ${usageDays} d
      WHERE d.connection_id = e.id AND d.billing_plan <> 'enterprise-usd' AND d.usage_day < COALESCE(lower(e.openai_bill_due), 'infinity'::date)) other_plan
   CROSS JOIN LATERAL (
     SELECT CASE WHEN isempty(k.days) THEN k.days
                 ELSE k.days + (datemultirange(daterange(lower(k.days), COALESCE(lower(e.openai_bill_due), upper(k.days)))) - other_plan.days - e.openai_on_credits) END AS days) due
   WHERE e.provider = ${OPENAI_BILL_PROVIDER}`

export const openaiWorkspaceDaysSql: SQL = openaiWorkspaceDays(sql`openai_workspace_usage_day`)

export interface OwnOpenAiWorkspace extends Record<string, unknown> {
  billing_plan: string | null
  unread: boolean
}

// why(rbac): the signed-in person's own matched workspaces, their other-plan days read through a function of their own (migration 0277); `unread` is a day in the window that is charged, settled and not read.
export async function ownOpenAiWorkspaces(db: Db, w: UnreadWindow): Promise<OwnOpenAiWorkspace[]> {
  const settledTo = [w.to, addDays(w.today, -M365_SETTLE_DAYS)].sort()[0]!
  const to = settledTo > w.from ? settledTo : w.from
  return [...await db.execute<OwnOpenAiWorkspace>(sql`
    SELECT mine.billing_plan,
           COALESCE(NOT isempty(ws.missing * ws.charged * datemultirange(daterange(${w.from}::date, ${to}::date))), FALSE) AS unread
      FROM my_openai_plans() mine
      LEFT JOIN (${openaiWorkspaceDays(sql`my_openai_other_plan_days()`)}) ws ON ws.id = mine.connection_id`)]
}

// why(provider): the days OpenAI's bill is missing for, one row per day and unit, with `charged` when that day would be charged. Two kinds: `workspace_gap`, a day missing for a workspace, which has no unit; and Codex was used on a day no workspace read. A quiet day that was read is never here. No row at all while no OpenAI bill was ever read.
// why(provider): Codex use names no workspace, so a day one was away is left to the others: it counts when one of them missed it.
// why(rbac): unitIds clamps a Business Unit owner to their own units' use, in the SQL. A workspace row names no unit and no amount; with a clamp it is there only when asked for.
export function openaiUnreadSql(w: UnreadWindow, unitIds: readonly string[] | null = null, workspaceGaps = unitIds === null): SQL {
  const gaps = sql`
    UNION
    SELECT gap.day, NULL::uuid, date_trunc('month', seen.first::timestamp)::date, gap.charged, TRUE
      FROM seen CROSS JOIN gap`
  return sql`
    WITH ws AS (${openaiWorkspaceDaysSql}),
    seen AS (
      SELECT range_agg(r) AS done, MIN(lower(r)) AS first,
             ${w.from}::date AS from_day, LEAST(${w.to}::date, ${addDays(w.today, -M365_SETTLE_DAYS)}::date) AS to_day
        FROM ws, unnest(ws.done) AS r
      HAVING COUNT(*) > 0
    ),
    gap AS (
      SELECT d::date AS day, d::date <@ ws.charged AS charged
        FROM seen
       CROSS JOIN LATERAL generate_series(seen.from_day::timestamp, seen.to_day::timestamp - interval '1 day', interval '1 day') AS d
        JOIN ws ON d::date <@ ws.missing
    )
    SELECT u.day, u.cost_owning_unit_id AS unit_id, date_trunc('month', seen.first::timestamp)::date AS first_month,
           EXISTS (SELECT 1 FROM ws WHERE u.day <@ ws.charged) AS charged, FALSE AS workspace_gap
      FROM seen
      JOIN ${unitDailyLive} u ON u.day >= seen.from_day AND u.day < seen.to_day AND NOT u.day <@ seen.done
     WHERE u.tool IN (${laneListSql(BILL_PROVIDERS[OPENAI_BILL_PROVIDER].products)})
       AND (NOT EXISTS (SELECT 1 FROM ws WHERE u.day <@ ws.away) OR u.day IN (SELECT gap.day FROM gap))
       AND ${unitIds === null ? sql`TRUE` : sql`u.cost_owning_unit_id = ANY(${sql.param([...unitIds])}::uuid[])`}
    ${workspaceGaps ? gaps : sql``}`
}

export interface OpenAiUnread {
  // why(invariant): YYYY-MM, the first month read, there only when a day is missing in a month before it.
  readFrom: string | null
  // why(invariant): the days not read since then, sorted.
  missedDays: string[]
  months: ReadonlySet<string>
  units: ReadonlySet<string | null>
}

export interface UnreadRow {
  unit_id: string | null
  first_month: string
  days: string[]
}

export function openaiUnreadByUnitSql(w: UnreadWindow, unitIds: readonly string[] | null, workspaceGaps?: boolean): SQL {
  return sql`
    SELECT x.unit_id::text AS unit_id, MIN(x.first_month)::text AS first_month, array_agg(DISTINCT x.day::text) AS days
      FROM (${openaiUnreadSql(w, unitIds, workspaceGaps)}) x
     GROUP BY x.unit_id`
}

// why(provider): what was used on these days was billed and TokenScope never saw the bill, so it is unknown, not $0; null when every day is read.
export async function openaiUnread(db: Db, w: UnreadWindow, unitIds: readonly string[] | null, workspaceGaps?: boolean): Promise<OpenAiUnread | null> {
  return foldUnread([...(await db.execute<UnreadRow & Record<string, unknown>>(openaiUnreadByUnitSql(w, unitIds, workspaceGaps)))])
}

// why(provider): a bill that was read and holds nothing is $0, which is known: a workspace answered for every settled day it had a dollar bill in, also when it has left the dollar plan since, and no day is unread.
export async function openaiReadWhole(db: Db, w: UnreadWindow): Promise<boolean> {
  const settledTo = [w.to, addDays(w.today, -M365_SETTLE_DAYS)].sort()[0]!
  if (settledTo <= w.from) return false
  const [row] = [...(await db.execute<{ whole: boolean }>(sql`
    SELECT EXISTS (SELECT 1 FROM (${openaiWorkspaceDaysSql}) ws
                    WHERE ws.done && daterange(${w.from}::date, ${settledTo}::date)
                      AND daterange(${w.from}::date, ${settledTo}::date) <@ (ws.done + ws.away)) AS whole`))]
  return row?.whole === true && (await openaiUnread(db, w, null)) === null
}

export async function openaiChargedUnread(db: Db, w: UnreadWindow): Promise<boolean> {
  const [row] = [...(await db.execute<{ unread: boolean }>(sql`SELECT EXISTS (SELECT 1 FROM (${openaiUnreadSql(w)}) x WHERE x.charged) AS unread`))]
  return row?.unread === true
}

export function foldUnread(rows: readonly UnreadRow[]): OpenAiUnread | null {
  if (rows.length === 0) return null
  const first = rows[0]!.first_month
  const days = [...new Set(rows.flatMap((r) => r.days))].sort()
  return {
    readFrom: days[0]! < first ? first.slice(0, 7) : null,
    missedDays: days.filter((d) => d >= first),
    months: new Set(days.map((d) => d.slice(0, 7))),
    units: new Set(rows.map((r) => r.unit_id)),
  }
}

const monthName = (month: string): string =>
  new Date(`${month}-01T00:00:00Z`).toLocaleString('en-AU', { month: 'long', year: 'numeric', timeZone: 'UTC' })

export function openaiReadFromNote(month: string): string {
  return `OpenAI's bill is read from ${monthName(month)}, so what Codex cost before then is not known.`
}

export function openaiMissedNote(days: readonly string[]): string {
  const count = new Map<string, number>()
  for (const d of days) count.set(d.slice(0, 7), (count.get(d.slice(0, 7)) ?? 0) + 1)
  const parts = [...count].map(([m, n]) => `${n} ${n === 1 ? 'day' : 'days'} in ${monthName(m)}`)
  const list = parts.length < 2 ? parts.join('') : `${parts.slice(0, -1).join(', ')} and ${parts.at(-1)}`
  return `OpenAI's bill was not read in full for ${list}, so what is missing is not known.`
}

export function openaiUnreadNotes(u: OpenAiUnread | null): string[] {
  if (!u) return []
  return [...(u.readFrom ? [openaiReadFromNote(u.readFrom)] : []), ...(u.missedDays.length > 0 ? [openaiMissedNote(u.missedDays)] : [])]
}
