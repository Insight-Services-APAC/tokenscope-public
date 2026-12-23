import type { PostgresJsDatabase } from 'drizzle-orm/postgres-js'
import { sql, type SQL } from 'drizzle-orm'
import {
  UNASSIGNED_REGION_CODE,
  HOLDING_UNIT_TYPE,
} from '../../shared/placement/holding-nodes'
import { getReportingSnapshot } from '../governance/reporting-snapshot'
import { UNHOMED_CAUSES, type UnhomedCause } from '../../shared/usage/unhomed-causes'
import { billRowsSql } from './spend/billed'
import { chargeOf, incompleteFlag } from './spend/charge'
import type { ChargeGap } from '../../shared/usage/charge-gap'
import { OPENAI_BILL_PROVIDER } from '../../shared/usage/provider-capabilities'

export { UNHOMED_CAUSES } from '../../shared/usage/unhomed-causes'
export type { UnhomedCause } from '../../shared/usage/unhomed-causes'

type Db = Pick<PostgresJsDatabase<Record<string, never>>, 'execute'> & {
  transaction: <T>(fn: (tx: unknown) => Promise<T>) => Promise<T>
}

// why(rls): a failed statement aborts the request transaction, so each sub-read runs in a savepoint and returns null on failure
async function fallible<T>(db: Db, fn: (db: Db) => Promise<T>): Promise<T | null> {
  try {
    return await db.transaction(async (sp) => fn(sp as Db))
  } catch {
    return null
  }
}

const NUMERIC_ZERO = '0.000000'

export const UNHOMED_WORKLIST_CAP = 20

export const UNHOMED_HISTORY_MONTHS = 6

export interface UnhomedWindow {
  startIso: string
  endIso: string
}

// why(invariant): in this probe a null amount has no price at all, and chargeIncomplete says the amount is only the priced part.
export interface UnhomedCauseRow {
  cause: UnhomedCause
  usd: string | null
  chargeIncomplete?: ChargeGap
  countKind: 'teammates' | 'org-units' | 'provider-organisations' | 'days'
  count: number
  secondaryCount: number | null
  secondaryKind: 'teammates' | 'regions' | null
  placementFailure: boolean
}

export interface UnhomedWorklistRow {
  kind: 'teammate' | 'org-unit' | 'provider-organisation'
  label: string
  sublabel: string | null
  region: string | null
  usd: string | null
  chargeIncomplete?: ChargeGap
  headcount: number | null
}

export interface UnhomedWorklist {
  cause: UnhomedCause
  rows: UnhomedWorklistRow[]
  shown: number
  total: number
  shownUsd: string | null
  bucketUsd: string | null
  chargeIncomplete?: ChargeGap
}

export interface PlacementConfigCounters {
  activeCostOwningUnits: number
  unitsWithCostCentreCode: number
  activeOwners: number
  unitsWithActiveOwner: number
  ownersWithDirectoryIdentity: number
}

export interface UnhomedMonthRow {
  month: string
  state: 'measured' | 'no-spend' | 'not-measured'
  unhomedUsd: string | null
  // why(invariant): its own flag, because the unhomed part holds the OpenAI remainder without the people it is worked from.
  unhomedIncomplete?: ChargeGap
  chargeableUsd: string | null
  chargeIncomplete?: ChargeGap
  sharePct: number | null
  recorded: boolean | null
  selected: boolean
  partial: boolean
}

export interface UnhomedProbeResult {
  window: UnhomedWindow
  unhomedUsd: string | null
  chargeableUsd: string | null
  chargeIncomplete?: ChargeGap
  sourceRows: number
  causes: UnhomedCauseRow[]
  residualUsd: string
  reconciles: boolean
  worklists: UnhomedWorklist[]
  placementConfig: PlacementConfigCounters | null
  history: UnhomedMonthRow[]
  estateFirstMonth: string | null
}

function orZero(v: string | null | undefined): string {
  return v ?? NUMERIC_ZERO
}

function num(v: string | number | null | undefined): number {
  return v == null ? 0 : Number(v)
}

// why(invariant): the probe's money stays the exact text the database rounded; only a sum with nothing priced becomes null.
function amount(
  usd: string | null | undefined,
  priced: boolean | null | undefined,
  unpriced: string | number | null | undefined,
): { usd: string | null; chargeIncomplete?: ChargeGap } {
  const text = orZero(usd)
  const charge = chargeOf(text, priced, unpriced)
  return { usd: charge.usd === null ? null : text, ...incompleteFlag(charge) }
}

