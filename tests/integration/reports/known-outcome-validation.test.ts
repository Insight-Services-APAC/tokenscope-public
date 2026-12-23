// @vitest-environment node
import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import type { PostgresJsDatabase } from 'drizzle-orm/postgres-js'
import { startTestDb, stopTestDb, type TestDb } from '../helpers/db'
import { buildUsageRollup } from '../helpers/usage-rollup'
import {
  seedKnownOutcomeCompany,
  seedCostCentreProjectSumBack,
  KO_NOW,
  KO_MAY_WINDOW,
  KO_MAY_PARTIAL_WINDOW,
  KO_MAR_WINDOW,
  KO_MAR_ARM1_ACTIVITY,
  KO_MAR_ARM2_ACTIVITY,
  KO_MAR_MEMBER_UNTAGGED_USD,
  type CostCentreSumBackIds,
  type KnownOutcomeIds,
} from '../helpers/known-outcome-fixture'
import {
  completeCostCentreProjectResidual,
  completeOneProjectSpend,
  completeProjectSpend,
} from '../../../server/usage/complete-spend'
import {
  fetchAcrossKpis,
  fetchAcrossRegionCards,
  fetchAcrossChargebackByRegion,
  fetchProviderSplit,
  fetchAcrossDrivers,
  fetchAcrossChargebackTrend,
  fetchAcrossChargebackDow,
} from '../../../server/reporting/across-regions'
import {
  fetchCostCentreCards,
  fetchCostCentreBurnDrill,
  fetchCostCentreBurnDrivers,
  type CostCentreRef,
} from '../../../server/reporting/cost-centres'
import {
  fetchFinanceBillCheck,
  fetchFinanceCous,
  fetchFinanceExemptGap,
  fetchAnthropicCharges,
  fetchFinanceProjectOverlay,
} from '../../../server/reporting/finance'
import { getMyUsage } from '../../../server/utils/me-queries'
import { resolveServerClock } from '../../../shared/reports/clock'
import { projectSpendByActivity } from '../helpers/project-spend'

const CLOCK = resolveServerClock(new Date('2026-12-31T12:00:00Z'))


type Tx = PostgresJsDatabase<Record<string, unknown>>

let t: TestDb
let tx: Tx
let ids: KnownOutcomeIds
let marIds: CostCentreSumBackIds
let ccs: CostCentreRef[]

const WIN = KO_MAY_WINDOW
const monthCtx = { month: '2026-05', now: KO_NOW }

beforeAll(async () => {
  t = await startTestDb()
  process.env.DATABASE_URL = t.url
  ids = await seedKnownOutcomeCompany(t)
  marIds = await seedCostCentreProjectSumBack(t, ids)
  tx = t.db as unknown as Tx

  const rows = await t.client<
    { id: string; code: string; display_name: string; region_id: string; region_code: string }[]
  >`SELECT ou.id::text AS id, ou.code, ou.display_name, ou.region_id::text AS region_id, r.code AS region_code
      FROM org_unit ou JOIN region r ON r.id = ou.region_id WHERE ou.is_cost_owning_unit = TRUE ORDER BY r.code, ou.display_name`
  ccs = rows.map((r) => ({
    id: r.id,
    code: r.code,
    displayName: r.display_name,
    regionId: r.region_id,
    regionCode: r.region_code,
  }))
  await buildUsageRollup(t.db)
}, 180_000)

afterAll(async () => {
  await stopTestDb(t)
})

