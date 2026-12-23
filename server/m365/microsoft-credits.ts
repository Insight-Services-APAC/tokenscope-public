import { sql } from 'drizzle-orm'
import type { PostgresJsDatabase } from 'drizzle-orm/postgres-js'
import {
  CREDIT_CHART_DAYS,
  microsoftServiceName,
  type MicrosoftCreditDay,
  type MicrosoftCreditsBody,
  type MicrosoftJobFunctionRow,
} from '../../shared/reports/microsoft-page'
import {
  GUEST_ACCOUNTS_KEY,
  GUEST_ACCOUNTS_LABEL,
  isJobFunctionField,
  JOB_FUNCTION_FIELD_LABELS,
  JOB_FUNCTION_KEY_PREFIX,
  NO_JOB_FUNCTION_KEY,
  NO_JOB_FUNCTION_LABEL,
  NOT_IN_DIRECTORY_KEY,
  NOT_IN_DIRECTORY_LABEL,
  NOT_MATCHED_KEY,
  NOT_MATCHED_LABEL,
} from '../../shared/reports/reporting-line'
import { lineOidSql } from '../reporting/engine/reporting-line-axis'
import { addDays, daysInRange } from './days'
import { lastPeopleDaySql, peopleDaysGivenSql } from './limit-count'
import { livePrices, priceFor } from './prices'

type Db = PostgresJsDatabase<Record<string, unknown>>

export interface ServiceDayRow {
  day: string
  state: string
  serviceId: string | null
  credits: number | null
}

const REPORTED = new Set(['provisional', 'complete'])

// why(invariant): a day Microsoft has not reported is null, never zero, and days before the first one ever asked for are left out of the chart, so a new connection does not open on weeks of gaps. The month's total is the reported days alone, and missingDays says how many of the month's days that are over it lacks, the days before the chart included (companyMonth counts them the same way), so a first pull that stopped half way never reads as a whole month.
export function creditFigures(rows: readonly ServiceDayRow[], range: { from: string; to: string; monthStart: string }): Pick<MicrosoftCreditsBody, 'asOf' | 'total' | 'missingDays' | 'services' | 'days'> {
  const byDay = new Map<string, MicrosoftCreditDay>()
  const services = new Map<string, number>()
  for (const r of rows) {
    const reported = REPORTED.has(r.state)
    const day = byDay.get(r.day) ?? { day: r.day, credits: reported ? 0 : null, settling: r.state === 'provisional' }
    if (reported && r.credits !== null) {
      day.credits = (day.credits ?? 0) + r.credits
      if (r.serviceId !== null && r.day >= range.monthStart) services.set(r.serviceId, (services.get(r.serviceId) ?? 0) + r.credits)
    }
    byDay.set(r.day, day)
  }
  const first = [...byDay.keys()].sort()[0]
  const days: MicrosoftCreditDay[] = []
  if (first !== undefined) {
    for (let d = first > range.from ? first : range.from; d <= range.to; d = addDays(d, 1)) days.push(byDay.get(d) ?? { day: d, credits: null, settling: false })
  }
  const reported = days.filter((d) => d.day >= range.monthStart && d.credits !== null)
  return {
    asOf: reported.at(-1)?.day ?? null,
    total: reported.reduce((a, d) => a + (d.credits ?? 0), 0),
    missingDays: daysInRange(range.monthStart, range.to) - reported.length,
    services: [...services]
      .filter(([, credits]) => credits > 0)
      .map(([serviceId, credits]) => ({ serviceId, name: microsoftServiceName(serviceId), credits }))
      .sort((a, b) => b.credits - a.credits || a.serviceId.localeCompare(b.serviceId)),
    days,
  }
}

const PLACE_LABELS: Record<string, string> = {
  [NO_JOB_FUNCTION_KEY]: NO_JOB_FUNCTION_LABEL,
  [GUEST_ACCOUNTS_KEY]: GUEST_ACCOUNTS_LABEL,
  [NOT_MATCHED_KEY]: NOT_MATCHED_LABEL,
  [NOT_IN_DIRECTORY_KEY]: NOT_IN_DIRECTORY_LABEL,
}

export function jobFunctionRow(key: string, people: number, credits: number): MicrosoftJobFunctionRow {
  const label = PLACE_LABELS[key] ?? key.slice(JOB_FUNCTION_KEY_PREFIX.length)
  return { key, label, people, credits, perPerson: people > 0 ? credits / people : 0 }
}

