import type { PostgresJsDatabase } from 'drizzle-orm/postgres-js'
import { sql } from 'drizzle-orm'
import { consola } from 'consola'
import type * as schema from '../../drizzle/schema'
import { copilotChargebackEnabled } from '../reports/copilot-mode'
import {
  GithubCopilotClient,
  type GithubBillingUsageItem,
} from '../reconciliation/adapters/github-client'
import { GithubAppAuth } from '../reconciliation/adapters/github-app-auth'
import { resolveEnterpriseCredential } from '../reconciliation/credentials'
import { loadGovernanceResolutionContext, resolveGithubVerdict } from '../governance/verdict'
import { reportCondition, clearUnseen, startRun } from '../alerts'
import { advisoryXactLock } from '../db/advisory-lock'
import {
  CopilotOverageConservationError,
  persistCopilotOverageAllocation,
  type PersistCopilotOverageAllocationResult,
} from '../governance/copilot-overage-allocation'
import { codeOf, firstInCauseChain } from '../utils/redact-probe-error'
import { recordSourceObserved } from '../usage/source-observation'
import { copilotBillSource } from '../billed/billed-settled'
import { groupRepoSpend } from '../reconciliation/copilot-repo-names'

type Db = PostgresJsDatabase<typeof schema>

export type BillingReportClient = Pick<GithubCopilotClient, 'getEnterpriseBillingUsage'>

const AI_CREDIT_SKU = /ai[\s_-]?credit|coding[\s_-]?agent|padawan|cloud[\s_-]?agent|premium[\s_-]?request/i
const LICENSE_SKU = /copilot[\s_-]+(?:enterprise|(?:for[\s_-]+)?business|standalone)/i
const COPILOT_AGENT_PRODUCT_ALIASES = /coding[\s_-]?agent|padawan|cloud[\s_-]?agent/i
const COPILOT_PRODUCT = new RegExp(`copilot|${COPILOT_AGENT_PRODUCT_ALIASES.source}`, 'i')

function isCopilotLine(it: GithubBillingUsageItem): boolean {
  const product = (it.product ?? '').trim()
  if (product) return COPILOT_PRODUCT.test(product)
  return COPILOT_PRODUCT.test(it.sku ?? '')
}

export interface OrgBillAgg {
  licenseNetUsd: number | null
  overageNetUsd: number
  unclassifiedNetUsd: number
  includedAllowanceUsd: number
  usageGrossUsd: number
  seats: number | null
}

function num(v: unknown): number {
  return typeof v === 'number' && Number.isFinite(v) ? v : 0
}

export function aggregateOrgBill(
  items: GithubBillingUsageItem[],
  ignoredProducts?: Record<string, number>,
): OrgBillAgg {
  let licenseNet: number | null = null
  let overageNet = 0
  let unclassifiedNet = 0
  let included = 0
  let usageGross = 0
  // why(provider): GitHub prices each name's lines by their own quantity, so the seats of an organisation's old and new name add up as their money does.
  const seatsByName = new Map<string, number>()
  for (const it of items) {
    if (!isCopilotLine(it)) {
      if (ignoredProducts) {
        const key = (it.product ?? '').trim() || '(no product)'
        ignoredProducts[key] = (ignoredProducts[key] ?? 0) + num(it.netAmount)
      }
      continue
    }
    const label = `${it.product ?? ''} ${it.sku ?? ''}`
    if (AI_CREDIT_SKU.test(label)) {
      overageNet += num(it.netAmount)
      included += num(it.discountAmount)
      usageGross += num(it.grossAmount)
    } else if (LICENSE_SKU.test(label)) {
      licenseNet = (licenseNet ?? 0) + num(it.netAmount)
      const name = (it.organizationName ?? '').trim().toLowerCase()
      seatsByName.set(name, Math.max(seatsByName.get(name) ?? 0, num(it.quantity)))
    } else {
      unclassifiedNet += num(it.netAmount)
    }
  }
  return {
    licenseNetUsd: licenseNet,
    overageNetUsd: overageNet,
    unclassifiedNetUsd: unclassifiedNet,
    includedAllowanceUsd: included,
    usageGrossUsd: usageGross,
    seats: seatsByName.size > 0 ? [...seatsByName.values()].reduce((a, n) => a + n, 0) : null,
  }
}

export function copilotRawNetUsd(items: GithubBillingUsageItem[]): number {
  return items.reduce((a, it) => (isCopilotLine(it) ? a + num(it.netAmount) : a), 0)
}