describe('§A usage — v_complete_usage totals (attribution ∪ unaccounted gap)', () => {
  it('whole-company §A usage = 915 (claude 900 = OTel 850 + gap 50) + (copilot 15)', async () => {
    const kpis = await fetchAcrossKpis(tx, WIN, { copilotChargeback: false, momMonthRange: null, now: KO_NOW })
    expect(kpis.genuineUsd).toBeCloseTo(915, 6)
    expect(kpis.activeUsers).toBe(4)
    expect(kpis.tokens).toBe(1_830_000)
    expect(kpis.momDeltaPct).toBeNull()
  })

  it('raw view: Σ v_complete_usage cost = 915 and splits claude 900 / copilot 15', async () => {
    const [row] = await t.client<{ total: string; claude: string; copilot: string }[]>`
      SELECT COALESCE(SUM(cost_usd),0)::text AS total,
             COALESCE(SUM(cost_usd) FILTER (WHERE tool='claude-code'),0)::text AS claude,
             COALESCE(SUM(cost_usd) FILTER (WHERE tool='copilot-cli'),0)::text AS copilot
      FROM v_complete_usage
      WHERE ts_event >= ${WIN.startIso}::timestamptz AND ts_event < ${WIN.endIso}::timestamptz`
    expect(Number(row!.total)).toBeCloseTo(915, 6)
    expect(Number(row!.claude)).toBeCloseTo(900, 6)
    expect(Number(row!.copilot)).toBeCloseTo(15, 6)
  })

  it('§A by region: APAC = 715 (350+300+50 + copilot 15), EMEA = 200 — cards sum back to 915', async () => {
    const cards = await fetchAcrossRegionCards(tx, WIN, { copilotChargeback: false })
    const apac = cards.find((r) => r.code === 'apac')!
    const emea = cards.find((r) => r.code === 'emea')!
    expect(apac.genuineUsd).toBeCloseTo(715, 6)
    expect(emea.genuineUsd).toBeCloseTo(200, 6)
    expect(apac.activeUsers).toBe(3)
    expect(emea.activeUsers).toBe(1)
    expect(cards.reduce((a, c) => a + c.genuineUsd, 0)).toBeCloseTo(915, 6)
  })

  it('§A provider split: claude 900 (4 users) / copilot 15 (2 users) — sums back to 915', async () => {
    const s = await fetchProviderSplit(tx, WIN)
    expect(s.claudeCode.spendUsd).toBeCloseTo(900, 6)
    expect(s.claudeCode.activeUsers).toBe(4)
    expect(s.copilotCli.spendUsd).toBeCloseTo(15, 6)
    expect(s.copilotCli.activeUsers).toBe(2)
    expect(s.copilotAgent.spendUsd).toBeCloseTo(0, 6)
    expect(s.copilotAgent.activeUsers).toBe(0)
    expect(s.other.spendUsd).toBeCloseTo(0, 6)
    expect(
      s.claudeCode.spendUsd + s.copilotCli.spendUsd + s.copilotAgent.spendUsd + s.other.spendUsd,
    ).toBeCloseTo(915, 6)
  })

  it('§A model drivers sum back to 915 (claude-sonnet 850 + NULL-model residual 65)', async () => {
    const { rows, headlineUsd } = await fetchAcrossDrivers(tx, WIN, 'model')
    expect(headlineUsd).toBeCloseTo(915, 6)
    const sonnet = rows.find((r) => r.label === 'claude-sonnet-4-6')!
    const unattributed = rows.find((r) => r.key.startsWith('__null_') || r.label === 'Unattributed')!
    expect(sonnet.usd).toBeCloseTo(850, 6)
    expect(unattributed.usd).toBeCloseTo(65, 6)
    expect(rows.reduce((a, r) => a + r.usd, 0)).toBeCloseTo(915, 6)
  })
})

describe('cost-centre burn — §A, homed by the tagged project cost_owning_unit', () => {
  it('CTO APAC burn = 100 (only proj-scholarship homes here) — the "$101.71" case', async () => {
    const { cards } = await fetchCostCentreCards(tx, ccs, WIN, monthCtx, { copilotChargeback: false })
    const cto = cards.find((c) => c.id === ids.uApacCto)!
    expect(cto.burnUsd).toBeCloseTo(100, 6)
    expect(cto.allocationUsd).toBeCloseTo(500, 6)
  })

  it('APAC Delivery burn = 550 (alice deliveryx 250 + bob 300), EMEA Delivery burn = 200', async () => {
    const { cards } = await fetchCostCentreCards(tx, ccs, WIN, monthCtx, { copilotChargeback: false })
    expect(cards.find((c) => c.id === ids.uApacDelivery)!.burnUsd).toBeCloseTo(550, 6)
    expect(cards.find((c) => c.id === ids.uEmeaDelivery)!.burnUsd).toBeCloseTo(200, 6)
    expect(cards.find((c) => c.id === ids.uApac)!.burnUsd).toBeCloseTo(0, 6)
    expect(cards.find((c) => c.id === ids.uEmea)!.burnUsd).toBeCloseTo(0, 6)
  })

  it('INVARIANT: Σ cost-centre burns = 850 = total claude §A (900) − untagged dave (50); copilot 15 excluded', async () => {
    const { cards } = await fetchCostCentreCards(tx, ccs, WIN, monthCtx, { copilotChargeback: false })
    const sumBurns = cards.reduce((a, c) => a + c.burnUsd, 0)
    expect(sumBurns).toBeCloseTo(850, 6)
    const [row] = await t.client<{ total: string }[]>`
      SELECT COALESCE(SUM(cost_usd),0)::text AS total FROM v_complete_usage
      WHERE cost_owning_unit_id IS NOT NULL
        AND ts_event >= ${WIN.startIso}::timestamptz AND ts_event < ${WIN.endIso}::timestamptz`
    expect(Number(row!.total)).toBeCloseTo(850, 6)
  })

  it('the burn DRILL reconciles to the card burn (apac.cto = 100, all claude, copilot excluded)', async () => {
    const drill = await fetchCostCentreBurnDrill(tx, ids.uApacCto, WIN)
    expect(drill.burnUsd).toBeCloseTo(100, 6)
    expect(drill.vendor.claudeUsd).toBeCloseTo(100, 6)
    expect(drill.vendor.copilotUsd).toBeCloseTo(0, 6)
  })

  it('the apac.cto teammate driver shows alice at 100 — NOT her personal 350 (project-homed axis)', async () => {
    const { rows, headlineUsd } = await fetchCostCentreBurnDrivers(tx, ids.uApacCto, WIN, 'teammate', 100)
    expect(headlineUsd).toBeCloseTo(100, 6)
    const aliceRow = rows.find((r) => r.label === 'alice@ko.test')!
    expect(aliceRow.usd).toBeCloseTo(100, 6)
    expect(rows.reduce((a, r) => a + r.usd, 0)).toBeCloseTo(100, 6)
  })
})