export function unhomedByMonthSql(startIso: string, endIso: string): SQL {
  const lines = billRowsSql({
    basis: 'charged',
    chargeable: true,
    window: { from: startIso, to: endIso, months: true },
    groupBy: ['month', 'unit', 'region', 'product'],
  })
  return sql`
    SELECT b.month AS period_month,
           COALESCE(SUM(b.usd) FILTER (WHERE b.cost_owning_unit_id IS NULL), 0) AS unhomed_usd,
           COALESCE(SUM(b.usd), 0) AS chargeable_usd,
           COALESCE(bool_and(b.priced) FILTER (WHERE b.cost_owning_unit_id IS NULL), TRUE) AS unhomed_priced,
           bool_and(b.priced) AS chargeable_priced,
           COALESCE(SUM(b.unpriced) FILTER (WHERE b.cost_owning_unit_id IS NULL), 0) AS unhomed_unpriced,
           SUM(b.unpriced) AS chargeable_unpriced,
           COUNT(*) AS source_rows
    FROM (${lines}) b
    GROUP BY b.month
  `
}

function teammateCauseSql(startIso: string, endIso: string): SQL {
  return sql`
    SELECT COALESCE(ta.usd, 0) AS usd, ta.priced, ta.unpriced, ta.teammate_id, t.org_unit_id AS home_unit_id, ou.region_id,
           CASE
             WHEN r.code = ${UNASSIGNED_REGION_CODE} THEN 'no-region'
             WHEN ou.unit_type = ${HOLDING_UNIT_TYPE} THEN 'region-no-unit'
             WHEN NOT EXISTS (
               SELECT 1 FROM org_unit anc
               WHERE ou.path <@ anc.path AND anc.region_id = ou.region_id
                 AND anc.is_cost_owning_unit = TRUE AND anc.retired_at IS NULL
             ) THEN 'no-cost-owning-ancestor'
           END AS cause
    FROM (${billRowsSql({ basis: 'charged', provider: ['anthropic', OPENAI_BILL_PROVIDER], window: { from: startIso, to: endIso }, scope: { where: sql`u.cost_owning_unit_id IS NULL` }, groupBy: ['person'] })}) ta
    JOIN teammate t ON t.id = ta.teammate_id
    JOIN org_unit ou ON ou.id = t.org_unit_id
    JOIN region r ON r.id = ou.region_id
  `
}

// why(invariant): OpenAI's bill less the matched people has no person and no Business Unit, so it is its own cause.
function unmatchedSql(startIso: string, endIso: string): SQL {
  return billRowsSql({ basis: 'charged', provider: OPENAI_BILL_PROVIDER, held: 'unmatched', window: { from: startIso, to: endIso }, groupBy: ['day'] })
}

function pooledUnhomedSql(startIso: string, endIso: string): SQL {
  return sql`
    SELECT b.provider_enterprise_id AS enterprise_id, b.provider_org_id AS org_id,
           SUM(
             COALESCE(b.license_net_usd, 0)
             + CASE WHEN NOT EXISTS (
                 SELECT 1 FROM copilot_overage_allocation coa
                 WHERE coa.provider_enterprise_id = b.provider_enterprise_id
                   AND coa.month = b.month
               ) THEN COALESCE(b.overage_net_usd, 0) ELSE 0 END
           ) AS usd
    FROM copilot_pool_bill b
    WHERE b.month >= ${startIso}::date AND b.month < ${endIso}::date
      AND b.cost_owning_unit_id IS NULL
    GROUP BY b.provider_enterprise_id, b.provider_org_id
    UNION ALL
    SELECT coa.provider_enterprise_id, NULL::uuid AS org_id, SUM(coa.allocated_usd) AS usd
    FROM copilot_overage_allocation coa
    WHERE coa.month >= ${startIso}::date AND coa.month < ${endIso}::date
      AND coa.cost_owning_unit_id IS NULL
    GROUP BY coa.provider_enterprise_id
  `
}