function c1DeltaUsd(agg: OrgBillAgg, items: GithubBillingUsageItem[]): number {
  const columns = (agg.licenseNetUsd ?? 0) + agg.overageNetUsd + agg.unclassifiedNetUsd
  return columns - copilotRawNetUsd(items)
}

function hasContent(a: OrgBillAgg): boolean {
  return (
    a.licenseNetUsd !== null ||
    a.overageNetUsd !== 0 ||
    a.unclassifiedNetUsd !== 0 ||
    a.usageGrossUsd > 0 ||
    (a.seats ?? 0) > 0
  )
}

function isUnsettled(a: OrgBillAgg): boolean {
  return a.licenseNetUsd === null && a.usageGrossUsd > 0
}

function normalizeUnsettled(a: OrgBillAgg): OrgBillAgg {
  if (
    a.usageGrossUsd > 0 &&
    (a.licenseNetUsd ?? 0) <= 0 &&
    a.overageNetUsd <= 0 &&
    a.unclassifiedNetUsd <= 0
  ) {
    return { ...a, licenseNetUsd: null }
  }
  return a
}

function foldResidual(dst: OrgBillAgg, src: OrgBillAgg): void {
  if (src.licenseNetUsd !== null) dst.licenseNetUsd = (dst.licenseNetUsd ?? 0) + src.licenseNetUsd
  dst.overageNetUsd += src.overageNetUsd
  dst.unclassifiedNetUsd += src.unclassifiedNetUsd
  dst.includedAllowanceUsd += src.includedAllowanceUsd
  dst.usageGrossUsd += src.usageGrossUsd
  if (src.seats !== null) dst.seats = (dst.seats ?? 0) + src.seats
}

function n6(v: number | null): string | null {
  return v === null ? null : v.toFixed(6)
}

interface MonthKey {
  monthStart: string
  year: number
  month: number
}

export function billingMonths(now: Date, monthsBack: number): MonthKey[] {
  const out: MonthKey[] = []
  for (let i = 0; i <= monthsBack; i++) {
    const d = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - i, 1))
    const year = d.getUTCFullYear()
    const month = d.getUTCMonth() + 1
    out.push({ monthStart: `${year}-${String(month).padStart(2, '0')}-01`, year, month })
  }
  return out
}

export interface CopilotPoolBillOptions {
  now?: Date
  clientOverride?: BillingReportClient
  monthsBack?: number
  enterpriseId?: string
  explicitMonths?: string[]
}

export interface CopilotPoolBillResult {
  enterprisesConsidered: number
  enterprisesRun: number
  enterprisesSkippedNoCredential: number
  enterprisesErrored: number
  readFailureStatuses: string
  failureReasons: string
  monthsProcessed: number
  orgRowsWritten: number
  residualRowsWritten: number
  orgsExemptSkipped: number
  unsettledOrgMonths: number
  unclassifiedOrgMonths: number
  alertsEmitted: number
  ignoredProducts: Record<string, Record<string, number>>
  overageAllocationsComputed: number
  overageAllocationsUnallocated: number
}

// why(provider): a GitHub client error carries the endpoint, status and GitHub's message in data.detail; its own message is only "Bad Gateway".
function upstreamDetail(err: unknown): string | null {
  const detail = (err as { data?: { detail?: unknown } } | null)?.data?.detail
  return typeof detail === 'string' ? detail : null
}

function httpStatusOf(err: unknown): string | undefined {
  const detail = upstreamDetail(err)
  return detail === null ? undefined : /returned HTTP (\d{3})(?!\d)/.exec(detail)?.[1]
}

const CODE_SHAPE = /^[A-Z0-9_]{2,40}$/
const NAME_SHAPE = /^[A-Z][A-Za-z0-9]{0,63}$/
const PATH_SHAPE = /^[A-Za-z_][A-Za-z0-9_]{0,40}$/
const DB_OBJECT_SHAPE = /^[A-Za-z_][A-Za-z0-9_]{0,62}$/
const TOKEN_LIKE = /gh[a-z]_|github_pat_|bearer/i

function allowed(v: unknown, shape: RegExp): string | null {
  return typeof v === 'string' && shape.test(v) && !TOKEN_LIKE.test(v) ? v : null
}

function zodPathOf(err: unknown): string | null {
  const e = err as { name?: unknown; issues?: unknown } | null
  if (!e || typeof e.name !== 'string' || !e.name.endsWith('ZodError') || !Array.isArray(e.issues)) return null
  const path = (e.issues[0] as { path?: unknown } | undefined)?.path
  if (!Array.isArray(path) || path.length === 0) return '(root)'
  return path.map((p) => (Number.isInteger(p) ? String(p) : (allowed(p, PATH_SHAPE) ?? '?'))).join('.')
}

