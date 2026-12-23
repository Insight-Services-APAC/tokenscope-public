// @vitest-environment node
import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach, vi } from 'vitest'
import { randomUUID } from 'node:crypto'
import { consola } from 'consola'
import { readFileSync } from 'node:fs'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { startTestDb, stopTestDb, type TestDb } from '../helpers/db'
import * as schema from '../../../drizzle/schema'
import {
  runCopilotPoolBill,
  failIfNothingRead,
  aggregateOrgBill,
  copilotRawNetUsd,
  type BillingReportClient,
} from '../../../server/workers/copilot-pool-bill'
import { BillingUsageReportSchema, GithubCopilotClient } from '../../../server/reconciliation/adapters/github-client'
import { envKeyForGithubAppKey, envKeyForSecret } from '../../../server/reconciliation/credentials'
import { githubRepoFingerprint } from '../../../shared/projects/repo-fingerprint'
import { countsForViewer } from '../../../server/alerts'
import { deriveRunWarnings } from '../../../server/reconciliation/run-warnings'
import { withRlsContext, type RlsContext } from '../../../server/db/rls'
import type { GithubBillingUsageItem, GithubBillingUsageReport } from '../../../server/reconciliation/adapters/github-client'

let t: TestDb
let regionId = ''
let couA = ''
let couB = ''
let entId = ''
let orgAcme = ''
let orgGamma = ''
let platformAdminId = ''
let regionAdminId = ''
const ENT = 'ts-pool-ent'
const NOW = new Date('2026-06-15T09:00:00.000Z')
const MONTH = '2026-06-01'

function item(
  org: string | null,
  sku: string,
  opts: { gross?: number; discount?: number; net?: number; quantity?: number; product?: string },
): GithubBillingUsageItem {
  return {
    date: '2026-06-10',
    product: opts.product ?? 'Copilot',
    sku,
    quantity: opts.quantity ?? 0,
    unitType: '',
    pricePerUnit: 0,
    grossAmount: opts.gross ?? 0,
    discountAmount: opts.discount ?? 0,
    netAmount: opts.net ?? 0,
    organizationName: org,
    repositoryName: null,
  }
}
const LICENSE = 'Copilot Enterprise'
const CREDITS = 'Copilot AI Credits'

function stub(report: GithubBillingUsageReport): BillingReportClient {
  return { getEnterpriseBillingUsage: async () => report }
}

async function mkCou(code: string, path: string): Promise<string> {
  const [ou] = await t.db
    .insert(schema.orgUnit)
    .values({ regionId, path, code, displayName: code, unitType: 'bu', isCostOwningUnit: true })
    .returning({ id: schema.orgUnit.id })
  return ou!.id
}

async function mkOrg(externalOrgId: string, couId: string | null, displayName?: string): Promise<string> {
  const [po] = await t.db
    .insert(schema.providerOrg)
    .values({
      provider: 'github',
      externalOrgId,
      displayName: displayName ?? externalOrgId,
      reconciliationMode: 'reconciled',
      providerEnterpriseId: entId,
      costOwningUnitId: couId,
    })
    .returning({ id: schema.providerOrg.id })
  return po!.id
}

async function mkTeammate(orgUnitId: string, role = 'developer'): Promise<string> {
  const [tm] = await t.db
    .insert(schema.teammate)
    .values({
      entraOid: `oid-pb-${randomUUID().slice(0, 8)}`,
      email: `pb.${randomUUID().slice(0, 8)}@example.com`,
      regionId,
      orgUnitId,
      role,
    })
    .returning({ id: schema.teammate.id })
  return tm!.id
}

async function openCopilotConditions(
  kind: 'copilot-bill-unsettled' | 'copilot-bill-unclassified',
  factsKind?: string,
): Promise<{ subject_key: string; region_id: string | null; facts: Record<string, unknown> }[]> {
  return t.client<{ subject_key: string; region_id: string | null; facts: Record<string, unknown> }[]>`
    SELECT subject_key, region_id::text AS region_id, facts FROM alert_condition
     WHERE kind = ${kind} AND cleared_at IS NULL
       AND (${factsKind ?? null}::text IS NULL OR facts->>'kind' = ${factsKind ?? null}::text)
     ORDER BY opened_at`
}

async function countsFor(teammateId: string, role: RlsContext['userRole']) {
  return withRlsContext(t.db, { userTeammateId: teammateId, userRole: role, userRegionId: '', userOrgPath: '' }, (tx) =>
    countsForViewer(tx),
  )
}

async function inboxItemCount(): Promise<number> {
  const [r] = await t.client<{ n: string }[]>`
    SELECT count(*)::text AS n FROM inbox_item WHERE category IN ('copilot-bill-unsettled', 'copilot-bill-unclassified')`
  return Number(r!.n)
}

async function sumChargebackMonth(): Promise<number> {
  const [r] = await t.client<{ s: string }[]>`
    SELECT COALESCE(SUM(charge_usd), 0)::text AS s FROM v_finance_chargeback_month WHERE period_month = ${MONTH}::date`
  return Number(r!.s)
}
async function sumBillTotals(): Promise<number> {
  const [r] = await t.client<{ s: string }[]>`
    SELECT COALESCE(SUM(bill_usd), 0)::text AS s FROM v_finance_bill_totals_month WHERE period_month = ${MONTH}::date`
  return Number(r!.s)
}

beforeAll(async () => {
  t = await startTestDb()
  const [r] = await t.db.insert(schema.region).values({ code: 'pb', displayName: 'PB' }).returning()
  regionId = r!.id
  couA = await mkCou('pb-a', 'pba')
  couB = await mkCou('pb-b', 'pbb')
  const [ent] = await t.db
    .insert(schema.providerEnterprise)
    .values({ provider: 'github', externalId: ENT, displayName: ENT, reconciliationMode: 'reconciled' })
    .returning({ id: schema.providerEnterprise.id })
  entId = ent!.id
  orgAcme = await mkOrg('acme', couA)
  await mkOrg('beta', couB)
  await mkOrg('lonely', null)
  await mkOrg('partner-demo', couA)
  orgGamma = await mkOrg('gamma', couB, 'Gamma Display')
  platformAdminId = await mkTeammate(couA, 'platform-admin')
  regionAdminId = await mkTeammate(couA, 'admin')
}, 180_000)

afterAll(async () => {
  if (t) await stopTestDb(t)
}, 30_000)

beforeEach(async () => {
  await t.client`DELETE FROM copilot_pool_bill`
  await t.client`DELETE FROM copilot_repo_spend`
  await t.client`DELETE FROM copilot_repo_naming_month`
  await t.client`DELETE FROM actual_spend`
  await t.client`DELETE FROM inbox_item`
  await t.client`DELETE FROM alert_condition WHERE kind IN ('copilot-bill-unsettled', 'copilot-bill-unclassified')`
  await t.client`DELETE FROM reconciliation_record`
})

