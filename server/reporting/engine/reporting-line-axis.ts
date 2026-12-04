import { sql, type SQL } from 'drizzle-orm'
import { createError } from 'h3'
import type { PostgresJsDatabase } from 'drizzle-orm/postgres-js'
import { fetchPeoplePage, PEOPLE_FIRST_PAGE, type PeoplePageRequest } from './people-page'
import { fetchPooledChargebackArm } from './pooled-chargeback-axis'
import { spendClassForMeasure } from '../../../shared/reports/provider-measure'
import {
  JOB_FUNCTION_FIELD_LABELS,
  JOB_FUNCTION_KEY_PREFIX,
  NOT_TIED_KEY,
  NOT_TIED_LABEL,
  NOT_TIED_NOTE,
  NO_JOB_FUNCTION_KEY,
  NO_JOB_FUNCTION_LABEL,
  NO_JOB_FUNCTION_NOTE,
  GUEST_ACCOUNTS_KEY,
  GUEST_ACCOUNTS_LABEL,
  GUEST_ACCOUNTS_NOTE,
  NOT_IN_DIRECTORY_KEY,
  NOT_IN_DIRECTORY_LABEL,
  NOT_IN_DIRECTORY_NOTE,
  NOT_MATCHED_KEY,
  NOT_MATCHED_LABEL,
  NOT_MATCHED_NOTE,
  OUTSIDE_SCOPE_KEY,
  OUTSIDE_SCOPE_LABEL,
  OUTSIDE_SCOPE_NOTE,
  OWN_SPEND_KEY_PREFIX,
  isJobFunctionField,
  ownSpendLabel,
  type ReportingLineAxis,
  type ReportingLinePerson,
  type ReportingLineReport,
} from '../../../shared/reports/reporting-line'
import type {
  BilledLaneAvailability,
  BilledLaneMeta,
  ChargebackCoverage,
  ChargebackGap,
  DriverRow,
  PeoplePageMeta,
} from '../../../shared/reports/types'
import type { SpendLens } from '../../../shared/usage/lens'
import { isMonthAlignedWindow, type UsageWindow } from '../params'
import { rosterEmailMatchSql } from '../../reconciliation/directory-roster'
import { scopeSql, type FinanceScope } from './scope'

type Tx = PostgresJsDatabase<Record<string, unknown>>

const DEFAULT_PAGE: PeoplePageRequest = { limit: PEOPLE_FIRST_PAGE, after: null, q: null }
const GITHUB_POOLED = 'github'

// why(security): the clamp is the report's own scope predicate, written in its SQL; it is applied to the per-person rows before anything is joined to the directory, so a person outside the scope is never counted, named or ranked.
export function usageSourceSql(clamp: SQL, range: UsageWindow): SQL {
  return sql`
    SELECT u.teammate_id AS tid, COALESCE(SUM(u.cost_usd), 0) AS usd
    FROM v_usage_rollup_current u
    WHERE ${clamp}
      AND u.day >= ${range.startIso.slice(0, 10)}::date
      AND u.day <  ${range.endIso.slice(0, 10)}::date
    GROUP BY u.teammate_id`
}

// why(provider): the billed lens reads the chargeable bill the report headline reads (v_finance_bill_chargeback: actual_spend, not chargeback-exempt, Copilot excluded because its bill is the pooled arm), so the groups plus "Not tied to a person" equal the headline.
export function billedSourceSql(clamp: SQL, range: UsageWindow): SQL {
  return sql`
    SELECT u.teammate_id AS tid, COALESCE(SUM(u.bill_usd), 0) AS usd
    FROM v_finance_bill_chargeback u
    WHERE ${clamp}
      AND u.period_date >= ${range.startIso.slice(0, 10)}::date
      AND u.period_date <  ${range.endIso.slice(0, 10)}::date
    GROUP BY u.teammate_id
    HAVING COUNT(u.bill_usd) > 0`
}

