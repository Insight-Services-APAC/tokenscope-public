import { sql } from 'drizzle-orm'
import type { PostgresJsDatabase } from 'drizzle-orm/postgres-js'
import type * as schema from '../../drizzle/schema'
import { healthAlertSentence } from '../../shared/alerts/admin-health-sentences'
import { ADMIN_ALERT_MENUS, ALERT_MENU_PAGES, type AlertListLine } from '../../shared/alerts/menus'
import {
  OVERVIEW_ROWS,
  isFlowing,
  type AdminOverview,
  type OverviewNeed,
  type OverviewProviderRead,
  type OverviewScope,
} from '../../shared/admin/overview'
import type { ServerClock } from '../../shared/reports/clock'
import { countsForViewer, listForViewer } from '../alerts'
import { listedPersonSql } from '../db/person-facts'
import { addDaysIso, expectedSources } from '../billed/billed-settled'
import type { BilledCoverageProvider } from '../billed/billed-classes'
import { ANTHROPIC_REVISION_WINDOW_DAYS, githubUsageSource } from '../usage/source-observation'
import { loadOrgSetupDecisions } from '../reconciliation/org-setup-read'
import { loadOrgSetupSettings } from '../reconciliation/org-setup-store'
import { activeProjectPredicate, projectWithoutLiveBudgetPredicate } from '../db/project-predicates'
import { goLiveChecklist } from '../../shared/admin/go-live'
import { loadAdoptionByUnit } from './adoption'
import { untiedRightsNeed } from './untied-rights'

type Db = PostgresJsDatabase<typeof schema>

export interface OverviewViewer {
  role: string
  regionId: string
}

const PROVIDER_READS: ReadonlyArray<{ provider: 'anthropic' | 'github'; label: string; coverage: BilledCoverageProvider }> = [
  { provider: 'anthropic', label: 'Anthropic', coverage: 'anthropic' },
  { provider: 'github', label: 'GitHub Copilot', coverage: 'github' },
]

function orderedMenus() {
  const order = Object.keys(OVERVIEW_ROWS)
  return [...ADMIN_ALERT_MENUS].filter((m) => order.includes(m)).sort((a, b) => order.indexOf(a) - order.indexOf(b))
}

function overviewLine(menu: string, line: AlertListLine): string {
  return menu === 'admin-diagnostics' ? healthAlertSentence(line).replace(/\.$/, '') : line.line
}

async function loadNeeds(db: Db, viewer: OverviewViewer, clock: ServerClock, financeCodes: FinanceCodeCounts): Promise<OverviewNeed[]> {
  const counts = await countsForViewer(db)
  const needs: OverviewNeed[] = []
  const untied = await untiedRightsNeed(db, viewer.role === 'platform-admin' ? null : viewer.regionId, clock.now)
  if (untied) needs.push(untied)
  for (const menu of orderedMenus()) {
    const n = counts[menu] ?? 0
    const row = OVERVIEW_ROWS[menu]
    if (n <= 0 || !row) continue
    const lines = await listForViewer(db, menu)
    const first = lines[0] ? overviewLine(menu, lines[0]) : null
    needs.push({
      key: menu,
      label: row.label(n),
      detail: first && lines.length > 1 ? `${first} and ${lines.length - 1} more` : first,
      count: n,
      action: { label: row.action, to: ALERT_MENU_PAGES[menu].to },
    })
  }
  if (viewer.role === 'platform-admin') {
    const settings = await loadOrgSetupSettings(db)
    if (!settings.top) {
      needs.push({
        key: 'org-setup',
        label: 'Placement not started',
        detail: 'Pick the top of the organisation so people can be placed.',
        count: 1,
        action: { label: 'Start', to: '/admin/org-setup' },
      })
    } else {
      const { decisions } = await loadOrgSetupDecisions(db, { today: clock.today })
      if (decisions.length > 0) {
        needs.push({
          key: 'org-setup',
          label: decisions.length === 1 ? '1 placement decision open' : `${decisions.length} placement decisions open`,
          detail: decisions[0]!.title,
          count: decisions.length,
          action: { label: 'Decide', to: '/admin/org-setup' },
        })
      }
    }
  }
  const financeCode = financeCodeNeed(financeCodes, viewer)
  if (financeCode) needs.push(financeCode)
  return needs
}

interface FinanceCodeCounts {
  missing: number
  inUse: boolean
}