describe('copilot-pool-bill Wave-0 invariants', () => {
  it('(1) Σ chargeback_month = Σ bill_totals_month; copilot solely from copilot_pool_bill; copilot absent from actual_spend chargeback', async () => {
    const tmA = await mkTeammate(couA)
    await t.db.insert(schema.actualSpend).values({ teammateId: tmA, date: '2026-06-10', tool: 'claude-code', inputTokens: 0n, outputTokens: 0n, costUsd: '123.45', source: 'anthropic-analytics-api' })
    await t.db.insert(schema.actualSpend).values({ teammateId: tmA, date: '2026-06-01', tool: 'copilot-cli', inputTokens: 0n, outputTokens: 0n, costUsd: '39.00', source: 'copilot-seat:acme' })

    const report: GithubBillingUsageReport = {
      usageItems: [
        item('acme', LICENSE, { net: 4000, quantity: 100 }),
        item('acme', CREDITS, { gross: 5000, discount: 5000, net: 0 }),
        item('beta', LICENSE, { net: 2000, quantity: 50 }),
        item('beta', CREDITS, { gross: 800, discount: 500, net: 300 }),
        item('lonely', LICENSE, { net: 1000, quantity: 25 }),
        item('lonely', CREDITS, { gross: 200, discount: 100, net: 100 }),
        item('partner-demo', LICENSE, { net: 999, quantity: 30 }),
        item(null, CREDITS, { gross: 60, discount: 10, net: 50 }),
      ],
    }
    const res = await runCopilotPoolBill(t.db, { now: NOW, monthsBack: 0, clientOverride: stub(report) })
    expect(res.orgRowsWritten).toBe(3)
    expect(res.residualRowsWritten).toBe(1)
    expect(res.orgsExemptSkipped).toBe(1)

    const [{ n }] = await t.client<{ n: string }[]>`
      SELECT count(*)::text AS n FROM copilot_pool_bill cpb
      JOIN provider_org po ON po.id = cpb.provider_org_id
      WHERE po.external_org_id = 'partner-demo'`
    expect(Number(n)).toBe(0)

    const [{ c }] = await t.client<{ c: string }[]>`
      SELECT COALESCE(SUM(charge_usd),0)::text AS c FROM v_finance_chargeback_month
      WHERE period_month = ${MONTH}::date
        AND tool IN ('copilot-license', 'copilot-usage', 'copilot-unclassified')`
    expect(Number(c)).toBe(7450)

    const [{ nullcou }] = await t.client<{ nullcou: string }[]>`
      SELECT COALESCE(SUM(charge_usd),0)::text AS nullcou FROM v_finance_chargeback_month
      WHERE period_month = ${MONTH}::date AND cost_owning_unit_id IS NULL`
    expect(Number(nullcou)).toBe(1450)

    const [{ gh }] = await t.client<{ gh: string }[]>`
      SELECT bill_usd::text AS gh FROM v_finance_bill_totals_month WHERE period_month = ${MONTH}::date AND provider = 'github'`
    expect(Number(gh)).toBe(7450)

    const cb = await sumChargebackMonth()
    const bt = await sumBillTotals()
    expect(cb).toBeCloseTo(7573.45, 4)
    expect(bt).toBeCloseTo(7573.45, 4)
    expect(cb).toBeCloseTo(bt, 6)

    const [{ copcb }] = await t.client<{ copcb: string }[]>`
      SELECT COALESCE(SUM(bill_usd),0)::text AS copcb FROM v_finance_bill_chargeback WHERE tool = 'copilot-cli'`
    expect(Number(copcb)).toBe(0)
  })

  it('(2) exempt org in the report → ZERO copilot_pool_bill rows, yet non-zero indicative usage-lane rows', async () => {
    const tmD = await mkTeammate(couA)
    await t.db.insert(schema.reconciliationRecord).values({
      teammateId: tmD, provider: 'github', enterpriseRef: ENT, licenseOrg: 'partner-demo',
      periodDate: '2026-06-10', category: 'copilot_interactive', scope: 'teammate',
      actualUsd: '50', otelAttributedUsd: '0', deltaUsd: '50', spendClass: 'indicative',
      disposition: 'under', status: 'proposed',
    })
    const report: GithubBillingUsageReport = {
      usageItems: [item('partner-demo', LICENSE, { net: 999, quantity: 30 }), item('partner-demo', CREDITS, { gross: 60, net: 0, discount: 60 })],
    }
    const res = await runCopilotPoolBill(t.db, { now: NOW, monthsBack: 0, clientOverride: stub(report) })
    expect(res.orgsExemptSkipped).toBe(1)
    expect(res.orgRowsWritten).toBe(0)
    expect(res.residualRowsWritten).toBe(0)

    const [{ n }] = await t.client<{ n: string }[]>`SELECT count(*)::text AS n FROM copilot_pool_bill`
    expect(Number(n)).toBe(0)

    const [{ usd }] = await t.client<{ usd: string }[]>`
      SELECT COALESCE(SUM(usage_usd),0)::text AS usd FROM v_teammate_usage_daily
      WHERE teammate_id = ${tmD}::uuid AND tool = 'copilot-cli'`
    expect(Number(usd)).toBe(50)
  })

  it('(3) missing SKU line → NULL license, alert emitted, month unsettled, flat rate never charged', async () => {
    await t.client`UPDATE provider_enterprise SET flat_seat_price_usd = 39 WHERE external_id = ${ENT}`
    const report: GithubBillingUsageReport = {
      usageItems: [item('acme', CREDITS, { gross: 500, discount: 200, net: 300 })],
    }
    const res = await runCopilotPoolBill(t.db, { now: NOW, monthsBack: 0, clientOverride: stub(report) })
    expect(res.unsettledOrgMonths).toBe(1)
    expect(res.alertsEmitted).toBe(1)

    const [row] = await t.client<{ license: string | null; overage: string; gross: string }[]>`
      SELECT license_net_usd::text AS license, overage_net_usd::text AS overage, usage_gross_usd::text AS gross
      FROM copilot_pool_bill WHERE provider_org_id = ${orgAcme}::uuid`
    expect(row!.license).toBeNull()
    expect(Number(row!.overage)).toBe(300)

    const conds = await openCopilotConditions('copilot-bill-unsettled')
    expect(conds).toHaveLength(1)
    expect(conds[0]!.subject_key).toBe(`copilot-month:${entId}:${MONTH}:org:${orgAcme}`)
    expect(conds[0]!.region_id).toBe(regionId)
    expect(conds[0]!.facts).toMatchObject({ enterprise: ENT, org: 'acme', month: MONTH, overageNetUsd: 300 })
    expect(String(conds[0]!.facts.line)).toContain('no settled license charge for acme')
    expect(String(conds[0]!.facts.hint)).toContain('never a flat-rate fallback')
    expect((await countsFor(regionAdminId, 'admin'))['admin-providers']).toBe(1)
    expect((await countsFor(platformAdminId, 'global-finops'))['admin-providers']).toBe(1)
    expect(await inboxItemCount()).toBe(0)

    const [{ unsettled }] = await t.client<{ unsettled: boolean }[]>`
      SELECT unsettled FROM v_finance_bill_totals_month WHERE period_month = ${MONTH}::date AND provider = 'github'`
    expect(unsettled).toBe(true)

    const [{ charge }] = await t.client<{ charge: string }[]>`
      SELECT COALESCE(SUM(charge_usd),0)::text AS charge FROM v_finance_chargeback_month
      WHERE period_month = ${MONTH}::date
        AND tool IN ('copilot-license', 'copilot-usage', 'copilot-unclassified')`
    expect(Number(charge)).toBe(300)
    const [{ usage_lane }] = await t.client<{ usage_lane: string }[]>`
      SELECT COALESCE(SUM(charge_usd),0)::text AS usage_lane FROM v_finance_chargeback_month
      WHERE period_month = ${MONTH}::date AND tool = 'copilot-usage'`
    expect(Number(usage_lane)).toBe(300)

    await t.client`UPDATE provider_enterprise SET flat_seat_price_usd = NULL WHERE external_id = ${ENT}`
  })

  it('(3b) flat_seat_price_usd never appears in the pooled chargeback surfaces (grep)', () => {
    const here = dirname(fileURLToPath(import.meta.url))
    const worker = readFileSync(join(here, '../../../server/workers/copilot-pool-bill.ts'), 'utf8')
    const mig = readFileSync(join(here, '../../../drizzle/migrations/0081_finance_copilot_pool_chargeback_views.sql'), 'utf8')
    const mig85 = readFileSync(join(here, '../../../drizzle/migrations/0085_copilot_chargeback_lane_split.sql'), 'utf8')
    expect(worker).not.toContain('flat_seat_price')
    expect(worker).not.toContain('flatSeatPrice')
    expect(mig).not.toContain('flat_seat_price')
    expect(mig85).not.toContain('flat_seat_price')
  })

  it('(4) bill-read fidelity under a mid-month seat change: license/overage/included EXACTLY equal the bill net/net/discount', async () => {
    const midMonthItems: GithubBillingUsageItem[] = [
      item('acme', LICENSE, { net: 2000, quantity: 50 }),
      item('acme', LICENSE, { net: 2400, quantity: 60 }),
      item('acme', CREDITS, { gross: 700, discount: 400, net: 150 }),
      item('acme', CREDITS, { gross: 300, discount: 100, net: 150 }),
    ]
    const agg = aggregateOrgBill(midMonthItems)
    expect(agg.licenseNetUsd).toBe(4400)
    expect(agg.overageNetUsd).toBe(300)
    expect(agg.includedAllowanceUsd).toBe(500)
    expect(agg.usageGrossUsd).toBe(1000)
    expect(agg.seats).toBe(60)

    const res = await runCopilotPoolBill(t.db, { now: NOW, monthsBack: 0, clientOverride: stub({ usageItems: midMonthItems }) })
    expect(res.orgRowsWritten).toBe(1)
    const [row] = await t.client<{ license: string; overage: string; included: string; gross: string; seats: string }[]>`
      SELECT license_net_usd::text AS license, overage_net_usd::text AS overage,
             included_allowance_usd::text AS included, usage_gross_usd::text AS gross, seats::text AS seats
      FROM copilot_pool_bill WHERE provider_org_id = ${orgAcme}::uuid`
    expect(Number(row!.license)).toBe(4400)
    expect(Number(row!.overage)).toBe(300)
    expect(Number(row!.included)).toBe(500)
    expect(Number(row!.gross)).toBe(1000)
    expect(Number(row!.seats)).toBe(60)
  })

  it('(5) source=copilot-overage rows are deleted; v_teammate_usage_daily is unaffected', async () => {
    const tm = await mkTeammate(couA)
    await t.db.insert(schema.actualSpend).values({ teammateId: tm, date: '2026-06-10', tool: 'copilot-cli', inputTokens: 0n, outputTokens: 0n, costUsd: '999.00', source: 'copilot-overage' })
    await t.db.insert(schema.reconciliationRecord).values({
      teammateId: tm, provider: 'github', enterpriseRef: ENT, licenseOrg: 'acme',
      periodDate: '2026-06-10', category: 'copilot_interactive', scope: 'teammate',
      actualUsd: '42', otelAttributedUsd: '0', deltaUsd: '42', spendClass: 'indicative',
      disposition: 'under', status: 'proposed',
    })

    await t.client`DELETE FROM actual_spend WHERE source = 'copilot-overage'`
    const [{ n }] = await t.client<{ n: string }[]>`SELECT count(*)::text AS n FROM actual_spend WHERE source = 'copilot-overage'`
    expect(Number(n)).toBe(0)

    const [{ usd }] = await t.client<{ usd: string }[]>`
      SELECT COALESCE(SUM(usage_usd),0)::text AS usd FROM v_teammate_usage_daily
      WHERE teammate_id = ${tm}::uuid AND tool = 'copilot-cli'`
    expect(Number(usd)).toBe(42)
  })

  it('(6) MEDIUM-2: organizationName = the DISPLAY name (not the login) homes via display_name to the right CoU', async () => {
    const report: GithubBillingUsageReport = {
      usageItems: [item('Gamma Display', LICENSE, { net: 500, quantity: 10 })],
    }
    const res = await runCopilotPoolBill(t.db, { now: NOW, monthsBack: 0, clientOverride: stub(report) })
    expect(res.orgRowsWritten).toBe(1)
    expect(res.residualRowsWritten).toBe(0)
    expect(res.alertsEmitted).toBe(0)

    const [row] = await t.client<{ org: string; cou: string | null; license: string }[]>`
      SELECT provider_org_id::text AS org, cost_owning_unit_id::text AS cou, license_net_usd::text AS license
      FROM copilot_pool_bill`
    expect(row!.org).toBe(orgGamma)
    expect(row!.cou).toBe(couB)
    expect(Number(row!.license)).toBe(500)

    expect(await openCopilotConditions('copilot-bill-unsettled', 'org-name-mismatch')).toHaveLength(0)
  })

  it('(6b) one organisation under its old and its new name in one report is one row, with both parts', async () => {
    const [ext] = await t.client<{ e: string }[]>`SELECT external_org_id AS e FROM provider_org WHERE id = ${orgGamma}::uuid`
    const report: GithubBillingUsageReport = {
      usageItems: [item(ext!.e, LICENSE, { net: 200, quantity: 4 }), item('Gamma Display', LICENSE, { net: 300, quantity: 6 })],
    }
    const res = await runCopilotPoolBill(t.db, { now: NOW, monthsBack: 0, clientOverride: stub(report) })
    expect(res.enterprisesErrored).toBe(0)
    const rows = await t.client<{ org: string; license: string; seats: string }[]>`
      SELECT provider_org_id::text AS org, license_net_usd::text AS license, seats::text AS seats FROM copilot_pool_bill`
    expect(rows.map((r) => [r.org, Number(r.license), Number(r.seats)])).toEqual([[orgGamma, 500, 10]])
  })

  it('(6c) an organisation named twice is exempt when either of its names is', async () => {
    await t.client`UPDATE provider_org SET display_name = 'Partner Display' WHERE external_org_id = 'partner-demo'`
    try {
      for (const names of [['partner-demo', 'Partner Display'], ['Partner Display', 'partner-demo']]) {
        const report: GithubBillingUsageReport = { usageItems: names.map((n) => item(n, LICENSE, { net: 100, quantity: 2 })) }
        const res = await runCopilotPoolBill(t.db, { now: NOW, monthsBack: 0, clientOverride: stub(report) })
        expect(res.orgsExemptSkipped).toBe(1)
        expect(res.orgRowsWritten).toBe(0)
      }
    } finally {
      await t.client`UPDATE provider_org SET display_name = 'partner-demo' WHERE external_org_id = 'partner-demo'`
    }
  })

  it('(7) MEDIUM-2: registered orgs exist but NO bill org matches any → loud org-name-mismatch alert (not a silent all-residual)', async () => {
    const report: GithubBillingUsageReport = {
      usageItems: [item('Totally Unknown Org', LICENSE, { net: 100, quantity: 5 })],
    }
    const res = await runCopilotPoolBill(t.db, { now: NOW, monthsBack: 0, clientOverride: stub(report) })
    expect(res.orgRowsWritten).toBe(0)
    expect(res.residualRowsWritten).toBe(1)
    expect(res.alertsEmitted).toBe(1)

    const [row] = await openCopilotConditions('copilot-bill-unsettled', 'org-name-mismatch')
    expect(row!.facts.kind).toBe('org-name-mismatch')
    expect(Number(row!.facts.registeredOrgCount)).toBeGreaterThan(0)
    expect(row!.subject_key).toBe(`copilot-month:${entId}:${MONTH}:org-name-mismatch`)
    expect(row!.region_id).toBeNull()
    expect((await countsFor(platformAdminId, 'global-finops'))['admin-providers']).toBe(1)
    expect((await countsFor(regionAdminId, 'admin'))['admin-providers']).toBeUndefined()
  })

  it('(10) June-2026 snake_case SKUs classify: credits/agent/premium-request → usage, copilot_enterprise → license; spark/models ignored but COUNTED', async () => {
    const items: GithubBillingUsageItem[] = [
      item('acme', 'copilot_enterprise', { net: 3900, quantity: 100, product: 'copilot' }),
      item('acme', 'copilot_ai_credits', { gross: 500, discount: 380, net: 120, product: 'copilot' }),
      item('acme', 'coding_agent_ai_credit', { gross: 90, discount: 60, net: 30, product: 'copilot' }),
      item('acme', 'copilot_premium_request', { gross: 10, net: 10, product: 'copilot' }),
      item('acme', 'spark_ai_credits', { net: 77, product: 'spark_ai_credits' }),
      item('acme', 'models_inference', { net: 33, product: 'models_inference' }),
    ]
    const ignored: Record<string, number> = {}
    const agg = aggregateOrgBill(items, ignored)
    expect(agg.licenseNetUsd).toBe(3900)
    expect(agg.overageNetUsd).toBe(160)
    expect(agg.unclassifiedNetUsd).toBe(0)
    expect(agg.usageGrossUsd).toBe(600)
    expect(ignored).toEqual({ spark_ai_credits: 77, models_inference: 33 })
    expect((agg.licenseNetUsd ?? 0) + agg.overageNetUsd + agg.unclassifiedNetUsd).toBe(copilotRawNetUsd(items))

    const res = await runCopilotPoolBill(t.db, { now: NOW, monthsBack: 0, clientOverride: stub({ usageItems: items }) })
    expect(res.orgRowsWritten).toBe(1)
    expect(res.unclassifiedOrgMonths).toBe(0)
    expect(res.ignoredProducts).toEqual({
      [`${ENT}:2026-06`]: { spark_ai_credits: 77, models_inference: 33 },
    })
    const [row] = await t.client<{ license: string; overage: string; unclassified: string }[]>`
      SELECT license_net_usd::text AS license, overage_net_usd::text AS overage, unclassified_net_usd::text AS unclassified
      FROM copilot_pool_bill WHERE provider_org_id = ${orgAcme}::uuid`
    expect(Number(row!.license)).toBe(3900)
    expect(Number(row!.overage)).toBe(160)
    expect(Number(row!.unclassified)).toBe(0)
    const [{ gh }] = await t.client<{ gh: string }[]>`
      SELECT bill_usd::text AS gh FROM v_finance_bill_totals_month WHERE period_month = ${MONTH}::date AND provider = 'github'`
    expect(Number(gh)).toBe(4060)
    expect(await openCopilotConditions('copilot-bill-unclassified')).toHaveLength(0)
  })

  it('(11) a Copilot line matching NEITHER classifier → unclassified column + visible lane + idempotent alert; C1/Σ=bill still hold', async () => {
    const items: GithubBillingUsageItem[] = [
      item('acme', 'copilot_enterprise', { net: 1000, quantity: 25, product: 'copilot' }),
      item('acme', 'copilot_mystery_new_thing', { net: 55, product: 'copilot' }),
    ]
    const res = await runCopilotPoolBill(t.db, { now: NOW, monthsBack: 0, clientOverride: stub({ usageItems: items }) })
    expect(res.orgRowsWritten).toBe(1)
    expect(res.unclassifiedOrgMonths).toBe(1)

    const [row] = await t.client<{ unclassified: string }[]>`
      SELECT unclassified_net_usd::text AS unclassified FROM copilot_pool_bill WHERE provider_org_id = ${orgAcme}::uuid`
    expect(Number(row!.unclassified)).toBe(55)
    const [{ lane }] = await t.client<{ lane: string }[]>`
      SELECT charge_usd::text AS lane FROM v_finance_copilot_pool_chargeback
      WHERE period_month = ${MONTH}::date AND tool = 'copilot-unclassified' AND cost_owning_unit_id = ${couA}::uuid`
    expect(Number(lane)).toBe(55)

    const first = await openCopilotConditions('copilot-bill-unclassified', 'unclassified-spend')
    expect(first).toHaveLength(1)
    expect(first[0]!.facts).toMatchObject({ org: 'acme', month: MONTH, unclassifiedNetUsd: 55 })
    expect((await countsFor(regionAdminId, 'admin'))['admin-providers']).toBe(1)
    expect(await inboxItemCount()).toBe(0)
    const res2 = await runCopilotPoolBill(t.db, { now: NOW, monthsBack: 0, clientOverride: stub({ usageItems: items }) })
    expect(res2.unclassifiedOrgMonths).toBe(1)
    expect(res2.alertsEmitted).toBe(0)
    const second = await openCopilotConditions('copilot-bill-unclassified', 'unclassified-spend')
    expect(second).toHaveLength(1)
    expect(second[0]!.subject_key).toBe(first[0]!.subject_key)

    const cb = await sumChargebackMonth()
    const bt = await sumBillTotals()
    expect(bt).toBeCloseTo(1055, 6)
    expect(cb).toBeCloseTo(bt, 6)
    expect(await openCopilotConditions('copilot-bill-unclassified', 'conservation-violation')).toHaveLength(0)
  })

  it('(12) C2 lane identity: the three view lanes are exactly the three columns per (cou, month)', async () => {
    const tm12 = await mkTeammate(couA)
    await t.db.insert(schema.teammateIdentityMap).values({
      teammateId: tm12, system: 'github', identifier: 'tm12-gh', identifierKind: 'username',
      enterpriseSlug: ENT, source: 'directory-sync', verifiedAt: new Date(),
    })
    await t.db.insert(schema.reconciliationRecord).values({
      raw: { login: 'tm12-gh' },
      teammateId: tm12, provider: 'github', enterpriseRef: ENT, licenseOrg: 'acme',
      periodDate: '2026-06-10', category: 'copilot_interactive', scope: 'teammate',
      costOwningUnitId: couA, providerEnterpriseId: entId,
      actualUsd: '100', otelAttributedUsd: '0', deltaUsd: '100', spendClass: 'indicative',
      disposition: 'under', status: 'applied',
    })
    const items: GithubBillingUsageItem[] = [
      item('acme', LICENSE, { net: 200, quantity: 5 }),
      item('acme', CREDITS, { gross: 300, discount: 200, net: 100 }),
      item('acme', 'copilot_mystery_new_thing', { net: 7, product: 'copilot' }),
    ]
    await runCopilotPoolBill(t.db, { now: NOW, monthsBack: 0, clientOverride: stub({ usageItems: items }) })
    const lanes = await t.client<{ tool: string; charge: string }[]>`
      SELECT tool, charge_usd::text AS charge FROM v_finance_copilot_pool_chargeback
      WHERE period_month = ${MONTH}::date AND cost_owning_unit_id = ${couA}::uuid
      ORDER BY tool`
    expect(lanes.map((l) => [l.tool, Number(l.charge)])).toEqual([
      ['copilot-license', 200],
      ['copilot-unclassified', 7],
      ['copilot-usage', 100],
    ])
    const sum = lanes.reduce((a, l) => a + Number(l.charge), 0)
    expect(sum).toBe(307)
  })

  it('(13) a SKU matching BOTH classifiers books to OVERAGE — AI-credit priority is a pinned contract, not an accident of code order', () => {
    const items: GithubBillingUsageItem[] = [
      item('acme', 'copilot_enterprise_ai_credits', { gross: 90, discount: 50, net: 40, product: 'copilot' }),
    ]
    const agg = aggregateOrgBill(items)
    expect(agg.overageNetUsd).toBe(40)
    expect(agg.licenseNetUsd).toBeNull()
    expect(agg.unclassifiedNetUsd).toBe(0)
    expect(agg.usageGrossUsd).toBe(90)
    expect((agg.licenseNetUsd ?? 0) + agg.overageNetUsd + agg.unclassifiedNetUsd).toBe(copilotRawNetUsd(items))
  })

  it("(14) a license-ISH Copilot line matching NO anchored seat SKU ('Copilot seat-warmer promo') books UNCLASSIFIED, never license — the safety net catching ambiguity (r1 finding 2)", async () => {
    const items: GithubBillingUsageItem[] = [
      item('acme', 'copilot_enterprise', { net: 1000, quantity: 25, product: 'copilot' }),
      item('acme', 'Copilot seat-warmer promo', { net: 20, quantity: 10, product: 'copilot' }),
      item('acme', 'premium seat subscription', { net: 5, quantity: 1, product: 'copilot' }),
    ]
    const agg = aggregateOrgBill(items)
    expect(agg.licenseNetUsd).toBe(1000)
    expect(agg.unclassifiedNetUsd).toBe(25)
    expect(agg.overageNetUsd).toBe(0)

    const res = await runCopilotPoolBill(t.db, { now: NOW, monthsBack: 0, clientOverride: stub({ usageItems: items }) })
    expect(res.unclassifiedOrgMonths).toBe(1)
    const [row] = await t.client<{ license: string; unclassified: string }[]>`
      SELECT license_net_usd::text AS license, unclassified_net_usd::text AS unclassified
      FROM copilot_pool_bill WHERE provider_org_id = ${orgAcme}::uuid`
    expect(Number(row!.license)).toBe(1000)
    expect(Number(row!.unclassified)).toBe(25)
  })

  it('(15) D3 remediation loop: unclassified month → corrected upstream re-pull → month rewrites to unclassified 0, and the re-read CLEARS the condition', async () => {
    const before: GithubBillingUsageItem[] = [
      item('acme', 'copilot_enterprise', { net: 1000, quantity: 25, product: 'copilot' }),
      item('acme', 'copilot_mystery_new_thing', { net: 55, product: 'copilot' }),
    ]
    const r1 = await runCopilotPoolBill(t.db, { now: NOW, monthsBack: 0, clientOverride: stub({ usageItems: before }) })
    expect(r1.unclassifiedOrgMonths).toBe(1)
    expect(await openCopilotConditions('copilot-bill-unclassified', 'unclassified-spend')).toHaveLength(1)

    const after: GithubBillingUsageItem[] = [
      item('acme', 'copilot_enterprise', { net: 1000, quantity: 25, product: 'copilot' }),
      item('acme', 'copilot_ai_credits', { gross: 60, discount: 5, net: 55, product: 'copilot' }),
    ]
    const r2 = await runCopilotPoolBill(t.db, { now: NOW, monthsBack: 0, clientOverride: stub({ usageItems: after }) })
    expect(r2.unclassifiedOrgMonths).toBe(0)

    const [row] = await t.client<{ license: string; overage: string; unclassified: string }[]>`
      SELECT license_net_usd::text AS license, overage_net_usd::text AS overage,
             unclassified_net_usd::text AS unclassified
      FROM copilot_pool_bill WHERE provider_org_id = ${orgAcme}::uuid`
    expect(Number(row!.license)).toBe(1000)
    expect(Number(row!.overage)).toBe(55)
    expect(Number(row!.unclassified)).toBe(0)
    const [{ lane }] = await t.client<{ lane: string }[]>`
      SELECT charge_usd::text AS lane FROM v_finance_copilot_pool_chargeback
      WHERE period_month = ${MONTH}::date AND tool = 'copilot-unclassified' AND cost_owning_unit_id = ${couA}::uuid`
    expect(Number(lane)).toBe(0)

    expect(await openCopilotConditions('copilot-bill-unclassified')).toHaveLength(0)
    const [{ closed }] = await t.client<{ closed: string }[]>`
      SELECT count(*)::text AS closed FROM alert_condition
       WHERE kind = 'copilot-bill-unclassified' AND facts->>'kind' = 'unclassified-spend' AND cleared_at IS NOT NULL`
    expect(Number(closed)).toBe(1)
    expect((await countsFor(regionAdminId, 'admin'))['admin-providers']).toBeUndefined()
  })

  it('a seat held for part of the month: the fractional quantity is stored as GitHub reports it and the month saves whole, dollars exact', async () => {
    const report: GithubBillingUsageReport = {
      usageItems: [
        item('acme', LICENSE, { net: 486.870968, quantity: 12.483871 }),
        item('acme', CREDITS, { gross: 90, discount: 60, net: 30 }),
        item('beta', LICENSE, { net: 39, quantity: 1 }),
      ],
    }
    const res = await runCopilotPoolBill(t.db, { now: NOW, monthsBack: 0, clientOverride: stub(report) })
    expect(res.failureReasons).toBe('')
    expect(res.enterprisesErrored).toBe(0)
    expect(res.monthsProcessed).toBe(1)
    expect(res.overageAllocationsComputed).toBe(1)
    const rows = await t.client<{ org: string; seats: string; license: string; overage: string }[]>`
      SELECT po.external_org_id AS org, b.seats::text AS seats, b.license_net_usd::text AS license, b.overage_net_usd::text AS overage
        FROM copilot_pool_bill b JOIN provider_org po ON po.id = b.provider_org_id ORDER BY 1`
    expect([...rows]).toEqual([
      { org: 'acme', seats: '12.483871', license: '486.870968', overage: '30.000000' },
      { org: 'beta', seats: '1', license: '39.000000', overage: '0.000000' },
    ])
  })

  it('(8) MEDIUM-1a: an ABSENT net money field THROWS at parse → the month is isolated, not a silent $0', async () => {
    const raw = { usageItems: [{ product: 'Copilot', sku: LICENSE, grossAmount: 4000, quantity: 100, organizationName: 'acme' }] }
    expect(() => BillingUsageReportSchema.parse(raw)).toThrow()
    const parsingClient: BillingReportClient = { getEnterpriseBillingUsage: async () => BillingUsageReportSchema.parse(raw) }
    const res = await runCopilotPoolBill(t.db, { now: NOW, monthsBack: 0, clientOverride: parsingClient })
    expect(res.enterprisesErrored).toBe(1)
    expect(res.failureReasons).toBe('2026-06 read ZodError usageItems.0.netAmount')
    expect(res.monthsProcessed).toBe(0)
    expect(res.orgRowsWritten).toBe(0)
    const [{ n }] = await t.client<{ n: string }[]>`SELECT count(*)::text AS n FROM copilot_pool_bill`
    expect(Number(n)).toBe(0)
  })

  it('(9) MEDIUM-1b: usage present but ALL money reads $0 → sentinel forces unsettled + alert, not a confident $0', async () => {
    const report: GithubBillingUsageReport = {
      usageItems: [
        item('acme', LICENSE, { net: 0, quantity: 100 }),
        item('acme', CREDITS, { gross: 5000, discount: 5000, net: 0 }),
      ],
    }
    const res = await runCopilotPoolBill(t.db, { now: NOW, monthsBack: 0, clientOverride: stub(report) })
    expect(res.orgRowsWritten).toBe(1)
    expect(res.unsettledOrgMonths).toBe(1)
    expect(res.alertsEmitted).toBe(1)

    const [row] = await t.client<{ license: string | null; gross: string; overage: string }[]>`
      SELECT license_net_usd::text AS license, usage_gross_usd::text AS gross, overage_net_usd::text AS overage
      FROM copilot_pool_bill WHERE provider_org_id = ${orgAcme}::uuid`
    expect(row!.license).toBeNull()
    expect(Number(row!.gross)).toBe(5000)
    expect(Number(row!.overage)).toBe(0)

    const [{ unsettled }] = await t.client<{ unsettled: boolean }[]>`
      SELECT unsettled FROM v_finance_bill_totals_month WHERE period_month = ${MONTH}::date AND provider = 'github'`
    expect(unsettled).toBe(true)

    const conds = await openCopilotConditions('copilot-bill-unsettled')
    expect(conds).toHaveLength(1)
    expect(conds[0]!.facts).toMatchObject({ org: 'acme', month: MONTH, usageGrossUsd: 5000 })

    const [{ charge }] = await t.client<{ charge: string }[]>`
      SELECT COALESCE(SUM(charge_usd),0)::text AS charge FROM v_finance_chargeback_month
      WHERE period_month = ${MONTH}::date AND cost_owning_unit_id = ${couA}::uuid
        AND tool IN ('copilot-license', 'copilot-usage', 'copilot-unclassified')`
    expect(Number(charge)).toBe(0)
  })
})