// why(invariant): the person's directory oid is their own when the directory holds it (as a person or a guest), else the oid the Microsoft 365 report was mapped to when the directory holds that, a person's account before a guest's (m365_person_map, for a person first created from a bill or a report with a placeholder oid), else, for a person first seen on a bill or a first enrolment, the one non-guest directory account their email matches (the placement check's own rule, rosterEmailMatchSql; two accounts is no match), else the stored one; only an oid with no line stays unmatched. Reporting only: it grants no sign-in, role or access.
export const lineOidSql = (t: string) => sql.raw(`COALESCE(
           (SELECT r.oid FROM reporting_line r WHERE r.oid = ${t}.entra_oid),
           (SELECT g.oid FROM reporting_line_guest g WHERE g.oid = ${t}.entra_oid),
           (SELECT m.ms_user_id FROM m365_person_map m
             WHERE m.teammate_id = ${t}.id
               AND (EXISTS (SELECT 1 FROM reporting_line r WHERE r.oid = m.ms_user_id)
                 OR EXISTS (SELECT 1 FROM reporting_line_guest g WHERE g.oid = m.ms_user_id))
             ORDER BY (EXISTS (SELECT 1 FROM reporting_line r WHERE r.oid = m.ms_user_id)) DESC, m.mapped_at, m.ms_user_id LIMIT 1),
           CASE WHEN ${t}.entra_oid ~ '^(provisional|bill):' THEN ${rosterEmailMatchSql(`${t}.email`)} END,
           ${t}.entra_oid)`)

const PERSON_ROWS = sql`pe AS MATERIALIZED (
  SELECT pt.tid, pt.usd, pm.provisional AS prov, pm.entra_oid AS raw_oid, ${lineOidSql('pm')} AS eoid
  FROM pt LEFT JOIN teammate pm ON pm.id = pt.tid)`

// why(invariant): a stamp of the grouping's inputs (the rebuild time and the setting's last change), so a cached answer made before either is never served after it, on any replica.
export async function readReportingLineVersion(tx: Tx): Promise<string> {
  const [row] = [
    ...(await tx.execute<{ v: string | null }>(sql`
      SELECT COALESCE(built_at::text, '') || '|' || updated_at::text || '|' || job_function_field AS v FROM reporting_line_setting`)),
  ]
  return row?.v ?? ''
}

export interface ReportingLineRequest {
  axis: ReportingLineAxis
  lens: SpendLens
  source: SQL
  range: UsageWindow
  parent?: string | null
  people?: PeoplePageRequest
  billing?: { copilotChargeback: boolean; financeScope?: FinanceScope }
  viewerRoot?: string | null
  visiblePeople?: SQL | null
  now?: string
}

interface SpecialsRow extends Record<string, unknown> {
  untied: string
  not_in_dir: string
  guests: string
  unmatched: string
  out_of_scope: string
  no_jf: string
  own: string
  total: string
  built_at: string | null
  people: number
  field: string
  derived: boolean
  check_started: string | null
  check_last_run: string | null
  check_cadence: string | null
}

const num = (v: unknown): number => Number(v ?? 0)