function dbObjectOf(err: unknown): string | null {
  for (const field of ['constraint_name', 'table_name', 'column_name']) {
    const name = allowed(firstInCauseChain(err, field), DB_OBJECT_SHAPE)
    if (name) return name
  }
  return null
}

function classOf(err: unknown): string {
  const status = httpStatusOf(err)
  if (status) return `HTTP ${status}`
  const zodPath = zodPathOf(err)
  if (zodPath !== null) return `ZodError ${zodPath}`
  const code = allowed(codeOf(err), CODE_SHAPE)
  if (code) {
    const object = dbObjectOf(err)
    return object ? `code ${code} ${object}` : `code ${code}`
  }
  return allowed((err as { name?: unknown } | null)?.name, NAME_SHAPE) ?? 'unknown'
}

// why(security): a failure reason names a class only (HTTP status, schema path, SQLSTATE and the database object,
// or error name), each part from an allowlist, never message text, SQL or parameters, which carry bill items and
// can carry tokens.
export function failureClass(err: unknown): string {
  try {
    return classOf(err)
  } catch {
    return 'unknown'
  }
}

interface OrgGroup {
  orgName: string
  names: Set<string>
  items: GithubBillingUsageItem[]
}

interface RegisteredOrg {
  id: string
  costOwningUnitId: string | null
}

interface OrgRegistry {
  byName: Map<string, RegisteredOrg>
  registeredCount: number
}

async function loadOrgRegistry(db: Db, enterpriseId: string): Promise<OrgRegistry> {
  const rows = await db.execute<{
    id: string
    external_org_id: string
    display_name: string | null
    cost_owning_unit_id: string | null
  }>(sql`
    SELECT id::text AS id, external_org_id, display_name, cost_owning_unit_id::text AS cost_owning_unit_id
    FROM provider_org
    WHERE provider = 'github' AND provider_enterprise_id = ${enterpriseId}::uuid
  `)
  const byName = new Map<string, RegisteredOrg>()
  for (const r of rows) {
    byName.set(r.external_org_id.toLowerCase(), { id: r.id, costOwningUnitId: r.cost_owning_unit_id })
  }
  for (const r of rows) {
    const dn = (r.display_name ?? '').trim().toLowerCase()
    if (!dn || byName.has(dn)) continue
    byName.set(dn, { id: r.id, costOwningUnitId: r.cost_owning_unit_id })
  }
  return { byName, registeredCount: rows.length }
}

async function billingClientFor(db: Db, externalId: string): Promise<BillingReportClient | null> {
  const credential = await resolveEnterpriseCredential(db, { provider: 'github', externalId })
  if (!credential) return null
  return credential.kind === 'github-app'
    ? GithubCopilotClient.withApp(externalId, new GithubAppAuth(credential.appId!, credential.value))
    : GithubCopilotClient.withPat(externalId, credential.value)
}

type SqlRunner = Pick<Db, 'execute'>

async function insertRow(
  db: SqlRunner,
  row: {
    monthStart: string
    enterpriseId: string
    providerOrgId: string | null
    costOwningUnitId: string | null
    agg: OrgBillAgg
    raw: unknown
  },
): Promise<void> {
  await db.execute(sql`
    INSERT INTO copilot_pool_bill
      (month, provider_enterprise_id, provider_org_id, cost_owning_unit_id, seats,
       license_net_usd, included_allowance_usd, usage_gross_usd, overage_net_usd,
       unclassified_net_usd, raw_payload)
    VALUES
      (${row.monthStart}::date, ${row.enterpriseId}::uuid, ${row.providerOrgId}::uuid,
       ${row.costOwningUnitId}::uuid, ${row.agg.seats === null ? null : String(row.agg.seats)}::numeric,
       ${n6(row.agg.licenseNetUsd)}::numeric, ${n6(row.agg.includedAllowanceUsd)}::numeric,
       ${n6(row.agg.usageGrossUsd)}::numeric, ${n6(row.agg.overageNetUsd)}::numeric,
       ${n6(row.agg.unclassifiedNetUsd)}::numeric, ${JSON.stringify(row.raw)}::jsonb)
  `)
}