// why(rbac): the missing count is the viewer's region (RLS does not run for this connection), the way the page's other counts are; whether the installation uses finance codes at all is read across every region, since that only says the nudge applies.
async function loadFinanceCodeCounts(db: Db, viewer: OverviewViewer): Promise<FinanceCodeCounts> {
  const regionId = viewer.role === 'platform-admin' ? null : viewer.regionId
  const rows = await db.execute<{ missing: number; total: number }>(sql`
    SELECT COUNT(*) FILTER (WHERE finance_code IS NULL ${regionId ? sql`AND region_id = ${regionId}::uuid` : sql``})::int AS missing,
           COUNT(*) FILTER (WHERE finance_code IS NOT NULL)::int AS total
    FROM org_unit
    WHERE is_cost_owning_unit AND retired_at IS NULL`)
  const r = [...rows][0]
  return { missing: r?.missing ?? 0, inUse: (r?.total ?? 0) > 0 }
}

function financeCodeNeed(counts: FinanceCodeCounts, viewer: OverviewViewer): OverviewNeed | null {
  if (counts.missing <= 0 || !counts.inUse) return null
  const regionId = viewer.role === 'platform-admin' ? null : viewer.regionId
  return {
    key: 'finance-code',
    label: counts.missing === 1 ? '1 Business Unit has no finance code' : `${counts.missing} Business Units have no finance code`,
    detail: 'The finance ledger download leaves the code empty for them.',
    count: counts.missing,
    action: { label: 'Open', to: regionId ? `/admin/regions/${regionId}` : '/admin/regions' },
  }
}

// why(rbac): rate cards and projects are counted in the viewer's region (a global rate card counts everywhere), written in the SQL because RLS does not run for this connection.
async function loadGoLiveCounts(db: Db, scope: OverviewScope, clock: ServerClock) {
  const rows = await db.execute<{ rate_cards: number; active_projects: number; without_budget: number; units: number }>(sql`
    SELECT
      (SELECT COUNT(*)::int FROM rate_card rc
        WHERE rc.retired_at IS NULL AND rc.effective @> ${clock.now}::timestamptz
          ${scope.regionId ? sql`AND (rc.region_id IS NULL OR rc.region_id = ${scope.regionId}::uuid)` : sql``}) AS rate_cards,
      (SELECT COUNT(*)::int FROM project p
        WHERE ${activeProjectPredicate('p', clock.now)}
          ${scope.regionId ? sql`AND p.region_id = ${scope.regionId}::uuid` : sql``}) AS active_projects,
      (SELECT COUNT(*)::int FROM project p
        WHERE ${activeProjectPredicate('p', clock.now)}
          ${scope.regionId ? sql`AND p.region_id = ${scope.regionId}::uuid` : sql``}
          AND ${projectWithoutLiveBudgetPredicate('p', clock.now)}) AS without_budget,
      (SELECT COUNT(*)::int FROM org_unit ou
        WHERE ou.is_cost_owning_unit AND ou.retired_at IS NULL
          ${scope.regionId ? sql`AND ou.region_id = ${scope.regionId}::uuid` : sql``}) AS units`)
  const r = [...rows][0]
  return {
    rateCardsInForce: r?.rate_cards ?? 0,
    activeProjects: r?.active_projects ?? 0,
    activeProjectsWithoutBudget: r?.without_budget ?? 0,
    businessUnits: r?.units ?? 0,
  }
}

async function loadScope(db: Db, viewer: OverviewViewer): Promise<OverviewScope> {
  if (viewer.role === 'platform-admin') return { kind: 'all', regionId: null, name: 'all regions' }
  const rows = await db.execute<{ display_name: string }>(sql`
    SELECT display_name FROM region WHERE id = ${viewer.regionId}::uuid`)
  return { kind: 'region', regionId: viewer.regionId, name: [...rows][0]?.display_name ?? 'your region' }
}