describe('copilot-pool-bill records a pull only when it covers the previous and current month', () => {
  const observed = async () => {
    const rows = await t.client<{ source: string }[]>`
      SELECT source FROM provider_source_observation WHERE kind = 'pull' AND source = ${'copilot-pool-bill:' + entId}`
    return rows.length
  }

  beforeEach(async () => {
    await t.client`DELETE FROM provider_source_observation WHERE source LIKE 'copilot-pool-bill:%'`
  })

  it('a pass over the current month alone records nothing', async () => {
    await runCopilotPoolBill(t.db, { now: NOW, monthsBack: 0, clientOverride: stub({ usageItems: [] }) })
    expect(await observed()).toBe(0)
  })

  it('a backfill of an older month records nothing', async () => {
    await runCopilotPoolBill(t.db, { now: NOW, explicitMonths: ['2026-01-01'], clientOverride: stub({ usageItems: [] }) })
    expect(await observed()).toBe(0)
  })

  it('a pass over both months records the pull; a failing month stops it', async () => {
    await runCopilotPoolBill(t.db, { now: NOW, monthsBack: 1, clientOverride: stub({ usageItems: [] }) })
    expect(await observed()).toBe(1)
    await t.client`DELETE FROM provider_source_observation WHERE source LIKE 'copilot-pool-bill:%'`
    const failing: BillingReportClient = {
      getEnterpriseBillingUsage: async (_year: number, month: number) => {
        if (month === 5) throw new Error('boom')
        return { usageItems: [] }
      },
    }
    await runCopilotPoolBill(t.db, { now: NOW, monthsBack: 1, clientOverride: failing })
    expect(await observed()).toBe(0)
  })
})