async function replaceRepoSpend(
  db: SqlRunner,
  enterpriseId: string,
  monthStart: string,
  naming: ReturnType<typeof groupRepoSpend>,
): Promise<void> {
  await db.execute(sql`
    DELETE FROM copilot_repo_spend
    WHERE provider_enterprise_id = ${enterpriseId}::uuid AND month = ${monthStart}::date
  `)
  for (const g of naming.groups) {
    await db.execute(sql`
      INSERT INTO copilot_repo_spend
        (month, provider_enterprise_id, organization_name, repository_name, repo_key, repo_fingerprint, sku, net_usd, gross_usd, item_count)
      VALUES
        (${monthStart}::date, ${enterpriseId}::uuid, ${g.organizationName}, ${g.repositoryName}, ${g.repoKey}, ${g.repoFingerprint}, ${g.sku},
         ${n6(g.netUsd)}::numeric, ${n6(g.grossUsd)}::numeric, ${g.itemCount})
    `)
  }
  await db.execute(sql`
    INSERT INTO copilot_repo_naming_month (provider_enterprise_id, month, items_total, items_named, pulled_at)
    VALUES (${enterpriseId}::uuid, ${monthStart}::date, ${naming.itemsTotal}, ${naming.itemsNamed}, now())
    ON CONFLICT (provider_enterprise_id, month)
    DO UPDATE SET items_total = EXCLUDED.items_total, items_named = EXCLUDED.items_named, pulled_at = now()
  `)
}

function copilotMonthPrefix(enterpriseId: string, monthStart: string): string {
  return `copilot-month:${enterpriseId}:${monthStart}:`
}

async function alertUnsettled(
  db: Db,
  args: { enterpriseId: string; enterpriseSlug: string; orgName: string; providerOrgId: string; regionId: string | null; monthStart: string; agg: OrgBillAgg },
): Promise<boolean> {
  const r = await reportCondition(
    db,
    'copilot-bill-unsettled',
    { key: `${copilotMonthPrefix(args.enterpriseId, args.monthStart)}org:${args.providerOrgId}`, regionId: args.regionId },
    {
      line: `Copilot bill unsettled: no settled license charge for ${args.orgName} (${args.monthStart})`,
      enterprise: args.enterpriseSlug,
      org: args.orgName,
      month: args.monthStart,
      usageGrossUsd: args.agg.usageGrossUsd,
      overageNetUsd: args.agg.overageNetUsd,
      hint: 'The enterprise billing usage report has Copilot usage for this org-month but yielded no read license charge — either no "Copilot Enterprise" SKU line, or every money field read $0 (a likely bill-shape drift). No license charge was written (never a flat-rate fallback); the month reports unsettled on the Finance chargeback = bill check. Verify the bill report or the SKU/field naming.',
    },
  )
  return r.opened
}

async function alertResidualUnsettled(
  db: Db,
  args: { enterpriseId: string; enterpriseSlug: string; monthStart: string; agg: OrgBillAgg },
): Promise<boolean> {
  const r = await reportCondition(
    db,
    'copilot-bill-unsettled',
    { key: `${copilotMonthPrefix(args.enterpriseId, args.monthStart)}residual-unsettled` },
    {
      line: `Copilot bill unsettled: the unallocated residual has usage but no license (${args.enterpriseSlug}, ${args.monthStart})`,
      kind: 'residual-unsettled',
      enterprise: args.enterpriseSlug,
      month: args.monthStart,
      usageGrossUsd: args.agg.usageGrossUsd,
      overageNetUsd: args.agg.overageNetUsd,
      hint: 'The unallocated enterprise-residual (org-less / unregistered-org bill lines) has Copilot usage but no read "Copilot Enterprise" license line, so the month reports unsettled on the Finance chargeback = bill check with no per-org owner. Onboard the org(s) into provider_org (and map a Business Unit) or verify the bill report.',
    },
  )
  return r.opened
}

async function alertOrgNameMismatch(
  db: Db,
  args: { enterpriseId: string; enterpriseSlug: string; monthStart: string; registeredCount: number; billOrgNames: string[] },
): Promise<boolean> {
  const r = await reportCondition(
    db,
    'copilot-bill-unsettled',
    { key: `${copilotMonthPrefix(args.enterpriseId, args.monthStart)}org-name-mismatch` },
    {
      line: `Copilot bill org-name mismatch: no bill org matched any registered provider_org (${args.enterpriseSlug}, ${args.monthStart})`,
      kind: 'org-name-mismatch',
      enterprise: args.enterpriseSlug,
      month: args.monthStart,
      registeredOrgCount: args.registeredCount,
      billOrgNames: args.billOrgNames,
      hint: 'The enterprise has registered provider_org rows, but NONE of the billing report\'s organizationName values matched any registered org by login (external_org_id) OR display name — every chargeable org folded into the unallocated residual (no per-Business Unit homing). Likely the bill\'s organizationName is the org DISPLAY name (not the login), or the provider_org registry is stale. Verify the org registry mapping.',
    },
  )
  return r.opened
}