export async function fetchReportingLines(tx: Tx, req: ReportingLineRequest): Promise<ReportingLineReport> {
  const { axis, lens, source, range } = req
  const billed = lens === 'chargeback'
  const parent = axis === 'manager' ? (req.parent ?? req.viewerRoot ?? null) : null
  const pageReq = req.people ?? DEFAULT_PAGE
  const topLevel = axis === 'job-function' || parent === null
  const startDate = range.startIso.slice(0, 10)
  const endDate = range.endIso.slice(0, 10)

  const rawVis = axis === 'manager' ? (req.visiblePeople ?? null) : null
  // why(invariant): a mapped account and a real person can resolve to one directory id; the set must hold it once or a join multiplies spend.
  const vis = rawVis ? sql`SELECT DISTINCT v.oid FROM (${rawVis}) v` : null
  const trail = parent ? await fetchTrail(tx, parent, req.viewerRoot ?? null, vis) : []
  // why(security): a manager outside the viewer's own chain, or outside the report's scope, answers exactly as an unknown id does (the trail must end on the manager asked for).
  if (parent && trail[trail.length - 1]?.oid !== parent) throw createError({ statusCode: 404, statusMessage: 'Manager not found' })

  const specialsRows = [
    ...(await tx.execute<SpecialsRow>(sql`
      WITH pt AS (${source}),
      ${PERSON_ROWS},
      ${vis ? sql`vis AS MATERIALIZED (${vis}),` : sql``}
      x AS (
        SELECT pe.tid, pe.usd, rl.oid AS roid, rl.job_function AS jf,
               -- why(provider): a guest is in the directory but holds no reporting line (reporting_line_guest, oids only); an identity minted from billing or a first enrolment carries a synthetic oid (bill: or provisional:) and has not met a directory account yet. Neither is "not in the directory".
               (rg.oid IS NOT NULL) AS guest,
               (pe.prov OR pe.raw_oid ~ '^(provisional|bill):') AS unmatched,
               ${
                 vis
                   ? // why(security): a person whose whole chain, themselves included, is outside the scope has no group to roll into; their spend is "Chain outside this report", never a named stranger.
                     sql`EXISTS (SELECT 1 FROM reporting_line_chain vc JOIN vis va ON va.oid = vc.ancestor_oid
                                 WHERE vc.descendant_oid = rl.oid)`
                   : sql`TRUE`
               } AS placed
        FROM pe
        LEFT JOIN reporting_line rl ON rl.oid = pe.eoid
        LEFT JOIN reporting_line_guest rg ON rg.oid = pe.eoid
      )
      SELECT COALESCE(SUM(usd) FILTER (WHERE tid IS NULL), 0)::text AS untied,
             COALESCE(SUM(usd) FILTER (WHERE tid IS NOT NULL AND roid IS NULL AND NOT guest AND NOT unmatched), 0)::text AS not_in_dir,
             COALESCE(SUM(usd) FILTER (WHERE tid IS NOT NULL AND roid IS NULL AND guest), 0)::text AS guests,
             COALESCE(SUM(usd) FILTER (WHERE tid IS NOT NULL AND roid IS NULL AND NOT guest AND unmatched), 0)::text AS unmatched,
             COALESCE(SUM(usd) FILTER (WHERE roid IS NOT NULL AND NOT placed), 0)::text AS out_of_scope,
             COALESCE(SUM(usd) FILTER (WHERE roid IS NOT NULL AND jf IS NULL), 0)::text AS no_jf,
             COALESCE(SUM(usd) FILTER (WHERE roid IS NOT NULL AND roid = ${parent}::text), 0)::text AS own,
             COALESCE(SUM(usd), 0)::text AS total,
             (SELECT built_at::text FROM reporting_line_setting) AS built_at,
             (SELECT people FROM reporting_line_setting) AS people,
             (SELECT job_function_field FROM reporting_line_setting) AS field,
             (SELECT to_char(started_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') FROM placement_check_cycle ORDER BY started_at DESC, id DESC LIMIT 1) AS check_started,
             (SELECT to_char(started_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') FROM worker_run WHERE worker_name = 'placement-check' AND status IN ('success', 'failure', 'running') AND (result->>'skipped') IS NULL ORDER BY started_at DESC, id DESC LIMIT 1) AS check_last_run,
             (SELECT CASE WHEN top_oid IS NOT NULL THEN read_cadence END FROM org_setup_setting WHERE id) AS check_cadence,
             ${
               billed
                 ? // why(provider): "derived" is a fact about the bill, not about this scope, the same rule as the billed axis (billed-axis.ts derivedInWindow): has any chargeable bill row been derived for the window? Then an empty scope truly has none-in-scope; if not, it is "no data yet". Exempt rows and every Copilot lane are not in v_finance_bill_chargeback, so they never count. A boolean only, never another scope's money; EXISTS stops at the first row of the window.
                   sql`EXISTS (SELECT 1 FROM v_finance_bill_chargeback WHERE bill_usd IS NOT NULL
                                 AND period_date >= ${startDate}::date AND period_date < ${endDate}::date)`
                 : sql`TRUE`
             } AS derived
      FROM x`)),
  ]
  const sp = specialsRows[0]

  const gaps: ChargebackGap[] = []
  let pooledUsd = 0
  let pooledPresent = false
  if (billed && topLevel) {
    const b = req.billing
    if (!b?.copilotChargeback) {
      gaps.push({
        provider: GITHUB_POOLED,
        reason:
          'The pooled Copilot chargeback is pending validation against the bill, so it is not in this figure. This is Anthropic’s charge alone.',
      })
    } else if (!isMonthAlignedWindow(range)) {
      gaps.push({
        provider: GITHUB_POOLED,
        reason:
          'The Copilot charge is raised monthly and pooled per Business Unit, so it is not in this figure for a part-month range. Select whole months to include it.',
      })
    } else if (!b.financeScope) {
      gaps.push({
        provider: GITHUB_POOLED,
        reason: 'The Copilot charge is not in this figure: this caller resolved no Business Unit scope for the bill lane.',
      })
    } else {
      const arm = await fetchPooledChargebackArm(tx, scopeSql(b.financeScope), range, 'practice')
      pooledUsd = arm.totalUsd
      pooledPresent = arm.availability === 'present'
    }
  }

  const untied = num(sp?.untied)
  // why(invariant): each reason has its own row and the reasons are disjoint (guest / not yet matched / no roster row / roster row outside the scope / roster row without a job function), so the rows still add to the total.
  // why(invariant): the usage source has no row without a person (usage_rollup_daily.teammate_id is NOT NULL, drizzle/schema/attribution.ts:148), so "no person" exists only in the billed lens, as Not tied to a person.
  const notInDirUsd = num(sp?.not_in_dir)
  const guestUsd = num(sp?.guests)
  const unmatchedUsd = num(sp?.unmatched)
  const outsideScopeUsd = axis === 'manager' ? num(sp?.out_of_scope) : 0
  const noJobFunctionUsd = axis === 'job-function' ? num(sp?.no_jf) : 0
  const notTiedUsd = billed ? untied + pooledUsd : 0
  const ownUsd = axis === 'manager' && parent ? num(sp?.own) : 0

  // why(security): with a visible set, each named person's parent is their nearest ancestor inside it (vp), so the chart never steps through someone the viewer may not see.
  const perPerson =
    axis === 'manager'
      ? vis
        ? sql`
        WITH pt AS (${source}),
        ${PERSON_ROWS},
        vis AS MATERIALIZED (${vis}),
        vp AS (
          SELECT v.oid,
                 (SELECT ch.ancestor_oid FROM reporting_line_chain ch JOIN vis a ON a.oid = ch.ancestor_oid
                   WHERE ch.descendant_oid = v.oid AND ch.depth > 0 ORDER BY ch.depth ASC LIMIT 1) AS vparent
          FROM vis v)
        SELECT c.oid AS key, c.display_name AS label, c.display_name AS search, SUM(pe.usd) AS usd,
               EXISTS (SELECT 1 FROM vp k WHERE k.vparent = c.oid) AS has_reports
        FROM pe
        JOIN reporting_line_chain ch ON ch.descendant_oid = pe.eoid
        JOIN vp ON vp.oid = ch.ancestor_oid
        JOIN reporting_line c ON c.oid = vp.oid
        WHERE vp.vparent IS NOT DISTINCT FROM ${parent}::text
        GROUP BY c.oid, c.display_name
        HAVING SUM(pe.usd) <> 0`
        : sql`
        WITH pt AS (${source}),
        ${PERSON_ROWS}
        SELECT c.oid AS key, c.display_name AS label, c.display_name AS search, SUM(pe.usd) AS usd,
               EXISTS (SELECT 1 FROM reporting_line k WHERE k.parent_oid = c.oid) AS has_reports
        FROM pe
        JOIN reporting_line_chain ch ON ch.descendant_oid = pe.eoid
        JOIN reporting_line c ON c.oid = ch.ancestor_oid
        WHERE c.parent_oid IS NOT DISTINCT FROM ${parent}::text
        GROUP BY c.oid, c.display_name
        HAVING SUM(pe.usd) <> 0`
      : sql`
        WITH pt AS (${source}),
        ${PERSON_ROWS}
        SELECT ${JOB_FUNCTION_KEY_PREFIX}::text || rl.job_function AS key, rl.job_function AS label,
               rl.job_function AS search, SUM(pe.usd) AS usd, FALSE AS has_reports
        FROM pe
        JOIN reporting_line rl ON rl.oid = pe.eoid
        WHERE rl.job_function IS NOT NULL
        GROUP BY rl.job_function
        HAVING SUM(pe.usd) <> 0`
  const page = await fetchPeoplePage(tx, perPerson, pageReq, { carryRow: true })

  type Special = { key: string; label: string; note: string; usd: number }
  const specials: Special[] = []
  if (axis === 'manager' && parent) {
    if (ownUsd !== 0) {
      const name = trail[trail.length - 1]!.label
      specials.push({ key: `${OWN_SPEND_KEY_PREFIX}${parent}`, label: ownSpendLabel(name), note: `${name}’s own usage, not their reports’.`, usd: ownUsd })
    }
  } else {
    // why(invariant): a reason that holds no spend has no row, so every row on screen is a true statement about someone.
    if (guestUsd !== 0) specials.push({ key: GUEST_ACCOUNTS_KEY, label: GUEST_ACCOUNTS_LABEL, note: GUEST_ACCOUNTS_NOTE, usd: guestUsd })
    if (unmatchedUsd !== 0) specials.push({ key: NOT_MATCHED_KEY, label: NOT_MATCHED_LABEL, note: NOT_MATCHED_NOTE, usd: unmatchedUsd })
    if (notInDirUsd !== 0) specials.push({ key: NOT_IN_DIRECTORY_KEY, label: NOT_IN_DIRECTORY_LABEL, note: NOT_IN_DIRECTORY_NOTE, usd: notInDirUsd })
    if (outsideScopeUsd !== 0) specials.push({ key: OUTSIDE_SCOPE_KEY, label: OUTSIDE_SCOPE_LABEL, note: OUTSIDE_SCOPE_NOTE, usd: outsideScopeUsd })
    if (noJobFunctionUsd !== 0) specials.push({ key: NO_JOB_FUNCTION_KEY, label: NO_JOB_FUNCTION_LABEL, note: NO_JOB_FUNCTION_NOTE, usd: noJobFunctionUsd })
  }
  if (billed && topLevel) specials.push({ key: NOT_TIED_KEY, label: NOT_TIED_LABEL, note: NOT_TIED_NOTE, usd: notTiedUsd })

  const specialsUsd = specials.reduce((a, s) => a + s.usd, 0)
  const headlineUsd = page.meta.totalUsd + specialsUsd
  const spendClass = billed ? spendClassForMeasure('billed') : ('indicative' as const)
  const share = (usd: number) => (headlineUsd > 0 ? usd / headlineUsd : 0)

  const named: DriverRow[] = page.rows.map((r) => {
    const carried = (r.detail ?? {}) as { has_reports?: boolean }
    const usd = Number(r.usd)
    return {
      key: r.key,
      label: r.label ?? r.key,
      usd,
      sharePct: share(usd),
      spendClass,
      ...(billed ? {} : { indicativeReason: 'usage-not-yet-billed' as const }),
      ...(axis === 'manager' && carried.has_reports ? { dims: { has_reports: 'true' } } : {}),
    }
  })
  const showSpecials = !pageReq.after && !pageReq.q
  const rows: DriverRow[] = [
    ...named,
    ...(showSpecials
      ? specials.map((s) => ({
          key: s.key,
          label: s.label,
          note: s.note,
          usd: s.usd,
          sharePct: share(s.usd),
          spendClass,
          ...(billed ? {} : { indicativeReason: 'usage-not-yet-billed' as const }),
        }))
      : []),
  ]

  const people: PeoplePageMeta = {
    ...page.meta,
    total: page.meta.total + specials.length,
    matched: page.meta.matched + (pageReq.q ? 0 : specials.length),
    totalUsd: headlineUsd,
  }

  const directoryRead = num(sp?.people) > 0
  const field = sp?.field
  const fieldLabel = isJobFunctionField(field) ? JOB_FUNCTION_FIELD_LABELS[field] : JOB_FUNCTION_FIELD_LABELS.job_title

  let billedLane: BilledLaneMeta | undefined
  let chargebackCoverage: ChargebackCoverage | undefined
  if (billed) {
    const availability: BilledLaneAvailability =
      headlineUsd !== 0 || pooledPresent ? 'present' : sp?.derived ? 'none-in-scope' : 'no-data-yet'
    billedLane = { availability, billedUsd: headlineUsd, consumptionUsd: 0, arms: [] }
    chargebackCoverage = { providers: ['anthropic', ...(pooledPresent ? [GITHUB_POOLED] : [])], gaps }
  }

  return {
    axis,
    lens: billed ? 'chargeback' : 'usage',
    rows,
    headlineUsd,
    people,
    parent: parent ? trail[trail.length - 1]! : null,
    trail,
    directory: {
      read: directoryRead,
      builtAt: sp?.built_at ? new Date(sp.built_at).toISOString() : null,
      check: {
        startedAt: sp?.check_started ?? null,
        lastRunAt: sp?.check_last_run ?? null,
        cadence: sp?.check_cadence === 'week' || sp?.check_cadence === 'month' ? sp.check_cadence : null,
        now: req.now ?? new Date().toISOString(),
      },
    },
    jobFunctionFieldLabel: fieldLabel,
    measure: billed ? 'billed' : 'attributed',
    ...(billedLane ? { billedLane } : {}),
    ...(chargebackCoverage ? { chargebackCoverage } : {}),
  }
}

async function fetchTrail(tx: Tx, oid: string, viewerRoot: string | null, vis: SQL | null): Promise<ReportingLinePerson[]> {
  const rows = await tx.execute<{ oid: string; label: string }>(sql`
    WITH ${vis ? sql`vis AS MATERIALIZED (${vis})` : sql`vis AS (SELECT NULL::text AS oid WHERE FALSE)`}
    SELECT a.oid AS oid, a.display_name AS label
    FROM reporting_line_chain ch
    JOIN reporting_line a ON a.oid = ch.ancestor_oid
    WHERE ch.descendant_oid = ${oid}::text
      AND (${vis ? sql`a.oid IN (SELECT oid FROM vis)` : sql`TRUE`})
      AND (${viewerRoot}::text IS NULL OR EXISTS (
            SELECT 1 FROM reporting_line_chain v
             WHERE v.ancestor_oid = ${viewerRoot}::text AND v.descendant_oid = a.oid))
    ORDER BY ch.depth DESC`)
  return [...rows].map((r) => ({ oid: r.oid, label: r.label }))
}