describe('cost-centre → project sum-back on the §A lane', () => {
  const MAR = KO_MAR_WINDOW

  it('project spend is one lane: deliveryx 165 (120 OTel + 45 reconciled), atlas 80, scholarship 91', async () => {
    const spend = await completeProjectSpend(tx, MAR, {
      projectIds: [marIds.projAtlas, ids.projDeliveryx, ids.projScholarship],
    })
    const deliveryx = spend.get(ids.projDeliveryx)!
    expect(deliveryx.costUsd).toBeCloseTo(165, 6)
    expect(deliveryx.otelUsd).toBeCloseTo(120, 6)
    expect(deliveryx.reconciledUsd).toBeCloseTo(45, 6)
    expect(spend.get(marIds.projAtlas)!.costUsd).toBeCloseTo(80, 6)
    expect(spend.get(ids.projScholarship)!.costUsd).toBeCloseTo(91, 6)
  })

  it('APAC Delivery: Σ projects + ingestOnly + untagged + foreignProject − offCentre = burn (278)', async () => {
    const { cards } = await fetchCostCentreCards(tx, ccs, MAR, null, { copilotChargeback: false })
    const burn = cards.find((c) => c.id === ids.uApacDelivery)!.burnUsd
    expect(burn).toBeCloseTo(278, 6)

    const spend = await completeProjectSpend(tx, MAR, {
      projectIds: [ids.projDeliveryx, marIds.projAtlas],
    })
    const sumProjects = [...spend.values()].reduce((a, s) => a + s.costUsd, 0)
    expect(sumProjects).toBeCloseTo(245, 6)

    const residual = await completeCostCentreProjectResidual(tx, ids.uApacDelivery, MAR)
    expect(residual.burnUsd).toBeCloseTo(burn, 6)
    expect(residual.ingestOnlyUsd).toBeCloseTo(33, 6)
    expect(residual.untaggedUsd).toBeCloseTo(18, 6)
    expect(residual.foreignProjectUsd).toBeCloseTo(27, 6)
    expect(residual.offCentreUsd).toBeCloseTo(45, 6)

    expect(
      sumProjects +
        residual.ingestOnlyUsd +
        residual.untaggedUsd +
        residual.foreignProjectUsd -
        residual.offCentreUsd,
    ).toBeCloseTo(residual.burnUsd, 6)
  })

  it('UNTAGGED RECONCILED money lands in a named term, and the identity still closes', async () => {
    const residual = await completeCostCentreProjectResidual(tx, ids.uApacDelivery, MAR)
    expect(residual.memberUntaggedUsd).toBeCloseTo(KO_MAR_MEMBER_UNTAGGED_USD, 6)

    const [row] = await t.client<{ total: string }[]>`
      SELECT COALESCE(SUM(cost_usd), 0)::text AS total FROM v_complete_usage
      WHERE usage_provenance = 'api-reconciled' AND project_id IS NULL
        AND cost_owning_unit_id IS NULL AND teammate_id = ${ids.bob}::uuid
        AND ts_event >= ${MAR.startIso}::timestamptz AND ts_event < ${MAR.endIso}::timestamptz`
    expect(Number(row!.total)).toBeCloseTo(KO_MAR_MEMBER_UNTAGGED_USD, 6)

    expect(residual.burnUsd).toBeCloseTo(278, 6)
    expect(residual.untaggedUsd).toBeCloseTo(18, 6)
    const spend = await completeProjectSpend(tx, MAR, {
      projectIds: [ids.projDeliveryx, marIds.projAtlas],
    })
    expect([...spend.values()].reduce((a, s) => a + s.costUsd, 0)).toBeCloseTo(245, 6)
  })

  it('CTO APAC: the mirror case — Σ projects 91 − offCentre 27 = burn (64)', async () => {
    const { cards } = await fetchCostCentreCards(tx, ccs, MAR, null, { copilotChargeback: false })
    const burn = cards.find((c) => c.id === ids.uApacCto)!.burnUsd
    expect(burn).toBeCloseTo(64, 6)

    const spend = await completeProjectSpend(tx, MAR, { projectIds: [ids.projScholarship] })
    const sumProjects = [...spend.values()].reduce((a, s) => a + s.costUsd, 0)
    expect(sumProjects).toBeCloseTo(91, 6)

    const residual = await completeCostCentreProjectResidual(tx, ids.uApacCto, MAR)
    expect(residual.burnUsd).toBeCloseTo(burn, 6)
    expect(residual.offCentreUsd).toBeCloseTo(27, 6)
    expect(residual.ingestOnlyUsd).toBeCloseTo(0, 6)
    expect(residual.untaggedUsd).toBeCloseTo(0, 6)
    expect(residual.foreignProjectUsd).toBeCloseTo(0, 6)
    expect(residual.memberUntaggedUsd).toBeCloseTo(0, 6)

    expect(
      sumProjects +
        residual.ingestOnlyUsd +
        residual.untaggedUsd +
        residual.foreignProjectUsd -
        residual.offCentreUsd,
    ).toBeCloseTo(residual.burnUsd, 6)
  })

  it('the residual is NOT a rounding term: dropping any one of it breaks the identity', async () => {
    const residual = await completeCostCentreProjectResidual(tx, ids.uApacDelivery, MAR)
    const { notBrokenDownUsd, notBrokenDownPeople, ...terms } = residual
    expect(notBrokenDownUsd).toBe(0)
    expect(notBrokenDownPeople).toBe(0)
    for (const [label, usd] of Object.entries(terms)) {
      expect(Math.abs(usd as number), `${label} must be materially non-zero`).toBeGreaterThan(1)
    }
  })

  it('the `untagged` TERM is schema-legal but UNREACHABLE in production — and stays anyway', async () => {
    const [planted] = await t.client<{ n: string }[]>`
      SELECT COUNT(*)::text AS n FROM attribution_record
      WHERE claude_session_id = 'ko-mar-untagged-bob'`
    expect(Number(planted!.n)).toBe(1)
    const residual = await completeCostCentreProjectResidual(tx, ids.uApacDelivery, MAR)
    expect(residual.untaggedUsd).toBeCloseTo(18, 6)
    expect(residual.ingestOnlyUsd).toBeCloseTo(33, 6)
  })

  it('ACTIVITY reaches the project mix from BOTH taggable arms (mig 0113)', async () => {
    const mix = await projectSpendByActivity(tx, ids.projDeliveryx, MAR)
    const byActivity = new Map(mix.map((m) => [m.activity, m.costUsd]))

    const capitalised = (name: string) => name.charAt(0).toUpperCase() + name.slice(1)
    expect(byActivity.get(capitalised(KO_MAR_ARM1_ACTIVITY))).toBeCloseTo(120, 6)
    expect(byActivity.get(capitalised(KO_MAR_ARM2_ACTIVITY))).toBeCloseTo(45, 6)
    expect(byActivity.get(null) ?? 0).toBeCloseTo(0, 6)
    expect(byActivity.has(null)).toBe(false)

    const headline = await completeOneProjectSpend(tx, ids.projDeliveryx, MAR)
    expect(headline.costUsd).toBeCloseTo(165, 6)
    expect(mix.reduce((a, m) => a + m.costUsd, 0)).toBeCloseTo(headline.costUsd, 6)
  })

  it('arm 3 can never enter a project figure, on any project, at any grain', async () => {
    const spend = await completeProjectSpend(tx, MAR)
    const anyIngestOnly = [...spend.values()].some((s) => s.costUsd + 1e-9 < s.otelUsd + s.reconciledUsd)
    expect(anyIngestOnly).toBe(false)
    for (const [projectId, s] of spend) {
      expect(s.otelUsd + s.reconciledUsd, `project ${projectId}`).toBeCloseTo(s.costUsd, 6)
    }
    const [row] = await t.client<{ total: string }[]>`
      SELECT COALESCE(SUM(cost_usd), 0)::text AS total FROM v_complete_usage
      WHERE usage_provenance = 'provider-usage' AND project_id IS NOT NULL`
    expect(Number(row!.total)).toBeCloseTo(0, 6)
  })
})