async function alertUnclassified(
  db: Db,
  args: {
    enterpriseId: string
    enterpriseSlug: string
    orgName: string
    monthStart: string
    relatedEntityKind: 'provider-org' | 'provider-enterprise'
    relatedEntityId: string
    regionId: string | null
    kind: 'unclassified-spend' | 'conservation-violation'
    unclassifiedNetUsd: number
    deltaUsd?: number
  },
): Promise<boolean> {
  const line =
    args.kind === 'conservation-violation'
      ? `Copilot bill conservation violation: classified columns ≠ the sum of raw Copilot net for ${args.orgName} (${args.monthStart})`
      : `Copilot bill unclassified spend: ${args.orgName} has unclassified Copilot lines (${args.monthStart})`
  const hint =
    args.kind === 'conservation-violation'
      ? 'license_net + overage_net + unclassified_net diverged from the sum of raw Copilot bill-line netAmount for this org-month (the C1 conservation assertion). A SKU classifier is dropping or double-booking money — fix the classification, then re-run the month.'
      : 'One or more Copilot-product bill lines matched neither the license nor the usage (AI-credit/agent) SKU classifier. The amount is booked to the visible copilot-unclassified lane and is NEVER charged. Classify the SKU by extending the worker SKU maps, then re-run the month. Do not enable Copilot chargeback mode while unclassified > 0 for the billing month (runbook: docs/build/worker-scheduler.md).'
  const r = await reportCondition(
    db,
    'copilot-bill-unclassified',
    {
      key: `${copilotMonthPrefix(args.enterpriseId, args.monthStart)}${args.relatedEntityKind}:${args.relatedEntityId}:${args.kind}`,
      regionId: args.regionId,
    },
    {
      line,
      kind: args.kind,
      enterprise: args.enterpriseSlug,
      org: args.orgName,
      month: args.monthStart,
      unclassifiedNetUsd: args.unclassifiedNetUsd,
      ...(args.deltaUsd !== undefined ? { deltaUsd: args.deltaUsd } : {}),
      hint,
    },
  )
  return r.opened
}

function monthKeyFromDateString(monthStart: string): MonthKey {
  const m = /^(\d{4})-(\d{2})-01$/.exec(monthStart)
  if (!m) throw new Error(`copilot-pool-bill: explicitMonths entries must be 'YYYY-MM-01', got '${monthStart}'`)
  return { monthStart, year: Number(m[1]), month: Number(m[2]) }
}