describe('copilot-pool-bill names why a billing read failed', () => {
  it('records the HTTP status of the failed read', async () => {
    const refused: BillingReportClient = {
      getEnterpriseBillingUsage: async () => {
        throw Object.assign(new Error('Bad Gateway'), {
          data: { detail: 'enterprises/{ent}/settings/billing/usage returned HTTP 403 :: forbidden' },
        })
      },
    }
    const res = await runCopilotPoolBill(t.db, { now: NOW, explicitMonths: ['2026-01-01'], clientOverride: refused })
    expect(res.readFailureStatuses).toBe('403')
    expect(res.failureReasons).toBe('2026-01 read HTTP 403')
  })
})

describe('copilot-pool-bill names why each month failed, credential, read or save, and fails a run that saved nothing', () => {
  const TOKEN = 'ghp_abcdefghijklmnopqrstuvwxyz0123456789'
  const JUNE = '2026-06-01'
  const MAY = '2026-05-01'
  type MonthCase = 'ok' | 'read HTTP error' | 'read schema error' | 'read network error' | 'save fails' | 'below floor'
  type Outcome = 'clean' | 'warns' | 'fails'

  const httpError = () =>
    Object.assign(new Error(`Bad Gateway ${TOKEN}`), {
      data: { detail: 'enterprises/{ent}/settings/billing/usage returned HTTP 403 :: forbidden' },
    })
  const schemaError = () => BillingUsageReportSchema.parse({ usageItems: [{ product: 'Copilot', sku: LICENSE, quantity: 1, organizationName: TOKEN }] })
  const networkError = () => Object.assign(new TypeError(`fetch failed ${TOKEN}`), { cause: { code: 'ECONNRESET' } })
  const monthStart = (month: number) => `2026-${String(month).padStart(2, '0')}-01`

  const client = (cases: Record<string, MonthCase>): BillingReportClient => ({
    getEnterpriseBillingUsage: async (_year: number, month: number) => {
      const c = cases[monthStart(month)]
      if (c === 'read HTTP error') throw httpError()
      if (c === 'read schema error') return schemaError()
      if (c === 'read network error') throw networkError()
      return { usageItems: [item('acme', LICENSE, { net: 400, quantity: 10 })] }
    },
  })

  async function withTrigger<T>(table: string, body: string, run: () => Promise<T>): Promise<T> {
    await t.client.unsafe(`
      CREATE OR REPLACE FUNCTION ts_pb_force() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN
        ${body}
        RETURN NEW;
      END $$`)
    await t.client.unsafe(`CREATE TRIGGER ts_pb_force BEFORE INSERT ON ${table} FOR EACH ROW EXECUTE FUNCTION ts_pb_force()`)
    try {
      return await run()
    } finally {
      await t.client.unsafe(`DROP TRIGGER IF EXISTS ts_pb_force ON ${table}`)
      await t.client`DROP FUNCTION IF EXISTS ts_pb_force()`
    }
  }

  const failSaveWhere = <T>(condition: string, run: () => Promise<T>) =>
    withTrigger('copilot_repo_naming_month', `IF ${condition} THEN RAISE EXCEPTION 'forced save failure carrying ${TOKEN} and bill items'; END IF;`, run)

  async function withFloor<T>(archivedThrough: string | null, run: () => Promise<T>): Promise<T> {
    await t.client`UPDATE provider_usage_archive_state SET archived_through = ${archivedThrough}::date WHERE id = 'singleton'`
    try {
      return await run()
    } finally {
      await t.client`UPDATE provider_usage_archive_state SET archived_through = NULL WHERE id = 'singleton'`
    }
  }

  function outcomeOf(res: Awaited<ReturnType<typeof runCopilotPoolBill>>): { outcome: Outcome; thrown: string } {
    try {
      failIfNothingRead(res)
      return { outcome: deriveRunWarnings(res).some((w) => w.includes('credential, read or save failure(s)')) ? 'warns' : 'clean', thrown: '' }
    } catch (err) {
      return { outcome: 'fails', thrown: (err as Error).message }
    }
  }

  function expectNothingLeaks(res: Awaited<ReturnType<typeof runCopilotPoolBill>>, thrown: string, label: string, logged: string[] = []) {
    for (const text of [res.failureReasons, thrown, ...deriveRunWarnings(res), ...logged]) {
      expect(text, label).not.toContain('ghp_')
      expect(text, label).not.toMatch(/forced save failure|bill items|Bad Gateway|fetch failed|INSERT/)
    }
  }

  const table: {
    june: MonthCase
    may: MonthCase
    errored: number
    reasons: string
    processed: number
    run: number
    outcome: Outcome
  }[] = [
    { june: 'ok', may: 'ok', errored: 0, reasons: '', processed: 2, run: 1, outcome: 'clean' },
    { june: 'ok', may: 'read HTTP error', errored: 1, reasons: '2026-05 read HTTP 403', processed: 1, run: 1, outcome: 'warns' },
    { june: 'read HTTP error', may: 'read HTTP error', errored: 2, reasons: '2026-06 read HTTP 403; 2026-05 read HTTP 403', processed: 0, run: 0, outcome: 'fails' },
    { june: 'ok', may: 'read schema error', errored: 1, reasons: '2026-05 read ZodError usageItems.0.netAmount', processed: 1, run: 1, outcome: 'warns' },
    {
      june: 'read schema error',
      may: 'read schema error',
      errored: 2,
      reasons: '2026-06 read ZodError usageItems.0.netAmount; 2026-05 read ZodError usageItems.0.netAmount',
      processed: 0,
      run: 0,
      outcome: 'fails',
    },
    { june: 'ok', may: 'read network error', errored: 1, reasons: '2026-05 read code ECONNRESET', processed: 1, run: 1, outcome: 'warns' },
    { june: 'ok', may: 'save fails', errored: 1, reasons: '2026-05 save code P0001', processed: 1, run: 1, outcome: 'warns' },
    { june: 'save fails', may: 'save fails', errored: 2, reasons: '2026-06 save code P0001; 2026-05 save code P0001', processed: 0, run: 0, outcome: 'fails' },
    { june: 'read HTTP error', may: 'save fails', errored: 2, reasons: '2026-06 read HTTP 403; 2026-05 save code P0001', processed: 0, run: 0, outcome: 'fails' },
    { june: 'save fails', may: 'below floor', errored: 1, reasons: '2026-06 save code P0001', processed: 0, run: 1, outcome: 'warns' },
  ]

  it('the state table: each pair of month cases gives the failed count, the reasons, the months saved, the enterprise counted and the run outcome', async () => {
    const seen: unknown[] = []
    const warn = vi.spyOn(consola, 'warn').mockImplementation(() => {})
    try {
      for (const row of table) {
        const cases: Record<string, MonthCase> = { [JUNE]: row.june, [MAY]: row.may }
        const saveFails = Object.entries(cases).filter(([, c]) => c === 'save fails').map(([m]) => `'${m}'::date`)
        const belowFloor = row.may === 'below floor' ? JUNE : null
        const run = () => runCopilotPoolBill(t.db, { now: NOW, monthsBack: 1, clientOverride: client(cases) })
        warn.mockClear()
        const res = await withFloor(belowFloor, () => (saveFails.length > 0 ? failSaveWhere(`NEW.month IN (${saveFails.join(', ')})`, run) : run()))
        const logged = warn.mock.calls.map((args) => args.map(String).join(' '))

        const { outcome, thrown } = outcomeOf(res)
        const label = `${row.june} / ${row.may}`
        seen.push({ ...row, errored: res.enterprisesErrored, reasons: res.failureReasons, processed: res.monthsProcessed, run: res.enterprisesRun, outcome })
        expect(logged.filter((l) => l.includes(' failed: ')), label).toHaveLength(row.errored)
        expectNothingLeaks(res, thrown, label, logged)
        if (row.outcome === 'fails') expect(thrown, label).toContain(row.reasons)
      }
    } finally {
      warn.mockRestore()
    }
    expect(seen).toEqual(table)
  })

  it('a run whose reads succeed but whose every save fails is not counted as run, so the scheduled worker fails', async () => {
    const res = await failSaveWhere(`NEW.month = '${JUNE}'::date`, () =>
      runCopilotPoolBill(t.db, { now: NOW, monthsBack: 0, clientOverride: client({}) }),
    )
    expect(res).toMatchObject({ enterprisesRun: 0, enterprisesErrored: 1, monthsProcessed: 0, orgRowsWritten: 0, failureReasons: '2026-06 save code P0001' })
    expect(() => failIfNothingRead(res)).toThrow(
      'no pooled billing month could be read and saved: 1 credential, read or save failure(s) (2026-06 save code P0001)',
    )
    const [{ n }] = await t.client<{ n: string }[]>`SELECT count(*)::text AS n FROM copilot_pool_bill`
    expect(Number(n)).toBe(0)
  })

  it('a broken overage conservation check is a save failure named by its error class', async () => {
    const overageBill = { usageItems: [item('acme', LICENSE, { net: 400, quantity: 10 }), item('acme', CREDITS, { gross: 60, discount: 10, net: 50 })] }
    const res = await withTrigger('copilot_overage_allocation', 'NEW.allocated_usd := NEW.allocated_usd + 0.01;', () =>
      runCopilotPoolBill(t.db, { now: NOW, monthsBack: 0, clientOverride: stub(overageBill) }),
    )
    expect(res).toMatchObject({ enterprisesRun: 0, enterprisesErrored: 1, failureReasons: '2026-06 save CopilotOverageConservationError' })
  })

  describe('across two enterprises, each failing on its own', () => {
    const made: string[] = []

    async function mkEnterprise(kind: 'pat' | 'app-malformed-key' | 'app-missing-key', letter: 'a' | 'b'): Promise<string> {
      const slug = `ts-pool-${letter}-${randomUUID().slice(0, 8)}`
      const secretName = `${slug}-cred`
      if (kind === 'pat') {
        vi.stubEnv(envKeyForSecret('github', secretName)!, 'test-pat-value-not-a-pem')
      }
      if (kind === 'app-malformed-key') {
        vi.stubEnv(envKeyForGithubAppKey(secretName)!, Buffer.from('not a pem private key').toString('base64'))
      }
      const [ent] = await t.db
        .insert(schema.providerEnterprise)
        .values({
          provider: 'github',
          externalId: slug,
          displayName: slug,
          reconciliationMode: 'reconciled',
          credentialSecretName: secretName,
          githubAppId: kind === 'pat' ? null : '12345',
        })
        .returning({ id: schema.providerEnterprise.id })
      made.push(ent!.id)
      return ent!.id
    }

    const namingRows = async (id: string) => {
      const [{ n }] = await t.client<{ n: string }[]>`
        SELECT count(*)::text AS n FROM copilot_repo_naming_month WHERE provider_enterprise_id = ${id}::uuid AND month = ${JUNE}::date`
      return Number(n)
    }

    beforeEach(() => {
      vi.spyOn(GithubCopilotClient, 'withPat').mockImplementation(
        () => ({ getEnterpriseBillingUsage: async () => ({ usageItems: [] }) }) as unknown as GithubCopilotClient,
      )
    })

    afterEach(async () => {
      vi.restoreAllMocks()
      vi.unstubAllEnvs()
      for (const id of made.splice(0)) {
        await t.client`UPDATE provider_enterprise SET reconciliation_mode = 'indicative' WHERE id = ${id}::uuid`
      }
    })

    it('a malformed App key on one enterprise counts as its credential failure; the other still saves', async () => {
      await mkEnterprise('app-malformed-key', 'a')
      const good = await mkEnterprise('pat', 'b')
      const res = await runCopilotPoolBill(t.db, { now: NOW, monthsBack: 0 })
      expect(res).toMatchObject({ enterprisesErrored: 1, enterprisesRun: 1, monthsProcessed: 1, failureReasons: 'credential Error' })
      expect(outcomeOf(res).outcome).toBe('warns')
      expect(await namingRows(good)).toBe(1)
    })

    it('one enterprise whose every save fails and one that saves: the run warns and counts one enterprise', async () => {
      const bad = await mkEnterprise('pat', 'a')
      const good = await mkEnterprise('pat', 'b')
      const res = await failSaveWhere(`NEW.provider_enterprise_id = '${bad}'::uuid`, () => runCopilotPoolBill(t.db, { now: NOW, monthsBack: 0 }))
      expect(res).toMatchObject({ enterprisesErrored: 1, enterprisesRun: 1, failureReasons: '2026-06 save code P0001' })
      expect(outcomeOf(res).outcome).toBe('warns')
      expect(await namingRows(good)).toBe(1)
      expect(await namingRows(bad)).toBe(0)
    })

    it('one enterprise with no App key and one whose every save fails: nothing saved, so the run fails', async () => {
      await mkEnterprise('app-missing-key', 'a')
      const saving = await mkEnterprise('pat', 'b')
      const res = await failSaveWhere(`NEW.provider_enterprise_id = '${saving}'::uuid`, () => runCopilotPoolBill(t.db, { now: NOW, monthsBack: 0 }))
      expect(res).toMatchObject({
        enterprisesErrored: 2,
        enterprisesRun: 0,
        failureReasons: 'credential MissingGithubAppKeyError; 2026-06 save code P0001',
      })
      const { outcome, thrown } = outcomeOf(res)
      expect(outcome).toBe('fails')
      expectNothingLeaks(res, thrown, 'two enterprises')
    })
  })
})