interface PeopleDrillRow {
  cause: UnhomedCause
  label: string
  sublabel: string | null
  region: string
  usd: string
  priced: boolean
  unpriced: number
  total: number
}
interface UnitDrillRow {
  label: string
  sublabel: string | null
  region: string
  usd: string
  priced: boolean
  unpriced: number
  headcount: number
  total: number
}
interface OrgDrillRow {
  label: string | null
  sublabel: string | null
  usd: string
  total: number
}
interface HistoryMoneyRow {
  month: string
  unhomed: string
  chargeable: string
  unhomed_priced: boolean
  chargeable_priced: boolean
  unhomed_unpriced: number
  chargeable_unpriced: number
  rows: string
}

interface SplitRow extends Record<string, unknown> {
  unhomed_usd: string
  chargeable_usd: string
  source_rows: string
  a_usd: string
  a_people: string
  c_usd: string
  c_people: string
  c_regions: string
  b_usd: string
  b_units: string
  b_people: string
  d_usd: string
  d_orgs: string
  residual_usd: string
  e_usd: string
  e_days: string
  unhomed_priced: boolean | null
  chargeable_priced: boolean | null
  a_priced: boolean | null
  b_priced: boolean | null
  c_priced: boolean | null
  e_priced: boolean | null
  unhomed_unpriced: string | null
  chargeable_unpriced: string | null
  a_unpriced: string | null
  b_unpriced: string | null
  c_unpriced: string | null
  e_unpriced: string | null
  people_rows: PeopleDrillRow[] | null
  unit_rows: UnitDrillRow[] | null
  org_rows: OrgDrillRow[] | null
  history_rows: HistoryMoneyRow[] | null
}

function monthKey(d: Date): string {
  return `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, '0')}`
}

function monthKeyFromDateString(v: string): string {
  return v.slice(0, 7)
}

function shiftMonth(month: string, offset: number): string {
  const [y, m] = month.split('-').map(Number) as [number, number]
  const d = new Date(Date.UTC(y, m - 1 + offset, 1))
  return monthKey(d)
}

function monthStartIso(month: string): string {
  return `${month}-01T00:00:00.000Z`
}

function monthEndIso(month: string): string {
  return `${shiftMonth(month, 1)}-01T00:00:00.000Z`
}