async function loadFlow(db: Db, scope: OverviewScope, clock: ServerClock): Promise<AdminOverview['flow']> {
  const regionFilter = scope.regionId
    ? sql`WHERE teammate_id IN (SELECT id FROM teammate WHERE region_id = ${scope.regionId}::uuid)`
    : sql``
  const usageRows = await db.execute<{ last_usage: string | null }>(sql`
    SELECT to_char(MAX(ts_event) AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS last_usage
    FROM attribution_record ${regionFilter}`)
  const usageLastSeen = [...usageRows][0]?.last_usage ?? null

  // why(provider): a provider read is good only when every expected source has a pull recorded, and is as old as the oldest of them.
  const since = addDaysIso(clock.today, -ANTHROPIC_REVISION_WINDOW_DAYS)
  const providers: OverviewProviderRead[] = []
  for (const p of PROVIDER_READS) {
    const rows = await db.execute<{ expected: number; seen: number; oldest: string | null; newest: string | null }>(sql`
      WITH expected AS (
        ${expectedSources(p.coverage, since)}
        ${p.provider === 'github' ? sql`UNION SELECT ${githubUsageSource('')} || external_id FROM provider_enterprise WHERE provider = 'github' AND reconciliation_mode = 'reconciled'` : sql``}
      )
      SELECT COUNT(*)::int AS expected, COUNT(o.observed_at)::int AS seen,
             to_char(MIN(o.observed_at) AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS oldest,
             to_char(MAX(o.observed_at) AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS newest
        FROM expected e
        LEFT JOIN provider_source_observation o ON o.kind = 'pull' AND o.source = e.source`)
    const r = [...rows][0]
    if (!r || r.expected === 0) continue
    providers.push({
      provider: p.provider,
      label: p.label,
      lastGoodRead: r.seen === r.expected ? r.oldest : null,
      sourcesExpected: r.expected,
      sourcesPulled: r.seen,
      newestPull: r.newest,
    })
  }
  return {
    flowing: isFlowing(clock.now, usageLastSeen, providers),
    usageLastSeen,
    providers,
    settledThrough: clock.settledThrough,
  }
}

async function loadFacts(db: Db, scope: OverviewScope, clock: ServerClock): Promise<AdminOverview['facts']> {
  const monthStart = `${clock.today.slice(0, 7)}-01`
  const people = await db.execute<{ n: number }>(sql`
    SELECT COUNT(*)::int AS n FROM teammate t
    WHERE t.is_active = TRUE AND ${listedPersonSql(sql`t`)}
      ${scope.regionId ? sql`AND t.region_id = ${scope.regionId}::uuid` : sql``}`)
  const usable = monthStart <= clock.settledThrough
  let using = 0
  let spend = 0
  if (usable) {
    const usage = await db.execute<{ people: number; spend: string }>(sql`
      SELECT COUNT(DISTINCT u.teammate_id)::int AS people, COALESCE(SUM(u.cost_usd), 0)::text AS spend
      FROM v_usage_rollup_current u
      WHERE u.day >= ${monthStart}::date AND u.day <= ${clock.settledThrough}::date
        AND u.identity_state IS DISTINCT FROM 'provisional'
        ${scope.regionId ? sql`AND u.region_id = ${scope.regionId}::uuid` : sql``}`)
    const r = [...usage][0]
    using = r?.people ?? 0
    spend = Number(r?.spend ?? 0)
  }
  return {
    teammates: [...people][0]?.n ?? 0,
    usingAiThisMonth: using,
    spendThisMonthUsd: spend,
    month: clock.today.slice(0, 7),
    through: usable ? clock.settledThrough : null,
  }
}

export async function loadAdminOverview(db: Db, viewer: OverviewViewer, clock: ServerClock): Promise<AdminOverview> {
  const scope = await loadScope(db, viewer)
  const financeCodes = await loadFinanceCodeCounts(db, viewer)
  const needs = await loadNeeds(db, viewer, clock, financeCodes)
  const flow = await loadFlow(db, scope, clock)
  const facts = await loadFacts(db, scope, clock)
  const adoption = await loadAdoptionByUnit(db, scope, clock)
  const counts = await loadGoLiveCounts(db, scope, clock)
  const goLive = goLiveChecklist({
    nowIso: clock.now,
    regionId: scope.regionId,
    platform: viewer.role === 'platform-admin',
    providers: flow.providers,
    usageLastSeen: flow.usageLastSeen,
    businessUnits: counts.businessUnits,
    peopleWithoutUnit: adoption.units.find((u) => u.unitId === null)?.people ?? 0,
    financeCodes,
    rateCardsInForce: counts.rateCardsInForce,
    activeProjects: counts.activeProjects,
    activeProjectsWithoutBudget: counts.activeProjectsWithoutBudget,
  })
  return { checkedAt: clock.now, scope, needs, flow, facts, goLive, adoption }
}