describe('personal "My usage" (alice) vs CTO-APAC burn vs CTO-APAC chargeback', () => {
  it("alice's personal usage total = 350 (scholarship 100 + deliveryx 250)", async () => {
    const usage = await getMyUsage(tx, ids.alice, KO_NOW)
    expect(usage.total_cost_usd).toBe('350.00')
    const byCode = new Map(usage.buckets.map((b) => [b.project_code, b.cost_usd]))
    expect(byCode.get('PROJ-SCHOLARSHIP')).toBe('100.00')
    expect(byCode.get('PROJ-DELIVERYX')).toBe('250.00')
    expect(usage.unallocated.total_cost_usd).toBe('5.00')
  })

  it('PROOF: personal 350 ≠ CC-burn 100 ≠ CC-chargeback 350 — all correct-by-design', async () => {
    const usage = await getMyUsage(tx, ids.alice, KO_NOW)
    const { cards } = await fetchCostCentreCards(tx, ccs, WIN, monthCtx, { copilotChargeback: false })
    const cto = cards.find((c) => c.id === ids.uApacCto)!
    const charges = await fetchAnthropicCharges(tx, ids.uApacCto, WIN)

    const personal = Number(usage.total_cost_usd)
    const burn = cto.burnUsd
    const chargeback = charges.totalUsd

    expect(personal).toBeCloseTo(350, 6)
    expect(burn).toBeCloseTo(100, 6)
    expect(chargeback).toBeCloseTo(350, 6)
    expect(personal).toBeCloseTo(chargeback, 6)
    expect(burn).not.toBeCloseTo(chargeback, 1)
  })
})