export async function computeUnhomedCauses(
  db: Db,
  window: UnhomedWindow,
  anchorMonth: string,
  now: Date = new Date(),
): Promise<UnhomedProbeResult> {
  const { startIso, endIso } = window
  const oldestHistoryMonth = shiftMonth(anchorMonth, -(UNHOMED_HISTORY_MONTHS - 1))

  const [split] = await db.execute<SplitRow>(sql`
    WITH by_month AS (${unhomedByMonthSql(startIso, endIso)}),
    totals AS (
      SELECT COALESCE(SUM(unhomed_usd), 0) AS unhomed,
             COALESCE(SUM(chargeable_usd), 0) AS chargeable,
             bool_and(unhomed_priced) AS unhomed_priced,
             bool_and(chargeable_priced) AS chargeable_priced,
             SUM(unhomed_unpriced) AS unhomed_unpriced,
             SUM(chargeable_unpriced) AS chargeable_unpriced,
             COALESCE(SUM(source_rows), 0) AS source_rows
      FROM by_month
    ),
    teammate_cause AS (${teammateCauseSql(startIso, endIso)}),
    teammate_agg AS (
      SELECT
        COALESCE(SUM(usd) FILTER (WHERE cause = 'no-region'), 0) AS a_usd,
        COUNT(DISTINCT teammate_id) FILTER (WHERE cause = 'no-region') AS a_people,
        COALESCE(SUM(usd) FILTER (WHERE cause = 'region-no-unit'), 0) AS c_usd,
        COUNT(DISTINCT teammate_id) FILTER (WHERE cause = 'region-no-unit') AS c_people,
        COUNT(DISTINCT region_id) FILTER (WHERE cause = 'region-no-unit') AS c_regions,
        COALESCE(SUM(usd) FILTER (WHERE cause = 'no-cost-owning-ancestor'), 0) AS b_usd,
        COUNT(DISTINCT home_unit_id) FILTER (WHERE cause = 'no-cost-owning-ancestor') AS b_units,
        COUNT(DISTINCT teammate_id) FILTER (WHERE cause = 'no-cost-owning-ancestor') AS b_people,
        bool_and(priced) FILTER (WHERE cause = 'no-region') AS a_priced,
        bool_and(priced) FILTER (WHERE cause = 'region-no-unit') AS c_priced,
        bool_and(priced) FILTER (WHERE cause = 'no-cost-owning-ancestor') AS b_priced,
        SUM(unpriced) FILTER (WHERE cause = 'no-region') AS a_unpriced,
        SUM(unpriced) FILTER (WHERE cause = 'region-no-unit') AS c_unpriced,
        SUM(unpriced) FILTER (WHERE cause = 'no-cost-owning-ancestor') AS b_unpriced
      FROM teammate_cause
    ),
    pooled AS (${pooledUnhomedSql(startIso, endIso)}),
    pooled_agg AS (
      SELECT COALESCE(SUM(usd), 0) AS d_usd,
             COUNT(DISTINCT COALESCE(org_id::text, 'enterprise:' || enterprise_id::text)) AS d_orgs
      FROM pooled
    ),
    unmatched_agg AS (
      SELECT COALESCE(SUM(usd), 0) AS e_usd, COUNT(*) AS e_days, bool_and(priced) AS e_priced, SUM(unpriced) AS e_unpriced
      FROM (${unmatchedSql(startIso, endIso)}) om
    ),
    people_ranked AS (
      SELECT tc.cause, tc.teammate_id, tc.usd, tc.priced, tc.unpriced,
             COALESCE(t.display_name, t.email) AS label,
             t.email AS sublabel,
             r.display_name || ' · ' || ou.display_name AS region,
             ROW_NUMBER() OVER (PARTITION BY tc.cause ORDER BY tc.usd DESC, tc.teammate_id) AS rn,
             COUNT(*) OVER (PARTITION BY tc.cause) AS cause_total
      FROM teammate_cause tc
      JOIN teammate t ON t.id = tc.teammate_id
      JOIN org_unit ou ON ou.id = tc.home_unit_id
      JOIN region r ON r.id = tc.region_id
      WHERE tc.cause IN ('no-region', 'region-no-unit')
    ),
    unit_agg AS (
      SELECT tc.home_unit_id, SUM(tc.usd) AS usd, bool_and(tc.priced) AS priced, SUM(tc.unpriced) AS unpriced, COUNT(DISTINCT tc.teammate_id) AS people
      FROM teammate_cause tc
      WHERE tc.cause = 'no-cost-owning-ancestor'
      GROUP BY tc.home_unit_id
    ),
    unit_ranked AS (
      SELECT ua.usd, ua.priced, ua.unpriced, ua.people, ou.id AS unit_id,
             ou.display_name AS label, ou.code AS sublabel, r.display_name AS region,
             ROW_NUMBER() OVER (ORDER BY ua.usd DESC, ou.id) AS rn,
             COUNT(*) OVER () AS unit_total
      FROM unit_agg ua
      JOIN org_unit ou ON ou.id = ua.home_unit_id
      JOIN region r ON r.id = ou.region_id
    ),
    org_agg AS (
      SELECT COALESCE(p.org_id::text, 'enterprise:' || p.enterprise_id::text) AS key,
             MIN(p.org_id::text) AS org_id, MIN(p.enterprise_id::text) AS enterprise_id,
             SUM(p.usd) AS usd
      FROM pooled p GROUP BY 1
    ),
    org_ranked AS (
      SELECT oa.key, oa.usd, po.display_name AS label, pe.display_name AS sublabel,
             ROW_NUMBER() OVER (ORDER BY oa.usd DESC, oa.key) AS rn,
             COUNT(*) OVER () AS org_total
      FROM org_agg oa
      LEFT JOIN provider_org po ON po.id = oa.org_id::uuid
      LEFT JOIN provider_enterprise pe ON pe.id = oa.enterprise_id::uuid
    ),
    history AS (${unhomedByMonthSql(monthStartIso(oldestHistoryMonth), monthEndIso(anchorMonth))})
    SELECT
      t.unhomed::numeric(14,6)::text     AS unhomed_usd,
      t.chargeable::numeric(14,6)::text  AS chargeable_usd,
      t.source_rows::text                AS source_rows,
      ta.a_usd::numeric(14,6)::text      AS a_usd,
      ta.a_people::text                  AS a_people,
      ta.c_usd::numeric(14,6)::text      AS c_usd,
      ta.c_people::text                  AS c_people,
      ta.c_regions::text                 AS c_regions,
      ta.b_usd::numeric(14,6)::text      AS b_usd,
      ta.b_units::text                   AS b_units,
      ta.b_people::text                  AS b_people,
      pa.d_usd::numeric(14,6)::text      AS d_usd,
      pa.d_orgs::text                    AS d_orgs,
      ua.e_usd::numeric(14,6)::text      AS e_usd,
      ua.e_days::text                    AS e_days,
      t.unhomed_priced, t.chargeable_priced, ta.a_priced, ta.b_priced, ta.c_priced, ua.e_priced,
      t.unhomed_unpriced::text AS unhomed_unpriced, t.chargeable_unpriced::text AS chargeable_unpriced,
      ta.a_unpriced::text AS a_unpriced, ta.b_unpriced::text AS b_unpriced, ta.c_unpriced::text AS c_unpriced, ua.e_unpriced::text AS e_unpriced,
      (t.unhomed - (ta.a_usd + ta.c_usd + ta.b_usd + pa.d_usd + ua.e_usd))::numeric(14,6)::text AS residual_usd,
      (SELECT json_agg(json_build_object(
                'cause', pr.cause, 'label', pr.label, 'sublabel', pr.sublabel,
                'region', pr.region, 'usd', pr.usd::numeric(14,6)::text, 'priced', pr.priced, 'unpriced', pr.unpriced,
                'total', pr.cause_total)
              ORDER BY pr.cause, pr.rn)
       FROM people_ranked pr WHERE pr.rn <= ${UNHOMED_WORKLIST_CAP})           AS people_rows,
      (SELECT json_agg(json_build_object(
                'label', ur.label, 'sublabel', ur.sublabel, 'region', ur.region,
                'usd', ur.usd::numeric(14,6)::text, 'priced', ur.priced, 'unpriced', ur.unpriced, 'headcount', ur.people,
                'total', ur.unit_total)
              ORDER BY ur.rn)
       FROM unit_ranked ur WHERE ur.rn <= ${UNHOMED_WORKLIST_CAP})             AS unit_rows,
      (SELECT json_agg(json_build_object(
                'label', orr.label, 'sublabel', orr.sublabel,
                'usd', orr.usd::numeric(14,6)::text, 'total', orr.org_total)
              ORDER BY orr.rn)
       FROM org_ranked orr WHERE orr.rn <= ${UNHOMED_WORKLIST_CAP})            AS org_rows,
      (SELECT json_agg(json_build_object(
                'month', h.period_month::text,
                'unhomed', h.unhomed_usd::numeric(14,6)::text,
                'chargeable', h.chargeable_usd::numeric(14,6)::text,
                'unhomed_priced', h.unhomed_priced, 'chargeable_priced', h.chargeable_priced,
                'unhomed_unpriced', h.unhomed_unpriced, 'chargeable_unpriced', h.chargeable_unpriced,
                'rows', h.source_rows::text))
       FROM history h)                                                          AS history_rows
    FROM totals t CROSS JOIN teammate_agg ta CROSS JOIN pooled_agg pa CROSS JOIN unmatched_agg ua
  `)

  const unhomed = amount(split?.unhomed_usd, split?.unhomed_priced, split?.unhomed_unpriced)
  const chargeable = amount(split?.chargeable_usd, split?.chargeable_priced, split?.chargeable_unpriced)
  const sourceRows = num(split?.source_rows)
  const residualUsd = orZero(split?.residual_usd)
  const reconciles = Number(residualUsd) === 0

  const causeRows: Record<UnhomedCause, Omit<UnhomedCauseRow, 'cause'>> = {
    'no-region': {
      ...amount(split?.a_usd, split?.a_priced, split?.a_unpriced),
      countKind: 'teammates',
      count: num(split?.a_people),
      secondaryCount: null,
      secondaryKind: null,
      placementFailure: true,
    },
    'region-no-unit': {
      ...amount(split?.c_usd, split?.c_priced, split?.c_unpriced),
      countKind: 'teammates',
      count: num(split?.c_people),
      secondaryCount: num(split?.c_regions),
      secondaryKind: 'regions',
      placementFailure: true,
    },
    'no-cost-owning-ancestor': {
      ...amount(split?.b_usd, split?.b_priced, split?.b_unpriced),
      countKind: 'org-units',
      count: num(split?.b_units),
      secondaryCount: num(split?.b_people),
      secondaryKind: 'teammates',
      placementFailure: true,
    },
    'pooled-copilot': {
      usd: orZero(split?.d_usd),
      countKind: 'provider-organisations',
      count: num(split?.d_orgs),
      secondaryCount: null,
      secondaryKind: null,
      placementFailure: false,
    },
    'openai-unmatched': {
      ...amount(split?.e_usd, split?.e_priced, split?.e_unpriced),
      countKind: 'days',
      count: num(split?.e_days),
      secondaryCount: null,
      secondaryKind: null,
      placementFailure: false,
    },
  }
  // why(provider): the OpenAI cause is listed only when a charged OpenAI bill left something unmatched.
  const causes: UnhomedCauseRow[] = UNHOMED_CAUSES.map((cause) => ({ cause, ...causeRows[cause] })).filter(
    (c) => c.cause !== 'openai-unmatched' || c.count > 0,
  )

  const sumUsd = (rows: { usd: string | null }[]) =>
    rows.reduce((acc, r) => acc + Math.round(Number(r.usd ?? 0) * 1e6), 0)
  const build = (
    cause: UnhomedCause,
    rows: UnhomedWorklistRow[],
    total: number,
  ): UnhomedWorklist => ({
    cause,
    rows,
    shown: rows.length,
    total,
    shownUsd: amount((sumUsd(rows) / 1e6).toFixed(6), !rows.some((r) => r.chargeIncomplete), 0).usd,
    bucketUsd: causeRows[cause].usd,
    ...(causeRows[cause].chargeIncomplete ? { chargeIncomplete: causeRows[cause].chargeIncomplete } : {}),
  })

  const people = split?.people_rows ?? []
  const units = split?.unit_rows ?? []
  const orgs = split?.org_rows ?? []

  const worklists: UnhomedWorklist[] = []
  for (const c of ['no-region', 'region-no-unit'] as const) {
    const rows = people.filter((r) => r.cause === c)
    worklists.push(
      build(
        c,
        rows.map((r) => ({
          kind: 'teammate' as const,
          label: r.label,
          sublabel: r.sublabel,
          region: r.region,
          ...amount(r.usd, r.priced, r.unpriced),
          headcount: null,
        })),
        num(rows[0]?.total),
      ),
    )
  }
  worklists.push(
    build(
      'no-cost-owning-ancestor',
      units.map((r) => ({
        kind: 'org-unit' as const,
        label: r.label,
        sublabel: r.sublabel,
        region: r.region,
        ...amount(r.usd, r.priced, r.unpriced),
        headcount: num(r.headcount),
      })),
      num(units[0]?.total),
    ),
  )
  worklists.push(
    build(
      'pooled-copilot',
      orgs.map((r) => ({
        kind: 'provider-organisation' as const,
        label: r.label ?? 'Enterprise residual (no organisation on the invoice)',
        sublabel: r.sublabel,
        region: null,
        usd: r.usd,
        headcount: null,
      })),
      num(orgs[0]?.total),
    ),
  )

  const placementConfig = await loadPlacementConfig(db)
  const estateFirstMonth = await loadEstateFirstMonth(db)
  const history = await buildHistory(
    db,
    split?.history_rows ?? [],
    anchorMonth,
    estateFirstMonth,
    now,
  )

  return {
    window,
    unhomedUsd: unhomed.usd,
    chargeableUsd: chargeable.usd,
    ...(chargeable.chargeIncomplete ? { chargeIncomplete: chargeable.chargeIncomplete } : {}),
    sourceRows,
    causes,
    residualUsd,
    reconciles,
    worklists,
    placementConfig,
    history,
    estateFirstMonth,
  }
}