// why(invariant): a person counts as active when they used a credit this month. The groups are the Reporting page's own (today's directory, the same places for people it cannot group), and none is folded, however small: the page's readers already see people by name. They stop at the last day Microsoft gave credits per person for, the day the page prints beside them.
async function jobFunctions(db: Db, monthStart: string, lastDay: string): Promise<MicrosoftCreditsBody['jobFunctions']> {
  const rows = [
    ...(await db.execute<{ field: string | null; built: boolean; key: string | null; people: number | null; credits: string | null; as_of: string | null; days_given: number }>(sql`
      WITH used AS (
        SELECT pd.teammate_id, sum(pd.credits) AS credits
          FROM m365_person_day pd
         WHERE pd.day >= ${monthStart}::date AND pd.day <= ${lastPeopleDaySql(monthStart, lastDay)}::date
         GROUP BY pd.teammate_id
        HAVING sum(pd.credits) > 0
      ),
      pe AS MATERIALIZED (
        SELECT used.credits, ${lineOidSql('pm')} AS oid, pm.provisional OR pm.entra_oid ~ '^(provisional|bill):' AS unmatched
          FROM used JOIN teammate pm ON pm.id = used.teammate_id
      ),
      grouped AS (
        SELECT CASE WHEN rl.oid IS NOT NULL THEN COALESCE(${JOB_FUNCTION_KEY_PREFIX}::text || rl.job_function, ${NO_JOB_FUNCTION_KEY}::text)
                    WHEN rg.oid IS NOT NULL THEN ${GUEST_ACCOUNTS_KEY}::text
                    WHEN pe.unmatched THEN ${NOT_MATCHED_KEY}::text
                    ELSE ${NOT_IN_DIRECTORY_KEY}::text END AS key,
               count(*)::int AS people, sum(pe.credits)::text AS credits
          FROM pe
          LEFT JOIN reporting_line rl ON rl.oid = pe.oid
          LEFT JOIN reporting_line_guest rg ON rg.oid = pe.oid
         GROUP BY 1
      )
      SELECT s.job_function_field AS field, s.built_at IS NOT NULL AS built, g.key, g.people, g.credits,
             ${lastPeopleDaySql(monthStart, lastDay)} AS as_of, ${peopleDaysGivenSql(monthStart, lastDay)} AS days_given
        FROM (SELECT 1) one
        LEFT JOIN reporting_line_setting s ON true
        LEFT JOIN grouped g ON true`)),
  ]
  const field = rows[0]?.field
  const built = rows[0]?.built === true
  return {
    fieldLabel: isJobFunctionField(field) ? JOB_FUNCTION_FIELD_LABELS[field] : JOB_FUNCTION_FIELD_LABELS.job_title,
    built,
    asOf: rows[0]?.as_of ?? null,
    missingDays: daysInRange(monthStart, lastDay) - Number(rows[0]?.days_given ?? 0),
    rows: built
      ? rows
          .filter((r) => r.key !== null)
          .map((r) => jobFunctionRow(r.key!, Number(r.people), Number(r.credits)))
          .sort((a, b) => Number(a.key in PLACE_LABELS) - Number(b.key in PLACE_LABELS) || b.perPerson - a.perPerson || a.label.localeCompare(b.label))
      : [],
  }
}

export async function microsoftCredits(db: Db, today: string): Promise<MicrosoftCreditsBody> {
  const month = today.slice(0, 7)
  const monthStart = `${month}-01`
  const to = addDays(today, -1)
  const from = addDays(today, -CREDIT_CHART_DAYS)
  const rows = [
    ...(await db.execute<{ connected: boolean; day: string | null; state: string | null; service_id: string | null; credits: string | null }>(sql`
      SELECT EXISTS (SELECT 1 FROM m365_tenant WHERE disconnected_at IS NULL) AS connected,
             d.day::text AS day, d.state, u.service_id, u.credits::text AS credits
        FROM (SELECT 1) one
        LEFT JOIN m365_service_day d ON d.day >= ${from}::date AND d.day <= ${to}::date
        LEFT JOIN m365_service_usage u ON u.day = d.day`)),
  ]
  if (rows[0]?.connected !== true) {
    return {
      connected: false,
      month,
      asOf: null,
      total: 0,
      usd: null,
      usdPerCredit: null,
      missingDays: 0,
      services: [],
      days: [],
      markers: [],
      jobFunctions: { fieldLabel: JOB_FUNCTION_FIELD_LABELS.job_title, built: false, asOf: null, missingDays: 0, rows: [] },
    }
  }
  const figures = creditFigures(
    rows.filter((r) => r.day !== null).map((r) => ({ day: r.day!, state: r.state ?? '', serviceId: r.service_id, credits: r.credits === null ? null : Number(r.credits) })),
    { from, to, monthStart },
  )
  const usdPerCredit = priceFor(await livePrices(db), 'credit', month)?.usdPerUnit ?? null
  const chartFrom = figures.days[0]?.day
  // why(invariant): only the notes that apply to every campaign mark this chart; a campaign's own notes are about its people.
  const markers = chartFrom
    ? [
        ...(await db.execute<{ day: string; title: string }>(sql`
          SELECT day::text AS day, title FROM finops_annotation
           WHERE campaign_id IS NULL AND day >= ${chartFrom}::date AND day <= ${to}::date
           ORDER BY day, created_at`)),
      ].map((r) => ({ day: r.day, title: r.title }))
    : []
  return {
    connected: true,
    month,
    ...figures,
    usd: usdPerCredit === null || figures.asOf === null ? null : figures.total * usdPerCredit,
    usdPerCredit,
    markers,
    jobFunctions: await jobFunctions(db, monthStart, to),
  }
}