describe('§B chargeback — per-cost-centre, teammate-homed (Anthropic) + pooled (Copilot)', () => {
  it('CTO APAC chargeback = 350 (alice full bill homes to her emit-unit) — burn was 100', async () => {
    const charges = await fetchAnthropicCharges(tx, ids.uApacCto, WIN)
    expect(charges.totalUsd).toBeCloseTo(350, 6)
    expect(charges.charges).toHaveLength(1)
    expect(charges.charges[0]!.label).toBe('alice@ko.test')
  })

  it('APAC Delivery chargeback = 300 (bob), EMEA Delivery = 200 (carol), apac default = 50 (dave)', async () => {
    expect((await fetchAnthropicCharges(tx, ids.uApacDelivery, WIN)).totalUsd).toBeCloseTo(300, 6)
    expect((await fetchAnthropicCharges(tx, ids.uEmeaDelivery, WIN)).totalUsd).toBeCloseTo(200, 6)
    expect((await fetchAnthropicCharges(tx, ids.uApac, WIN)).totalUsd).toBeCloseTo(50, 6)
  })

  it('per-CoU chargeable — Copilot pool ($40) held back OFF (Σ 900), folded ON (Σ 940)', async () => {
    const off = await fetchFinanceCous(tx, WIN, { copilotChargeback: false })
    const on = await fetchFinanceCous(tx, WIN, { copilotChargeback: true })

    const ctoOff = off.find((r) => r.couId === ids.uApacCto)!
    expect(ctoOff.anthropicUsd).toBeCloseTo(350, 6)
    expect(ctoOff.copilotUsd).toBeCloseTo(0, 6)

    const delOff = off.find((r) => r.couId === ids.uApacDelivery)!
    expect(delOff.anthropicUsd).toBeCloseTo(300, 6)
    expect(delOff.copilotUsd).toBeCloseTo(40, 6)
    expect(delOff.copilotPending).toBe(true)
    expect(delOff.chargeableUsd).toBeCloseTo(300, 6)

    const delOn = on.find((r) => r.couId === ids.uApacDelivery)!
    expect(delOn.copilotPending).toBe(false)
    expect(delOn.chargeableUsd).toBeCloseTo(340, 6)

    expect(off.reduce((a, r) => a + r.chargeableUsd, 0)).toBeCloseTo(900, 6)
    expect(on.reduce((a, r) => a + r.chargeableUsd, 0)).toBeCloseTo(940, 6)
  })

  it('INVARIANT: Σ Anthropic chargeback = 900; by region APAC = 700, EMEA = 200', async () => {
    const [row] = await t.client<{ total: string; apac: string; emea: string }[]>`
      SELECT COALESCE(SUM(charge_usd),0)::text AS total,
             COALESCE(SUM(charge_usd) FILTER (WHERE region_id = ${ids.regionApac}::uuid),0)::text AS apac,
             COALESCE(SUM(charge_usd) FILTER (WHERE region_id = ${ids.regionEmea}::uuid),0)::text AS emea
      FROM v_finance_chargeback_month
      WHERE tool NOT IN ('copilot-license', 'copilot-usage', 'copilot-unclassified')
        AND period_month >= '2026-05-01'::date AND period_month < '2026-06-01'::date`
    expect(Number(row!.total)).toBeCloseTo(900, 6)
    expect(Number(row!.apac)).toBeCloseTo(700, 6)
    expect(Number(row!.emea)).toBeCloseTo(200, 6)
  })

  it('chargeback-by-region sums back to the chargeable headline (OFF 900 / ON 940)', async () => {
    const off = await fetchAcrossChargebackByRegion(tx, WIN, { copilotChargeback: false })
    const on = await fetchAcrossChargebackByRegion(tx, WIN, { copilotChargeback: true })
    expect(off.reduce((a, r) => a + r.chargeableUsd, 0)).toBeCloseTo(900, 6)
    expect(on.reduce((a, r) => a + r.chargeableUsd, 0)).toBeCloseTo(940, 6)
    const apacOff = off.find((r) => r.regionId === ids.regionApac)!
    const apacOn = on.find((r) => r.regionId === ids.regionApac)!
    expect(apacOff.chargeableUsd).toBeCloseTo(700, 6)
    expect(apacOn.chargeableUsd).toBeCloseTo(740, 6)
  })

  it('Copilot pooled chargeback = 40, homed to apac.delivery (region APAC per the view)', async () => {
    const [row] = await t.client<{ cou: string | null; region: string | null; charge: string }[]>`
      SELECT cost_owning_unit_id::text AS cou, region_id::text AS region,
             COALESCE(SUM(charge_usd), 0)::text AS charge
      FROM v_finance_copilot_pool_chargeback WHERE period_month = '2026-05-01'::date
      GROUP BY cost_owning_unit_id, region_id`
    expect(row!.cou).toBe(ids.uApacDelivery)
    expect(row!.region).toBe(ids.regionApac)
    expect(Number(row!.charge)).toBeCloseTo(40, 6)
  })

  it('billed teammates = 4; billed tokens = Σ claude bill tokens = 1,800,000', async () => {
    const kpis = await fetchAcrossKpis(tx, WIN, { copilotChargeback: false, momMonthRange: null, now: KO_NOW })
    expect(kpis.billedTeammates).toBe(4)
    expect(kpis.billedTokens).toBe(1_800_000)
    expect(kpis.avgChargePerBilledUser).toBeCloseTo(225, 6)
  })

  it('§B daily trend has a nonzero day per spend day (05-05..05-08) summing to 900', async () => {
    const trend = await fetchAcrossChargebackTrend(tx, WIN, CLOCK)
    const nonzero = trend.filter((p) => p.chargeUsd > 0)
    const byDay = new Map(nonzero.map((p) => [p.day, p.chargeUsd]))
    expect(byDay.get('2026-05-05')).toBeCloseTo(350, 6)
    expect(byDay.get('2026-05-06')).toBeCloseTo(300, 6)
    expect(byDay.get('2026-05-07')).toBeCloseTo(200, 6)
    expect(byDay.get('2026-05-08')).toBeCloseTo(50, 6)
    expect(nonzero).toHaveLength(4)
    expect(nonzero.reduce((a, p) => a + p.chargeUsd, 0)).toBeCloseTo(900, 6)
  })

  it('finance project overlay for apac.cto sums back to the Anthropic chargeable headline (350)', async () => {
    const overlay = await fetchFinanceProjectOverlay(tx, ids.uApacCto, WIN, 350)
    expect(overlay.reduce((a, r) => a + r.usd, 0)).toBeCloseTo(350, 6)
  })
})