async function loadPlacementConfig(db: Db): Promise<PlacementConfigCounters | null> {
  return fallible(db, async (tx) => {
    const [row] = await tx.execute<{
      active_units: string
      with_code: string
      owners: string
      owned_units: string
      owners_with_identity: string
    }>(sql`
      SELECT
        (SELECT COUNT(*)::text FROM org_unit
          WHERE is_cost_owning_unit AND retired_at IS NULL) AS active_units,
        (SELECT COUNT(*)::text FROM org_unit
          WHERE is_cost_owning_unit AND retired_at IS NULL AND cost_centre_code IS NOT NULL) AS with_code,
        (SELECT COUNT(DISTINCT co.teammate_id)::text FROM cou_owner co
          JOIN org_unit ou ON ou.id = co.org_unit_id
          WHERE co.revoked_at IS NULL AND ou.is_cost_owning_unit AND ou.retired_at IS NULL) AS owners,
        (SELECT COUNT(DISTINCT co.org_unit_id)::text FROM cou_owner co
          JOIN org_unit ou ON ou.id = co.org_unit_id
          WHERE co.revoked_at IS NULL AND ou.is_cost_owning_unit AND ou.retired_at IS NULL) AS owned_units,
        (SELECT COUNT(DISTINCT co.teammate_id)::text FROM cou_owner co
          JOIN org_unit ou ON ou.id = co.org_unit_id
          JOIN teammate t ON t.id = co.teammate_id
          WHERE co.revoked_at IS NULL AND ou.is_cost_owning_unit AND ou.retired_at IS NULL
            AND t.entra_oid NOT LIKE 'bill:%' AND t.entra_oid NOT LIKE 'provisional:%') AS owners_with_identity
    `)
    if (!row) return null
    return {
      activeCostOwningUnits: num(row.active_units),
      unitsWithCostCentreCode: num(row.with_code),
      activeOwners: num(row.owners),
      unitsWithActiveOwner: num(row.owned_units),
      ownersWithDirectoryIdentity: num(row.owners_with_identity),
    }
  })
}