export async function runCopilotPoolBill(db: Db, opts?: CopilotPoolBillOptions): Promise<CopilotPoolBillResult> {
  const now = opts?.now ?? new Date()
  const monthsBack = opts?.monthsBack ?? 1
  const months = opts?.explicitMonths ? opts.explicitMonths.map(monthKeyFromDateString) : billingMonths(now, monthsBack)
  const govCtx = await loadGovernanceResolutionContext(db)

  const result: CopilotPoolBillResult = {
    enterprisesConsidered: 0,
    enterprisesRun: 0,
    enterprisesSkippedNoCredential: 0,
    enterprisesErrored: 0,
    readFailureStatuses: '',
    failureReasons: '',
    monthsProcessed: 0,
    orgRowsWritten: 0,
    residualRowsWritten: 0,
    orgsExemptSkipped: 0,
    unsettledOrgMonths: 0,
    unclassifiedOrgMonths: 0,
    alertsEmitted: 0,
    ignoredProducts: {},
    overageAllocationsComputed: 0,
    overageAllocationsUnallocated: 0,
  }

  const ents = await db.execute<{
    id: string
    external_id: string
    github_app_id: string | null
  }>(sql`
    SELECT id::text AS id, external_id, github_app_id
    FROM provider_enterprise
    WHERE provider = 'github' AND reconciliation_mode = 'reconciled'
      AND (${opts?.enterpriseId ?? null}::uuid IS NULL OR id = ${opts?.enterpriseId ?? null}::uuid)
    ORDER BY external_id
  `)

  const readStatuses = new Set<string>()
  const reasons = new Set<string>()
  const noteFailure = (where: string, err: unknown): string => {
    const cls = failureClass(err)
    result.enterprisesErrored += 1
    result.failureReasons = [...reasons.add(`${where} ${cls}`)].join('; ')
    return cls
  }
  for (const ent of ents) {
    result.enterprisesConsidered += 1

    let step: 'credential' | 'org registry' = 'credential'
    let setup: { client: BillingReportClient; orgRegistry: OrgRegistry } | null = null
    try {
      const billingClient = opts?.clientOverride ?? (await billingClientFor(db, ent.external_id))
      if (billingClient) {
        step = 'org registry'
        setup = { client: billingClient, orgRegistry: await loadOrgRegistry(db, ent.id) }
      }
    } catch (err) {
      const cls = noteFailure(step, err)
      consola.warn(`[copilot-pool-bill] ${ent.external_id} ${step} failed: ${cls}`)
      continue
    }
    if (!setup) {
      result.enterprisesSkippedNoCredential += 1
      continue
    }
    const { client, orgRegistry } = setup

    let entRan = false
    const persisted = new Set<string>()

    for (const mk of months) {
      let report
      try {
        report = await client.getEnterpriseBillingUsage(mk.year, mk.month)
      } catch (err) {
        const cls = noteFailure(`${mk.monthStart.slice(0, 7)} read`, err)
        const status = httpStatusOf(err)
        if (status) result.readFailureStatuses = [...readStatuses.add(status)].join(', ')
        consola.warn(`[copilot-pool-bill] ${ent.external_id} billing report ${mk.monthStart} failed: ${cls}`)
        continue
      }

      const groups = new Map<string, OrgGroup>()
      for (const it of report.usageItems) {
        const name = (it.organizationName ?? '').trim()
        // why(provider): after a rename one report can carry an organisation's old and new name; both are one registered organisation, and one month holds one row for it.
        const key = orgRegistry.byName.get(name.toLowerCase())?.id ?? name.toLowerCase()
        const g = groups.get(key) ?? { orgName: name, names: new Set<string>(), items: [] }
        g.names.add(name)
        g.items.push(it)
        groups.set(key, g)
      }

      const repoNaming = groupRepoSpend(report.usageItems.filter(isCopilotLine))

      const orgRows: { providerOrgId: string; costOwningUnitId: string | null; agg: OrgBillAgg; raw: unknown }[] = []
      const orgAlerts: { orgName: string; providerOrgId: string; costOwningUnitId: string | null; agg: OrgBillAgg }[] = []
      const unclassifiedAlerts: {
        orgName: string
        relatedEntityKind: 'provider-org' | 'provider-enterprise'
        relatedEntityId: string
        costOwningUnitId: string | null
        kind: 'unclassified-spend' | 'conservation-violation'
        unclassifiedNetUsd: number
        deltaUsd?: number
      }[] = []
      const residual: OrgBillAgg = {
        licenseNetUsd: null,
        overageNetUsd: 0,
        unclassifiedNetUsd: 0,
        includedAllowanceUsd: 0,
        usageGrossUsd: 0,
        seats: null,
      }
      const monthIgnoredProducts: Record<string, number> = {}
      let residualDeltaUsd = 0
      let residualHasContent = false
      let anyChargeableOrgMatched = false
      let chargeableNamedOrgCount = 0
      const sampleBillOrgNames: string[] = []

      for (const [key, group] of groups) {
        let agg = aggregateOrgBill(group.items, monthIgnoredProducts)
        if (!hasContent(agg)) continue
        const groupDeltaUsd = c1DeltaUsd(agg, group.items)
        agg = normalizeUnsettled(agg)

        if (key === '') {
          foldResidual(residual, agg)
          residualDeltaUsd += groupDeltaUsd
          residualHasContent = true
          continue
        }

        const registered = orgRegistry.byName.get(group.orgName.toLowerCase())
        const exempt = [...group.names].some(
          (licenseOrg) => resolveGithubVerdict(govCtx, { providerEnterpriseId: ent.id, enterpriseSlug: ent.external_id, licenseOrg }).exempt,
        )

        if (exempt) {
          result.orgsExemptSkipped += 1
          continue
        }

        chargeableNamedOrgCount += 1
        if (sampleBillOrgNames.length < 25) sampleBillOrgNames.push(group.orgName)
        if (registered) anyChargeableOrgMatched = true

        if (!registered) {
          foldResidual(residual, agg)
          residualDeltaUsd += groupDeltaUsd
          residualHasContent = true
          continue
        }

        orgRows.push({
          providerOrgId: registered.id,
          costOwningUnitId: registered.costOwningUnitId,
          agg,
          raw: { organizationName: group.orgName, month: mk.monthStart, items: group.items },
        })
        if (isUnsettled(agg)) {
          orgAlerts.push({ orgName: group.orgName, providerOrgId: registered.id, costOwningUnitId: registered.costOwningUnitId, agg })
        }
        if (Math.abs(groupDeltaUsd) > 0.005) {
          unclassifiedAlerts.push({
            orgName: group.orgName,
            relatedEntityKind: 'provider-org',
            relatedEntityId: registered.id,
            costOwningUnitId: registered.costOwningUnitId,
            kind: 'conservation-violation',
            unclassifiedNetUsd: agg.unclassifiedNetUsd,
            deltaUsd: groupDeltaUsd,
          })
        }
        if (agg.unclassifiedNetUsd > 0) {
          unclassifiedAlerts.push({
            orgName: group.orgName,
            relatedEntityKind: 'provider-org',
            relatedEntityId: registered.id,
            costOwningUnitId: registered.costOwningUnitId,
            kind: 'unclassified-spend',
            unclassifiedNetUsd: agg.unclassifiedNetUsd,
          })
        }
      }

      const residualFinal = residualHasContent ? normalizeUnsettled(residual) : residual
      if (residualHasContent && Math.abs(residualDeltaUsd) > 0.005) {
        unclassifiedAlerts.push({
          orgName: 'unallocated enterprise residual',
          relatedEntityKind: 'provider-enterprise',
          relatedEntityId: ent.id,
          costOwningUnitId: null,
          kind: 'conservation-violation',
          unclassifiedNetUsd: residualFinal.unclassifiedNetUsd,
          deltaUsd: residualDeltaUsd,
        })
      }
      if (residualHasContent && residualFinal.unclassifiedNetUsd > 0) {
        unclassifiedAlerts.push({
          orgName: 'unallocated enterprise residual',
          relatedEntityKind: 'provider-enterprise',
          relatedEntityId: ent.id,
          costOwningUnitId: null,
          kind: 'unclassified-spend',
          unclassifiedNetUsd: residualFinal.unclassifiedNetUsd,
        })
      }

      if (Object.keys(monthIgnoredProducts).length > 0) {
        result.ignoredProducts[`${ent.external_id}:${mk.monthStart.slice(0, 7)}`] =
          monthIgnoredProducts
      }

      let txResult:
        | { skippedClosed: false; allocation: PersistCopilotOverageAllocationResult }
        | { belowFloor: true }
      try {
        txResult = await db.transaction(async (tx) => {
          await tx.execute(advisoryXactLock('reportingSnapshot', mk.monthStart))
          await tx.execute(advisoryXactLock('copilotOverageAllocation', `${ent.id}:${mk.monthStart}`))
          // why(invariant): the table lock comes first, in its own statement, so the floor read next is the one a finished retirement left; a month below it is logged as arrived after archive and not written, so a provider correction cannot change a figure the retirement proved equal.
          await tx.execute(sql`LOCK TABLE copilot_pool_bill IN ROW EXCLUSIVE MODE`)
          const [floor] = [
            ...(await tx.execute<{ below: boolean }>(sql`
              SELECT ${mk.monthStart}::date < COALESCE((SELECT archived_through FROM provider_usage_archive_state WHERE id = 'singleton'), '-infinity'::date) AS below`)),
          ]
          if (floor?.below) {
            await tx.execute(sql`
              INSERT INTO provider_usage_late_arrival (source, date, provider, first_seen_at, last_seen_at, passes)
              VALUES (${`copilot-pool-bill:${ent.external_id}`}, ${mk.monthStart}::date, 'github', now(), now(), 1)
              ON CONFLICT (source, date) DO UPDATE SET last_seen_at = now(), passes = provider_usage_late_arrival.passes + 1`)
            return { belowFloor: true as const }
          }
          await tx.execute(sql`
            DELETE FROM copilot_pool_bill
            WHERE provider_enterprise_id = ${ent.id}::uuid AND month = ${mk.monthStart}::date
          `)
          await replaceRepoSpend(tx, ent.id, mk.monthStart, repoNaming)
          for (const r of orgRows) {
            await insertRow(tx, {
              monthStart: mk.monthStart,
              enterpriseId: ent.id,
              providerOrgId: r.providerOrgId,
              costOwningUnitId: r.costOwningUnitId,
              agg: r.agg,
              raw: r.raw,
            })
          }
          if (residualHasContent) {
            await insertRow(tx, {
              monthStart: mk.monthStart,
              enterpriseId: ent.id,
              providerOrgId: null,
              costOwningUnitId: null,
              agg: residualFinal,
              raw: { organizationName: null, month: mk.monthStart, kind: 'unallocated-enterprise-residual' },
            })
          }

          const allocation = await persistCopilotOverageAllocation(tx, {
            providerEnterpriseId: ent.id,
            enterpriseExternalId: ent.external_id,
            month: mk.monthStart,
            governanceContext: govCtx,
            actorSystem: 'worker:copilot-pool-bill',
          })
          return { skippedClosed: false as const, allocation }
        })
      } catch (err) {
        const cls = noteFailure(`${mk.monthStart.slice(0, 7)} save`, err)
        const detail = err instanceof CopilotOverageConservationError ? ` (${err.message})` : ''
        consola.warn(`[copilot-pool-bill] ${ent.external_id} bill/allocation save ${mk.monthStart} failed: ${cls}${detail}`)
        continue
      }
      entRan = true

      if ('belowFloor' in txResult) continue

      persisted.add(mk.monthStart)
      result.orgRowsWritten += orgRows.length
      if (residualHasContent) result.residualRowsWritten += 1
      result.overageAllocationsComputed += 1
      if (txResult.allocation.unallocated) result.overageAllocationsUnallocated += 1

      const monthRun = await startRun(db)
      for (const a of orgAlerts) {
        result.unsettledOrgMonths += 1
        const regionId = await orgRegionForCou(db, a.costOwningUnitId)
        const emitted = await alertUnsettled(db, {
          enterpriseId: ent.id,
          enterpriseSlug: ent.external_id,
          orgName: a.orgName,
          providerOrgId: a.providerOrgId,
          regionId,
          monthStart: mk.monthStart,
          agg: a.agg,
        })
        if (emitted) result.alertsEmitted += 1
      }

      for (const a of unclassifiedAlerts) {
        if (a.kind === 'unclassified-spend') result.unclassifiedOrgMonths += 1
        const regionId = await orgRegionForCou(db, a.costOwningUnitId)
        const emitted = await alertUnclassified(db, {
          enterpriseId: ent.id,
          enterpriseSlug: ent.external_id,
          orgName: a.orgName,
          monthStart: mk.monthStart,
          relatedEntityKind: a.relatedEntityKind,
          relatedEntityId: a.relatedEntityId,
          regionId,
          kind: a.kind,
          unclassifiedNetUsd: a.unclassifiedNetUsd,
          deltaUsd: a.deltaUsd,
        })
        if (emitted) result.alertsEmitted += 1
      }

      if (residualHasContent && isUnsettled(residualFinal)) {
        result.unsettledOrgMonths += 1
        const emitted = await alertResidualUnsettled(db, {
          enterpriseId: ent.id,
          enterpriseSlug: ent.external_id,
          monthStart: mk.monthStart,
          agg: residualFinal,
        })
        if (emitted) result.alertsEmitted += 1
      }

      if (orgRegistry.registeredCount > 0 && chargeableNamedOrgCount > 0 && !anyChargeableOrgMatched) {
        const emitted = await alertOrgNameMismatch(db, {
          enterpriseId: ent.id,
          enterpriseSlug: ent.external_id,
          monthStart: mk.monthStart,
          registeredCount: orgRegistry.registeredCount,
          billOrgNames: sampleBillOrgNames,
        })
        if (emitted) result.alertsEmitted += 1
      }

      const monthPrefix = copilotMonthPrefix(ent.id, mk.monthStart)
      await clearUnseen(db, 'copilot-bill-unsettled', monthRun, { prefix: monthPrefix })
      await clearUnseen(db, 'copilot-bill-unclassified', monthRun, { prefix: monthPrefix })

      result.monthsProcessed += 1
    }

    if (entRan) result.enterprisesRun += 1
    // why(provider): coverage reads this observation as "the previous and current month are in", so it is recorded only when both of those months were persisted in this pass, never for a backfill of older months or after one failed.
    if (billingMonths(now, 1).every((m) => persisted.has(m.monthStart))) {
      await recordSourceObserved(db, 'pull', copilotBillSource(ent.id))
    }
  }

  if (result.unclassifiedOrgMonths > 0 && copilotChargebackEnabled()) {
    consola.warn(
      `[copilot-pool-bill] Copilot chargeback mode is ENABLED while ${result.unclassifiedOrgMonths} org-month(s) carry unclassified Copilot spend — unclassified money is never charged; classify the SKU(s) and re-run the month (runbook: docs/build/worker-scheduler.md, D3).`,
    )
  }

  return result
}

async function orgRegionForCou(db: Db, costOwningUnitId: string | null): Promise<string | null> {
  if (!costOwningUnitId) return null
  const rows = await db.execute<{ region_id: string | null }>(sql`
    SELECT region_id::text AS region_id FROM org_unit WHERE id = ${costOwningUnitId}::uuid LIMIT 1
  `)
  return rows[0]?.region_id ?? null
}

export function failIfNothingRead(result: CopilotPoolBillResult): CopilotPoolBillResult {
  if (result.enterprisesErrored === 0 || result.enterprisesRun > 0) return result
  const why = result.failureReasons ? ` (${result.failureReasons})` : ''
  throw new Error(`no pooled billing month could be read and saved: ${result.enterprisesErrored} credential, read or save failure(s)${why}`)
}