describe('§B chargeback — a non-month-aligned custom range windows by DAY, not month', () => {
  const RANGE = KO_MAY_PARTIAL_WINDOW

  it('Anthropic chargeable = 500 (bob 300 + carol 200) — NOT the whole-month 900, NOT the pre-fix $0', async () => {
    const kpis = await fetchAcrossKpis(tx, RANGE, { copilotChargeback: false, momMonthRange: null, now: KO_NOW })
    expect(kpis.anthropicChargeableUsd).toBeCloseTo(500, 6)
    expect(kpis.chargeableUsd).toBeCloseTo(500, 6)
    expect(kpis.anthropicChargeableUsd).not.toBeCloseTo(0, 6)
    expect(kpis.anthropicChargeableUsd).not.toBeCloseTo(900, 6)
  })

  it('billed teammates = 2 (bob, carol); billed tokens = 1,000,000; avg = 250 — same window+grain as the charge', async () => {
    const kpis = await fetchAcrossKpis(tx, RANGE, { copilotChargeback: false, momMonthRange: null, now: KO_NOW })
    expect(kpis.billedTeammates).toBe(2)
    expect(kpis.billedTokens).toBe(1_000_000)
    expect(kpis.avgChargePerBilledUser).toBeCloseTo(250, 6)
  })

  it('Σ chargeDaily == 500 (bob 05-06 = 300, carol 05-07 = 200); alice/dave days excluded', async () => {
    const trend = await fetchAcrossChargebackTrend(tx, RANGE, CLOCK)
    const byDay = new Map(trend.map((p) => [p.day, p.chargeUsd]))
    expect(byDay.get('2026-05-06')).toBeCloseTo(300, 6)
    expect(byDay.get('2026-05-07')).toBeCloseTo(200, 6)
    expect(trend).toHaveLength(2)
    expect(byDay.has('2026-05-05')).toBe(false)
    expect(byDay.has('2026-05-08')).toBe(false)
    expect(trend.reduce((a, p) => a + p.chargeUsd, 0)).toBeCloseTo(500, 6)
  })

  it('Σ chargeDow == 500 (matches the windowed Anthropic chargeable)', async () => {
    const dow = await fetchAcrossChargebackDow(tx, RANGE)
    expect(dow).toHaveLength(7)
    expect(dow.reduce((a, b) => a + b.chargeUsd, 0)).toBeCloseTo(500, 6)
  })

  it('chargebackByRegion sums back to the windowed chargeable (APAC 300 bob + EMEA 200 carol = 500)', async () => {
    const rows = await fetchAcrossChargebackByRegion(tx, RANGE, { copilotChargeback: false })
    expect(rows.reduce((a, r) => a + r.chargeableUsd, 0)).toBeCloseTo(500, 6)
    expect(rows.find((r) => r.regionId === ids.regionApac)!.chargeableUsd).toBeCloseTo(300, 6)
    expect(rows.find((r) => r.regionId === ids.regionEmea)!.chargeableUsd).toBeCloseTo(200, 6)
  })
})