async function loadEstateFirstMonth(db: Db): Promise<string | null> {
  return fallible(db, async (tx) => {
    const [row] = await tx.execute<{ first_month: string | null }>(sql`
      SELECT LEAST(
        (SELECT date_trunc('month', MIN(a.date))::date FROM actual_spend a),
        (SELECT MIN(b.month) FROM copilot_pool_bill b),
        (SELECT MIN(b.month) FROM (${billRowsSql({ basis: 'charged', provider: OPENAI_BILL_PROVIDER, window: null, groupBy: ['month'] })}) b)
      )::text AS first_month
    `)
    return row?.first_month ? monthKeyFromDateString(row.first_month) : null
  })
}

async function buildHistory(
  db: Db,
  moneyRows: HistoryMoneyRow[],
  anchorMonth: string,
  estateFirstMonth: string | null,
  now: Date,
): Promise<UnhomedMonthRow[]> {
  const byMonth = new Map<string, HistoryMoneyRow>()
  for (const r of moneyRows) {
    byMonth.set(monthKeyFromDateString(r.month), r)
  }

  const currentMonth = monthKey(now)
  const out: UnhomedMonthRow[] = []
  for (let i = 0; i < UNHOMED_HISTORY_MONTHS; i++) {
    const month = shiftMonth(anchorMonth, -i)
    const hit = byMonth.get(month)
    const chargeable = hit ? Number(hit.chargeable) : 0
    const unhomed = hit ? Number(hit.unhomed) : 0

    const read = await fallible(db, async (tx) => ({ snap: await getReportingSnapshot(tx, month) }))
    const recorded: boolean | null = read === null ? null : read.snap !== null

    let state: UnhomedMonthRow['state']
    if (estateFirstMonth === null || month < estateFirstMonth) state = 'not-measured'
    else if (num(hit?.rows) === 0) state = 'no-spend'
    else state = 'measured'

    const all = amount(hit?.chargeable, hit?.chargeable_priced, hit?.chargeable_unpriced)
    const open = amount(hit?.unhomed, hit?.unhomed_priced, hit?.unhomed_unpriced)
    out.push({
      month,
      state,
      unhomedUsd: state === 'measured' ? open.usd : null,
      chargeableUsd: state === 'measured' ? all.usd : null,
      ...(state === 'measured' && all.chargeIncomplete ? { chargeIncomplete: all.chargeIncomplete } : {}),
      ...(state === 'measured' && open.chargeIncomplete ? { unhomedIncomplete: open.chargeIncomplete } : {}),
      // why(invariant): a share of an amount that lacks a price is no share.
      sharePct: state === 'measured' && chargeable !== 0 && !all.chargeIncomplete && !open.chargeIncomplete ? (unhomed / chargeable) * 100 : null,
      recorded,
      selected: month === anchorMonth,
      partial: month >= currentMonth,
    })
  }
  return out
}