describe('copilot-pool-bill keeps Copilot items by repository, outside the bill', () => {
  const named = (org: string | null, repo: string | null, sku: string, net: number) => ({
    ...item(org, sku, { net, gross: net }),
    repositoryName: repo,
  })
  const repoRows = () => t.client<{ repo_key: string; repo_fingerprint: string | null; sku: string; net: string; items: number }[]>`
    SELECT repo_key, repo_fingerprint, sku, net_usd::text AS net, item_count AS items FROM copilot_repo_spend
     WHERE month = ${MONTH}::date ORDER BY repo_key, sku`
  const naming = async () => {
    const [r] = await t.client<{ total: number; named: number }[]>`
      SELECT items_total AS total, items_named AS named FROM copilot_repo_naming_month
       WHERE month = ${MONTH}::date AND provider_enterprise_id = ${entId}::uuid`
    return r
  }

  it('stores named Copilot items per repository and counts the fill rate, whole-name or bare-name', async () => {
    const report: GithubBillingUsageReport = {
      usageItems: [
        item('acme', LICENSE, { net: 400, quantity: 10 }),
        named('acme', 'acme/web', CREDITS, 5),
        named('acme', 'web', CREDITS, 2),
        named('acme', 'api', CREDITS, 1),
        { ...named('acme', 'ignored-repo', 'Actions minutes', 9), product: 'Actions' },
      ],
    }
    await runCopilotPoolBill(t.db, { now: NOW, monthsBack: 0, clientOverride: stub(report) })
    const rows = await repoRows()
    expect(rows.map((r) => [r.repo_key, Number(r.net), r.items])).toEqual([
      ['acme/api', 1, 1],
      ['acme/web', 7, 2],
    ])
    expect(rows.map((r) => r.repo_fingerprint)).toEqual([githubRepoFingerprint('acme/api'), githubRepoFingerprint('acme/web')])
    expect(await naming()).toEqual({ total: 4, named: 3 })
    const [{ s }] = await t.client<{ s: string }[]>`SELECT COALESCE(SUM(overage_net_usd), 0)::text AS s FROM copilot_pool_bill`
    expect(Number(s)).toBe(8)
  })

  it('a re-pull of the month replaces its repository rows and its fill rate', async () => {
    await runCopilotPoolBill(t.db, {
      now: NOW,
      monthsBack: 0,
      clientOverride: stub({ usageItems: [item('acme', LICENSE, { net: 400, quantity: 10 }), named('acme', 'acme/web', CREDITS, 5)] }),
    })
    expect((await repoRows()).map((r) => r.repo_key)).toEqual(['acme/web'])
    await runCopilotPoolBill(t.db, {
      now: NOW,
      monthsBack: 0,
      clientOverride: stub({ usageItems: [item('acme', LICENSE, { net: 400, quantity: 10 }), named('acme', 'acme/api', CREDITS, 3), named('acme', null, CREDITS, 1)] }),
    })
    const rows = await repoRows()
    expect(rows.map((r) => [r.repo_key, Number(r.net)])).toEqual([['acme/api', 3]])
    expect(await naming()).toEqual({ total: 3, named: 1 })
  })
})