describe('cost-centre §B chargeUsd — day-grained Anthropic; Copilot pool only when month-aligned', () => {
  const MID_MONTH = { startIso: '2026-05-01T00:00:00.000Z', endIso: '2026-05-15T00:00:00.000Z' }

  it('month-aligned (whole May), Copilot OFF: per-CC chargeUsd on the DAY grain sums to 900', async () => {
    const { cards, copilotChargebackPartialMonth } = await fetchCostCentreCards(tx, ccs, WIN, monthCtx, {
      copilotChargeback: false,
    })
    const by = new Map(cards.map((c) => [c.id, c.chargeUsd]))
    expect(by.get(ids.uApacCto)).toBeCloseTo(350, 6)
    expect(by.get(ids.uApacDelivery)).toBeCloseTo(300, 6)
    expect(by.get(ids.uEmeaDelivery)).toBeCloseTo(200, 6)
    expect(by.get(ids.uApac)).toBeCloseTo(50, 6)
    expect(cards.reduce((a, c) => a + c.chargeUsd, 0)).toBeCloseTo(900, 6)
    expect(copilotChargebackPartialMonth).toBe(false)
  })

  it('month-aligned (whole May), Copilot ON: apac.delivery folds the $40 pool → 340; Σ = 940; not partial', async () => {
    const { cards, copilotChargebackPartialMonth } = await fetchCostCentreCards(tx, ccs, WIN, monthCtx, {
      copilotChargeback: true,
    })
    const by = new Map(cards.map((c) => [c.id, c.chargeUsd]))
    expect(by.get(ids.uApacDelivery)).toBeCloseTo(340, 6)
    expect(by.get(ids.uApacCto)).toBeCloseTo(350, 6)
    expect(cards.reduce((a, c) => a + c.chargeUsd, 0)).toBeCloseTo(940, 6)
    expect(copilotChargebackPartialMonth).toBe(false)
  })

  it('NON-month-aligned [05-06,05-08): chargeUsd is DAY-windowed = 500 — NOT the whole-month 900, NOT the pre-fix $0', async () => {
    const { cards, copilotChargebackPartialMonth } = await fetchCostCentreCards(
      tx,
      ccs,
      KO_MAY_PARTIAL_WINDOW,
      null,
      { copilotChargeback: false },
    )
    const by = new Map(cards.map((c) => [c.id, c.chargeUsd]))
    expect(by.get(ids.uApacDelivery)).toBeCloseTo(300, 6)
    expect(by.get(ids.uEmeaDelivery)).toBeCloseTo(200, 6)
    expect(by.get(ids.uApacCto)).toBeCloseTo(0, 6)
    expect(by.get(ids.uApac)).toBeCloseTo(0, 6)
    const sum = cards.reduce((a, c) => a + c.chargeUsd, 0)
    expect(sum).toBeCloseTo(500, 6)
    expect(sum).not.toBeCloseTo(900, 6)
    expect(sum).not.toBeCloseTo(0, 6)
    expect(copilotChargebackPartialMonth).toBe(false)
  })

  it('partial-month + Copilot ON: the pooled MONTHLY net is WITHHELD (not sliced, not $0-faked), flagged partial', async () => {
    const { cards, copilotChargebackPartialMonth } = await fetchCostCentreCards(tx, ccs, MID_MONTH, null, {
      copilotChargeback: true,
    })
    const by = new Map(cards.map((c) => [c.id, c.chargeUsd]))
    expect(by.get(ids.uApacDelivery)).toBeCloseTo(300, 6)
    expect(by.get(ids.uApacDelivery)).not.toBeCloseTo(340, 6)
    expect(copilotChargebackPartialMonth).toBe(true)
  })
})

describe('across §B chargeable — Copilot pool folds only when month-aligned; else flagged partial', () => {
  const MID_MONTH = { startIso: '2026-05-01T00:00:00.000Z', endIso: '2026-05-15T00:00:00.000Z' }

  it('month-aligned + Copilot ON folds the pool: chargeable 940, not partial', async () => {
    const kpis = await fetchAcrossKpis(tx, WIN, { copilotChargeback: true, momMonthRange: null, now: KO_NOW })
    expect(kpis.chargeableUsd).toBeCloseTo(940, 6)
    expect(kpis.copilotPartialMonthUnavailable).toBe(false)
  })

  it('partial-month + Copilot ON WITHHOLDS the pool: chargeable stays 900 (pool 40 present but NOT folded), flagged', async () => {
    const kpis = await fetchAcrossKpis(tx, MID_MONTH, {
      copilotChargeback: true,
      momMonthRange: null,
      now: KO_NOW,
    })
    expect(kpis.anthropicChargeableUsd).toBeCloseTo(900, 6)
    expect(kpis.copilotChargeableUsd).toBeCloseTo(40, 6)
    expect(kpis.chargeableUsd).toBeCloseTo(900, 6)
    expect(kpis.copilotPartialMonthUnavailable).toBe(true)
    expect(kpis.chargeableUsd).not.toBeCloseTo(940, 6)
  })
})

describe('§B finance — Σ=bill reconciliation (whole-truth) + provider split', () => {
  it('Σ chargeback = Σ bill = 940 (Anthropic 900 + Copilot pooled net 40), matched GREEN', async () => {
    const check = await fetchFinanceBillCheck(tx, WIN, { today: '2026-12-22' })
    expect(check.chargebackUsd).toBeCloseTo(940, 6)
    expect(check.billUsd).toBeCloseTo(940, 6)
    expect(check.deltaUsd).toBeCloseTo(0, 6)
    expect(check.matched).toBe(true)
    expect(check.unsettled).toBe(false)
    expect(check.copilotChargebackUsd).toBeCloseTo(40, 6)
  })

  it('§B provider split: Anthropic bill 900 vs Copilot bill 40 (settled, not unsettled)', async () => {
    const check = await fetchFinanceBillCheck(tx, WIN, { today: '2026-12-22' })
    const anthropic = check.providers.find((p) => p.provider === 'anthropic')!
    const github = check.providers.find((p) => p.provider === 'github')!
    expect(anthropic.billUsd).toBeCloseTo(900, 6)
    expect(anthropic.unsettled).toBe(false)
    expect(github.billUsd).toBeCloseTo(40, 6)
    expect(github.unsettled).toBe(false)
  })

  it('exempt gap = §A usage (915) − §B chargeback (940) = −25, the Copilot license/usage basis mismatch', async () => {
    const gap = await fetchFinanceExemptGap(tx, WIN)
    expect(gap.indicativeUsageUsd).toBeCloseTo(915, 6)
    expect(gap.chargebackUsd).toBeCloseTo(940, 6)
    expect(gap.gapUsd).toBeCloseTo(-25, 6)
    expect(gap.copilotChargebackUsd).toBeCloseTo(40, 6)
  })
})
