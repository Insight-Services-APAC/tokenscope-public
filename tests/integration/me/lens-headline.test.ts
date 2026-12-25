// @vitest-environment node
import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import { startTestDb, stopTestDb, type TestDb } from '../helpers/db'
import * as schema from '../../../drizzle/schema'
import { injectTestSession } from '../../helpers/auth'
import type { Session } from '../../../server/utils/auth'
import homeHandler from '../../../server/api/v1/me/home.get'
import usageHandler from '../../../server/api/v1/me/usage.get'
import {
  buildMeHeadline,
  buildMeLensDisclosure,
  classifyToolGap,
  gapIsMaterial,
  getMyChargeableMtd,
  getMyDeclaredPersonal,
  getMyToolGaps,
} from '../../../server/utils/me-lens'
import {
  OVER_EMISSION_MIN_USD,
  OVER_EMISSION_NO_BILL_FLOOR_USD,
  OVER_EMISSION_REL,
} from '../../../server/usage/over-emission-detection'

let t: TestDb
let regionId = ''
let orgUnitId = ''
let teammateId = ''
let otherTeammateId = ''
let projectId = ''
let instanceId = ''

const NOW = new Date('2026-06-15T12:00:00.000Z')
const MONTH = '2026-06'

function ev(session: Session, url: string) {
  const headers: Record<string, string> = { host: 'localhost:3450' }
  const e = {
    method: 'GET',
    path: url,
    context: { params: {} },
    node: {
      req: {
        method: 'GET',
        url,
        socket: { remoteAddress: '127.0.0.1' },
        get headers() {
          return { ...headers, cookie: '' }
        },
      },
      res: {
        _headers: {} as Record<string, unknown>,
        statusCode: 200,
        getHeader() {},
        setHeader() {},
        removeHeader() {},
        appendHeader() {},
        get headersSent() {
          return false
        },
      },
    },
  }
  injectTestSession(e as unknown as Parameters<typeof injectTestSession>[0], session)
  return e as unknown as Parameters<typeof homeHandler>[0]
}

const sess = (): Session =>
  ({
    teammateId,
    email: 'ml@x.test',
    displayName: 'ML',
    role: 'developer',
    regionId,
    orgPath: 'ml',
    issuedAt: new Date().toISOString(),
  }) as unknown as Session

beforeAll(async () => {
  t = await startTestDb()
  process.env.DATABASE_URL = t.url
  process.env.NUXT_SESSION_SECRET = 'lens-headline-test-padded-to-32-chars!!'
  process.env.NUXT_HMAC_SESSION_KEY = 'lens-headline-test-hmac-key-padded-beyond-32-chars'
  const [r] = await t.db.insert(schema.region).values({ code: 'ml', displayName: 'ML' }).returning()
  regionId = r!.id
  const [ou] = await t.db
    .insert(schema.orgUnit)
    .values({
      regionId,
      path: 'ml',
      code: 'ml-bu',
      displayName: 'ML',
      unitType: 'bu',
      isCostOwningUnit: true,
    })
    .returning()
  orgUnitId = ou!.id
  const [tm] = await t.db
    .insert(schema.teammate)
    .values({ entraOid: 'oid-ml', email: 'ml@x.test', displayName: 'ML', regionId, orgUnitId })
    .returning()
  teammateId = tm!.id
  const [other] = await t.db
    .insert(schema.teammate)
    .values({ entraOid: 'oid-ml2', email: 'ml2@x.test', displayName: 'ML2', regionId, orgUnitId })
    .returning()
  otherTeammateId = other!.id
  const [pr] = await t.db
    .insert(schema.project)
    .values({
      code: 'ml-proj',
      codeHash: 'h-ml-proj',
      displayName: 'ML Project',
      type: 'billable',
      regionId,
      costOwningUnitId: orgUnitId,
    })
    .returning()
  projectId = pr!.id

  await t.client`INSERT INTO instance_attestation
      (instance_id, principal_oid, teammate_id, tool, region_id, org_unit_id, project_code_hash, raw_project_code)
    VALUES (gen_random_uuid(), 'p-ml', ${teammateId}::uuid, 'claude-code', ${regionId}::uuid, ${orgUnitId}::uuid, 'h', 'P')`
  const [inst] = await t.client<{ id: string }[]>`
    SELECT instance_id::text AS id FROM instance_attestation WHERE teammate_id=${teammateId}::uuid LIMIT 1`
  instanceId = inst!.id
})

afterAll(async () => {
  await stopTestDb(t)
})

async function emit(
  tsIso: string,
  costUsd: number,
  session: string,
  opts: { tool?: string; project?: boolean } = {},
): Promise<void> {
  const project = opts.project === false ? null : projectId
  await t.client`INSERT INTO attribution_record
      (instance_id, teammate_id, region_id, org_unit_id, project_id, tool, model, token_type,
       tokens, cost_usd, fidelity_tier, cost_basis, ts_event, claude_session_id)
    VALUES (${instanceId}::uuid, ${teammateId}::uuid, ${regionId}::uuid, ${orgUnitId}::uuid,
            ${project}::uuid, ${opts.tool ?? 'claude-code'}, 'claude-sonnet-4-6', 'input', 100, ${costUsd},
            'tier-1', 'estimated', ${tsIso}::timestamptz, ${session})`
}

async function bill(
  day: string,
  costUsd: number,
  opts: {
    tool?: string
    exempt?: boolean
    teammate?: string
    source?: string
  } = {},
): Promise<void> {
  await t.db.insert(schema.actualSpend).values({
    teammateId: opts.teammate ?? teammateId,
    date: day,
    tool: opts.tool ?? 'claude-code',
    inputTokens: BigInt(10),
    outputTokens: BigInt(10),
    costUsd: String(costUsd),
    chargebackExempt: opts.exempt ?? false,
    ...(opts.source ? { governanceVerdictSource: opts.source } : {}),
  })
}

const headline = (lane: 'usage' | 'chargeback', usd: string) =>
  buildMeHeadline(t.db, {
    teammateId,
    lane,
    attributedUsageUsd: usd,
    baseAllowanceUsd: '100.00',
    allocationUsd: '3000.00',
    quotaUsd: '3100.00',
    now: NOW,
  })

describe('the chargeback figure (§B cost of record, per teammate)', () => {
  beforeAll(async () => {
    await bill('2026-06-02', 6.12)
    await bill('2026-06-03', 500, { exempt: true })
    await bill('2026-06-04', 250, { tool: 'copilot-cli' })
    await bill('2026-06-05', 999, { teammate: otherTeammateId })
    await bill('2026-05-31', 40)
    await bill('2026-06-20', 70)
  })

  it('totals only this teammate’s chargeable Anthropic bill, month to date', async () => {
    expect(Number((await getMyChargeableMtd(t.db, teammateId, NOW)).usd)).toBeCloseTo(6.12, 2)
  })

  it('excludes chargeback-exempt rows — NFR is showback, never a charge', async () => {
    expect(Number((await getMyChargeableMtd(t.db, teammateId, NOW)).usd)).toBeLessThan(500)
  })

  it('excludes the GitHub lanes — Copilot §B is pooled per Business Unit, not per person', async () => {
    expect(Number((await getMyChargeableMtd(t.db, teammateId, NOW)).usd)).toBeLessThan(250)
  })

  it("never totals another teammate's bill", async () => {
    expect(Number((await getMyChargeableMtd(t.db, otherTeammateId, NOW)).usd)).toBeCloseTo(999, 2)
    expect(Number((await getMyChargeableMtd(t.db, teammateId, NOW)).usd)).toBeCloseTo(6.12, 2)
  })

  it('is month-TO-DATE: a row dated later this month is not spent yet', async () => {
    expect(Number((await getMyChargeableMtd(t.db, teammateId, NOW)).usd)).toBeCloseTo(6.12, 2)
  })
})

describe('buildMeHeadline — one figure, and everything beside it derived from it', () => {
  it('defaults to §A attributed usage, with the quota measured against THAT figure', async () => {
    const h = await headline('usage', '6846.35')
    expect(h.lane).toBe('usage')
    expect(h.month).toBe(MONTH)
    expect(h.mtd_usd).toBe('6846.35')
    expect(h.quota).not.toBeNull()
    expect(h.quota!.total_usd).toBe('3100.00')
    expect(Number(h.mtd_usd) / Number(h.quota!.total_usd)).toBeCloseTo(2.209, 2)
    expect(h.quota!.projection).toEqual({ state: 'exhausted', over_usd: '3746.35' })
  })

  it('derives the run rate from its OWN mtd_usd, in both lanes', async () => {
    const usage = await headline('usage', '6846.35')
    const charge = await headline('chargeback', '6846.35')
    expect(Number(usage.run_rate.projected_month_end_usd)).toBeCloseTo(6846.35 * 2, 1)
    expect(Number(charge.run_rate.projected_month_end_usd)).toBeCloseTo(
      Number(charge.mtd_usd) * 2,
      2,
    )
    expect(charge.mtd_usd).not.toBe(usage.mtd_usd)
  })

  it('carries NO quota under the chargeback lens (D4)', async () => {
    const h = await headline('chargeback', '6846.35')
    expect(h.lane).toBe('chargeback')
    expect(h.quota).toBeNull()
    expect(Number(h.mtd_usd)).toBeCloseTo(6.12, 2)
  })

  it('the chargeback headline IS the chargeable read — not a re-labelled usage figure', async () => {
    const h = await headline('chargeback', '6846.35')
    expect(h.mtd_usd).toBe((await getMyChargeableMtd(t.db, teammateId, NOW)).usd)
  })
})

describe('the declared-personal disclosure (D5)', () => {
  const BUDGETED = 6800
  const UNALLOCATED = 120.94

  beforeAll(async () => {
    await emit('2026-06-10T00:00:00.000Z', BUDGETED, 'sess-a')
    await emit('2026-06-11T00:00:00.000Z', UNALLOCATED, 'sess-unalloc', { project: false })
    await t.client`INSERT INTO personal_subscription_declaration
        (teammate_id, tool, subscription_type, monthly_cost_usd, declared_at)
      VALUES (${teammateId}::uuid, 'claude-code', 'Claude Max 20', 200, '2026-05-30T09:00:00Z')`
  })

  it('covers only the time the declaration was ACTIVE, not the whole month', async () => {
    await t.client`UPDATE personal_subscription_declaration
                      SET declared_at = '2026-06-10T12:00:00Z'
                    WHERE teammate_id = ${teammateId}::uuid AND tool = 'claude-code'`
    try {
      const [late] = await getMyDeclaredPersonal(t.db, teammateId, NOW)
      expect(Number(late!.usage_mtd_usd)).toBeCloseTo(UNALLOCATED, 2)
      expect(Number(late!.usage_mtd_usd)).not.toBeCloseTo(BUDGETED + UNALLOCATED, 2)
    } finally {
      await t.client`UPDATE personal_subscription_declaration
                        SET declared_at = '2026-05-30T09:00:00Z'
                      WHERE teammate_id = ${teammateId}::uuid AND tool = 'claude-code'`
    }
    const [back] = await getMyDeclaredPersonal(t.db, teammateId, NOW)
    expect(Number(back!.usage_mtd_usd)).toBeCloseTo(BUDGETED + UNALLOCATED, 2)
  })

  it('a declaration dated in the FUTURE does not render a $0.00 row', async () => {
    await t.client`UPDATE personal_subscription_declaration
                      SET declared_at = '2026-06-20T00:00:00Z'
                    WHERE teammate_id = ${teammateId}::uuid AND tool = 'claude-code'`
    try {
      expect(await getMyDeclaredPersonal(t.db, teammateId, NOW)).toEqual([])
    } finally {
      await t.client`UPDATE personal_subscription_declaration
                        SET declared_at = '2026-05-30T09:00:00Z'
                      WHERE teammate_id = ${teammateId}::uuid AND tool = 'claude-code'`
    }
    expect((await getMyDeclaredPersonal(t.db, teammateId, NOW)).length).toBe(1)
  })

  it('a revoked declaration disappears entirely — there is no partial-month bound', async () => {
    await t.client`UPDATE personal_subscription_declaration
                      SET revoked_at = '2026-06-10T12:00:00Z'
                    WHERE teammate_id = ${teammateId}::uuid AND tool = 'claude-code'`
    try {
      expect(await getMyDeclaredPersonal(t.db, teammateId, NOW)).toEqual([])
    } finally {
      await t.client`UPDATE personal_subscription_declaration SET revoked_at = NULL
                      WHERE teammate_id = ${teammateId}::uuid AND tool = 'claude-code'`
    }
  })

  it('names the plan, its price and the usage sitting behind it', async () => {
    const [d] = await getMyDeclaredPersonal(t.db, teammateId, NOW)
    expect(d!.tool).toBe('claude-code')
    expect(d!.label).toBe('Claude Code')
    expect(d!.subscription_type).toBe('Claude Max 20')
    expect(d!.monthly_cost_usd).toBe('200.00')
    expect(Number(d!.usage_mtd_usd)).toBeCloseTo(BUDGETED + UNALLOCATED, 2)
    expect(UNALLOCATED).toBeGreaterThan(0)
    expect(Number(d!.usage_mtd_usd)).not.toBeCloseTo(BUDGETED, 2)
  })

  it('is a genuine SUBSET of the figure it is rendered under', async () => {
    const [all] = await t.client<{ total: string }[]>`
      SELECT COALESCE(SUM(cost_usd), 0)::text AS total
        FROM v_complete_usage
       WHERE teammate_id = ${teammateId}::uuid
         AND ts_event >= '2026-06-01T00:00:00.000Z'::timestamptz
         AND ts_event <  ${NOW.toISOString()}::timestamptz`
    const [budgeted] = await t.client<{ total: string }[]>`
      SELECT COALESCE(SUM(cost_usd), 0)::text AS total
        FROM v_complete_usage
       WHERE teammate_id = ${teammateId}::uuid
         AND project_id IS NOT NULL
         AND ts_event >= '2026-06-01T00:00:00.000Z'::timestamptz
         AND ts_event <  ${NOW.toISOString()}::timestamptz`
    expect(Number(all!.total)).toBeGreaterThan(Number(budgeted!.total))

    const disclosure = await buildMeLensDisclosure(t.db, {
      teammateId,
      attributedUsageUsd: all!.total,
      providerReportedUsd: '1449.70',
      now: NOW,
    })
    expect(Number(disclosure.declared_personal_usage_usd)).toBeLessThanOrEqual(
      Number(disclosure.attributed_usage_usd) + 0.005,
    )
    expect(Number(disclosure.declared_personal_usage_usd)).toBeCloseTo(
      Number(disclosure.attributed_usage_usd),
      2,
    )
  })

  it('a revoked declaration disappears from the disclosure', async () => {
    await t.client`UPDATE personal_subscription_declaration SET revoked_at = now()
                    WHERE teammate_id = ${teammateId}::uuid AND tool = 'claude-code'`
    try {
      expect(await getMyDeclaredPersonal(t.db, teammateId, NOW)).toEqual([])
    } finally {
      await t.client`UPDATE personal_subscription_declaration SET revoked_at = NULL
                      WHERE teammate_id = ${teammateId}::uuid AND tool = 'claude-code'`
    }
  })

  it('carries all three quantities so the reader can see WHY they differ', async () => {
    const d = await buildMeLensDisclosure(t.db, {
      teammateId,
      attributedUsageUsd: '6846.35',
      providerReportedUsd: '1449.70',
      now: NOW,
    })
    expect(d.attributed_usage_usd).toBe('6846.35')
    expect(d.provider_reported_usd).toBe('1449.70')
    expect(Number(d.chargeable_usd)).toBeCloseTo(6.12, 2)
    const claude = d.tool_gaps.find((g) => g.tool === 'claude-code')!
    expect(claude.state).toBe('declared')
    expect(gapIsMaterial(Number(claude.attributed_usage_usd), Number(claude.provider_reported_usd)))
      .toBe(true)
  })
})

const CURRENT_ATTRIBUTED = 250
const CURRENT_UNALLOCATED = 17.5
const CURRENT_CHARGEABLE = 6.12

describe('the endpoints actually honour ?lane (the wiring, not just the seam)', () => {
  beforeAll(async () => {
    const now = Date.now()
    const monthStart = Date.UTC(
      new Date(now).getUTCFullYear(),
      new Date(now).getUTCMonth(),
      1,
    )
    const at = new Date(Math.max(monthStart, now - 3_600_000)).toISOString()
    await emit(at, CURRENT_ATTRIBUTED, 'sess-current')
    await emit(at, CURRENT_UNALLOCATED, 'sess-current-untagged', { project: false })
    await bill(new Date(now).toISOString().slice(0, 10), CURRENT_CHARGEABLE)
  })

  it('/me/home defaults to the usage lens and carries the disclosure', async () => {
    const resp = await homeHandler(ev(sess(), '/api/v1/me/home'))
    expect(resp.headline.lane).toBe('usage')
    expect(resp.headline.quota).not.toBeNull()
    expect(Number(resp.headline.mtd_usd)).toBeCloseTo(Number(resp.total_cost_usd) + Number(resp.unallocated.total_cost_usd), 2)
    expect(resp.disclosure.declared_personal.map((d) => d.tool)).toContain('claude-code')
  })

  it('/me/home IGNORES ?lane — it is the §A surface and cannot be talked out of it', async () => {
    const resp = await homeHandler(ev(sess(), '/api/v1/me/home?lane=chargeback'))
    expect(resp.headline.lane).toBe('usage')
    expect(resp.headline.quota).not.toBeNull()
    expect(Number(resp.headline.mtd_usd)).toBeCloseTo(CURRENT_ATTRIBUTED + CURRENT_UNALLOCATED, 2)
    expect(CURRENT_CHARGEABLE).not.toBeCloseTo(CURRENT_ATTRIBUTED + CURRENT_UNALLOCATED, 2)
  })

  it('/me/usage DOES carry the lane — the capability moved, it was not dropped', async () => {
    const resp = await usageHandler(ev(sess(), '/api/v1/me/usage?lane=chargeback'))
    expect(resp.headline.lane).toBe('chargeback')
    expect(resp.headline.quota).toBeNull()
    expect(Number(resp.headline.mtd_usd)).toBeCloseTo(CURRENT_CHARGEABLE, 2)
  })

  it('the two surfaces measure the quota on the SAME sum, all of the usage, and Home states the split (ADR 0012 1a)', async () => {
    const homeResp = await homeHandler(ev(sess(), '/api/v1/me/home'))
    const usageResp = await usageHandler(ev(sess(), '/api/v1/me/usage'))

    const budgeted = Number(homeResp.total_cost_usd)
    const unallocated = Number(homeResp.unallocated.total_cost_usd)
    expect(unallocated).toBeGreaterThan(0)

    expect(Number(homeResp.headline.mtd_usd)).toBeCloseTo(budgeted + unallocated, 2)
    expect(usageResp.headline.mtd_usd).toBe(homeResp.headline.mtd_usd)
    expect(usageResp.headline.quota).toEqual(homeResp.headline.quota)
    expect(Number(usageResp.headline.mtd_usd)).toBeGreaterThan(budgeted)
  })

  it('the quota denominator contains the allowance the numerator now covers (1a)', async () => {
    const resp = await usageHandler(ev(sess(), '/api/v1/me/usage'))
    const q = resp.headline.quota!
    expect(q).not.toBeNull()
    expect(Number(q.total_usd)).toBeCloseTo(
      Number(q.base_allowance_usd) + Number(q.allocation_usd),
      2,
    )
    expect(Number(q.base_allowance_usd)).toBeGreaterThan(0)
  })

  it('/me/home coerces a nonsense lane to the default rather than erroring', async () => {
    const resp = await homeHandler(ev(sess(), '/api/v1/me/home?lane=showback'))
    expect(resp.headline.lane).toBe('usage')
  })

  it('/me/usage honours ?lane alongside ?window', async () => {
    const usage = await usageHandler(ev(sess(), '/api/v1/me/usage?window=30'))
    expect(usage.headline.lane).toBe('usage')
    expect(usage.headline.quota).not.toBeNull()
    expect(usage.window_days).toBe(30)

    const charge = await usageHandler(
      ev(sess(), '/api/v1/me/usage?window=90&lane=chargeback'),
    )
    expect(charge.headline.lane).toBe('chargeback')
    expect(charge.headline.quota).toBeNull()
    expect(charge.window_days).toBe(90)
    expect(Number(charge.headline.mtd_usd)).toBeLessThan(Number(usage.headline.mtd_usd))
  })

  it('/me/usage keeps the provider figure as a reference, not a headline', async () => {
    const resp = await usageHandler(ev(sess(), '/api/v1/me/usage?window=30'))
    expect(resp.disclosure.provider_reported_usd).toBe(
      Number(resp.provider_truth.mtd_usd).toFixed(2),
    )
    expect(resp.headline.mtd_usd).not.toBe(resp.provider_truth.mtd_usd)
  })
})

describe('/usage headlines COMPLETE §A usage, not just arms 1 and 2', () => {
  const AGENT_USD = 31.25

  beforeAll(async () => {
    const day = new Date().toISOString().slice(0, 10)
    await t.client`INSERT INTO reconciliation_record
        (teammate_id, provider, enterprise_ref, period_date, category, scope, region_id, org_unit_id,
         cost_owning_unit_id, actual_qty, actual_unit_type, actual_usd, otel_attributed_usd, delta_usd,
         spend_class, disposition, status)
      VALUES (${teammateId}::uuid, 'github', 'ent-ml', ${day}::date, 'copilot_coding_agent',
              'teammate', ${regionId}::uuid, ${orgUnitId}::uuid, ${orgUnitId}::uuid,
              '12', 'ai-credits', ${String(AGENT_USD)}, '0', ${String(AGENT_USD)},
              'indicative', 'ingest_only', 'proposed')`
  })

  it('the untaggable arm lands in the unallocated summary, and not in the queue', async () => {
    const resp = await homeHandler(ev(sess(), '/api/v1/me/home'))
    expect(Number(resp.unallocated.untaggable_cost_usd)).toBeCloseTo(AGENT_USD, 2)
    expect(Number(resp.unallocated.total_cost_usd)).toBeCloseTo(
      CURRENT_UNALLOCATED + AGENT_USD,
      2,
    )
    expect(Number(resp.unallocated.untagged_cost_usd)).toBeCloseTo(CURRENT_UNALLOCATED, 2)
    expect(Number(resp.unallocated.untagged_cost_usd)).not.toBeCloseTo(
      CURRENT_UNALLOCATED + AGENT_USD,
      2,
    )
    expect(resp.unallocated.needs_tagging_count).toBeGreaterThan(0)
  })

  it('the headline is the sum that includes it', async () => {
    const homeResp = await homeHandler(ev(sess(), '/api/v1/me/home'))
    const usageResp = await usageHandler(ev(sess(), '/api/v1/me/usage'))

    const budgeted = Number(homeResp.total_cost_usd)
    const unallocated = Number(homeResp.unallocated.total_cost_usd)
    const untaggable = Number(homeResp.unallocated.untaggable_cost_usd)
    expect(untaggable).toBeGreaterThan(0)

    expect(Number(usageResp.headline.mtd_usd)).toBeCloseTo(budgeted + unallocated, 2)
    expect(Number(usageResp.headline.mtd_usd)).not.toBeCloseTo(
      budgeted + unallocated - untaggable,
      2,
    )
  })

  it('leaves the chargeback lane alone — §A completeness is not a §B change', async () => {
    const charge = await usageHandler(ev(sess(), '/api/v1/me/usage?lane=chargeback'))
    expect(charge.headline.lane).toBe('chargeback')
    expect(Number(charge.headline.mtd_usd)).toBeLessThan(AGENT_USD)
    expect(Number(charge.headline.mtd_usd)).toBeCloseTo(CURRENT_CHARGEABLE, 2)
  })
})

describe('"material" means what the over-emission detector means', () => {
  it('uses the detector’s own floor and ratio, not a second threshold', () => {
    expect(gapIsMaterial(2 * 1000, 1000)).toBe(false)
    expect(gapIsMaterial(2 * 1000 + 0.01, 1000)).toBe(true)
    expect(gapIsMaterial(26, 0.01)).toBe(true)
    expect(gapIsMaterial(OVER_EMISSION_MIN_USD, 0.01)).toBe(false)
    expect(gapIsMaterial(OVER_EMISSION_REL * 40 + 40 + 0.01, 40)).toBe(true)
    expect(gapIsMaterial(6846.35, 1449.7)).toBe(true)
  })

  it('is NOT material when the provider reported nothing at all (ADR 0012 5a)', () => {
    expect(gapIsMaterial(300, 0)).toBe(false)
    expect(gapIsMaterial(1e6, 0)).toBe(false)
    expect(gapIsMaterial(300, 0.01)).toBe(true)
  })

  it('classifies the api=0 branch on the detector’s own no-bill floor', () => {
    const at = (attributedUsd: number, providerReportedUsd = 0, isDeclared = false) =>
      classifyToolGap({ attributedUsd, providerReportedUsd, isDeclared })

    expect(at(OVER_EMISSION_NO_BILL_FLOOR_USD + 0.01)).toBe('provider_record_missing')
    expect(at(OVER_EMISSION_NO_BILL_FLOOR_USD)).toBe('nothing_to_disclose')
    expect(at(1e6, 0, true)).toBe('declared')
    expect(at(1e6, 1)).toBe('material_gap')
    expect(at(1.5, 1)).toBe('nothing_to_disclose')
  })
})

describe('a declaration explains only the tool it names (D5, per tool)', () => {
  const DAY = '2026-06-10T00:00:00.000Z'
  const BILL_DAY = '2026-06-05'

  let mixed = { id: '', instanceId: '' }
  let unraised = { id: '', instanceId: '' }
  let noRecord = { id: '', instanceId: '' }

  async function makeTeammate(tag: string): Promise<{ id: string; instanceId: string }> {
    const [tm] = await t.db
      .insert(schema.teammate)
      .values({
        entraOid: `oid-${tag}`,
        email: `${tag}@x.test`,
        displayName: tag,
        regionId,
        orgUnitId,
      })
      .returning()
    const id = tm!.id
    await t.client`INSERT INTO instance_attestation
        (instance_id, principal_oid, teammate_id, tool, region_id, org_unit_id, project_code_hash, raw_project_code)
      VALUES (gen_random_uuid(), ${`p-${tag}`}, ${id}::uuid, 'claude-code', ${regionId}::uuid,
              ${orgUnitId}::uuid, 'h', 'P')`
    const [inst] = await t.client<{ id: string }[]>`
      SELECT instance_id::text AS id FROM instance_attestation WHERE teammate_id=${id}::uuid LIMIT 1`
    return { id, instanceId: inst!.id }
  }

  async function emitFor(
    who: { id: string; instanceId: string },
    tool: string,
    costUsd: number,
  ): Promise<void> {
    await t.client`INSERT INTO attribution_record
        (instance_id, teammate_id, region_id, org_unit_id, project_id, tool, model, token_type,
         tokens, cost_usd, fidelity_tier, cost_basis, ts_event, claude_session_id)
      VALUES (${who.instanceId}::uuid, ${who.id}::uuid, ${regionId}::uuid, ${orgUnitId}::uuid,
              ${projectId}::uuid, ${tool}, 'claude-sonnet-4-6', 'input', 100, ${costUsd},
              'tier-1', 'estimated', ${DAY}::timestamptz, ${`sess-${who.id}-${tool}`})`
  }

  async function claudeTruth(who: { id: string }, costUsd: number): Promise<void> {
    await t.db.insert(schema.actualSpend).values({
      teammateId: who.id,
      date: BILL_DAY,
      tool: 'claude-code',
      inputTokens: BigInt(10),
      outputTokens: BigInt(10),
      costUsd: String(costUsd),
    })
  }

  async function copilotTruth(who: { id: string }, actualUsd: string): Promise<void> {
    await t.db.insert(schema.reconciliationRecord).values({
      teammateId: who.id,
      provider: 'github',
      enterpriseRef: 'ent-lens',
      periodDate: BILL_DAY,
      category: 'copilot_interactive',
      scope: 'teammate',
      regionId,
      orgUnitId,
      actualUsd,
      otelAttributedUsd: '0',
      deltaUsd: actualUsd,
      spendClass: 'billed',
      disposition: 'ingest_only',
      status: 'applied',
    })
  }

  async function reviewRow(
    who: { id: string },
    tool: string,
    state: 'open' | 'accepted',
  ): Promise<void> {
    await t.client`INSERT INTO over_emission
        (teammate_id, region_id, org_unit_id, day, tool, otel_usd, api_usd, over_usd, state)
      VALUES (${who.id}::uuid, ${regionId}::uuid, ${orgUnitId}::uuid, ${BILL_DAY}::date, ${tool},
              900, 100, 800, ${state})`
  }

  const gapsFor = (who: { id: string }) => getMyToolGaps(t.db, who.id, NOW)
  const byTool = (gaps: Awaited<ReturnType<typeof gapsFor>>, tool: string) =>
    gaps.find((g) => g.tool === tool)

  beforeAll(async () => {
    mixed = await makeTeammate('lens-mixed')
    unraised = await makeTeammate('lens-unraised')
    noRecord = await makeTeammate('lens-norecord')

    await emitFor(mixed, 'claude-code', 6800)
    await emitFor(mixed, 'copilot-cli', 500)
    await claudeTruth(mixed, 1000)
    await copilotTruth(mixed, '100')
    await t.client`INSERT INTO personal_subscription_declaration
        (teammate_id, tool, subscription_type, monthly_cost_usd, declared_at)
      VALUES (${mixed.id}::uuid, 'claude-code', 'Claude Max 20', 200, '2026-05-30T09:00:00Z')`
    await reviewRow(mixed, 'copilot-cli', 'open')

    await emitFor(unraised, 'claude-code', 900)
    await claudeTruth(unraised, 100)
    await reviewRow(unraised, 'claude-code', 'accepted')

    await emitFor(noRecord, 'claude-code', 10_000)
    await emitFor(noRecord, 'copilot-cli', 100)
  })

  it('a declared Claude subscription does not hide an undeclared Copilot gap', async () => {
    const gaps = await gapsFor(mixed)
    const claude = byTool(gaps, 'claude-code')!
    const copilot = byTool(gaps, 'copilot-cli')!

    expect(claude.state).toBe('declared')
    expect(copilot.state).toBe('material_gap')

    expect(gapIsMaterial(Number(claude.attributed_usage_usd), Number(claude.provider_reported_usd)))
      .toBe(true)
    expect(claude.provider_reported_usd).not.toBe(copilot.provider_reported_usd)
    expect(Number(copilot.provider_reported_usd)).toBeCloseTo(100, 2)
    expect(Number(claude.provider_reported_usd)).toBeCloseTo(1000, 2)
  })

  it('rides through buildMeLensDisclosure, so the surfaces get the per-tool view', async () => {
    const d = await buildMeLensDisclosure(t.db, {
      teammateId: mixed.id,
      attributedUsageUsd: '7300.00',
      providerReportedUsd: '1100.00',
      now: NOW,
    })
    expect(d.declared_personal.map((p) => p.tool)).toEqual(['claude-code'])
    expect(d.tool_gaps.map((g) => `${g.tool}:${g.state}`)).toEqual([
      'claude-code:declared',
      'copilot-cli:material_gap',
    ])
  })

  it('labels Copilot for a reader rather than echoing the wire tool id', async () => {
    const copilot = byTool(await gapsFor(mixed), 'copilot-cli')!
    expect(copilot.label).toBe('Copilot')
  })

  it('reports a review only for the tool that actually has an open one', async () => {
    const gaps = await gapsFor(mixed)
    expect(byTool(gaps, 'copilot-cli')!.has_open_review).toBe(true)
    expect(byTool(gaps, 'claude-code')!.has_open_review).toBe(false)
  })

  it('a RESOLVED review row is not an open review — the promise tracks state', async () => {
    const before = byTool(await gapsFor(unraised), 'claude-code')!
    expect(before.state).toBe('material_gap')
    expect(before.has_open_review).toBe(false)

    await t.client`UPDATE over_emission SET state = 'open'
                    WHERE teammate_id = ${unraised.id}::uuid AND tool = 'claude-code'`
    try {
      const after = byTool(await gapsFor(unraised), 'claude-code')!
      expect(after.state).toBe('material_gap')
      expect(after.has_open_review).toBe(true)
      expect(after.has_open_review).not.toBe(before.has_open_review)
    } finally {
      await t.client`UPDATE over_emission SET state = 'accepted'
                      WHERE teammate_id = ${unraised.id}::uuid AND tool = 'claude-code'`
    }
  })

  it('with no provider record at all, says THAT rather than nothing (D5a)', async () => {
    const gaps = await gapsFor(noRecord)
    const claude = byTool(gaps, 'claude-code')!
    const copilot = byTool(gaps, 'copilot-cli')!

    expect(Number(claude.provider_reported_usd)).toBe(0)
    expect(gapIsMaterial(Number(claude.attributed_usage_usd), 0)).toBe(false)
    expect(claude.state).toBe('provider_record_missing')
    expect(claude.has_open_review).toBe(false)

    expect(Number(copilot.provider_reported_usd)).toBe(0)
    expect(copilot.state).toBe('nothing_to_disclose')
    expect(Number(copilot.attributed_usage_usd)).toBeLessThan(
      Number(claude.attributed_usage_usd),
    )
  })

  it('never reports another teammate’s tools', async () => {
    const gaps = await gapsFor(noRecord)
    expect(gaps.map((g) => g.tool).sort()).toEqual(['claude-code', 'copilot-cli'])
    expect(Number(byTool(gaps, 'claude-code')!.attributed_usage_usd)).toBeCloseTo(10_000, 2)
  })
})

describe('the billing states behind the chargeable line', () => {
  const TRACKED_EXEMPT_USD = 8.43
  const UNRESOLVED_EXEMPT_USD = 4.44
  const DECLARED_USD = 40

  beforeAll(async () => {
    const day = new Date().toISOString().slice(0, 10)
    await bill(day, TRACKED_EXEMPT_USD, {
      tool: 'copilot-cli',
      exempt: true,
      source: 'governance:tracked',
    })
    await bill(day, UNRESOLVED_EXEMPT_USD, {
      tool: 'claude-cowork',
      exempt: true,
      source: 'unresolved',
    })
    await bill(day, 99, {
      teammate: otherTeammateId,
      tool: 'copilot-cli',
      exempt: true,
      source: 'governance:tracked',
    })
    await bill(day, 77, { teammate: otherTeammateId, tool: 'claude-chrome' })
    const now = Date.now()
    const monthStart = Date.UTC(new Date(now).getUTCFullYear(), new Date(now).getUTCMonth(), 1)
    const at = new Date(Math.max(monthStart, now - 1_800_000)).toISOString()
    await emit(at, DECLARED_USD, 'sess-declared')
  })

  const disclosureNow = async () =>
    (await homeHandler(ev(sess(), '/api/v1/me/home'))).disclosure

  it('names the caller’s cost centre human and region-qualified, never by slug', async () => {
    const d = await disclosureNow()
    expect(d.cost_centre).toBe('ML · ML')
    expect(d.cost_centre).not.toContain('ml-bu')
  })

  it('the CHARGED rows sum to exactly the chargeable scalar beside them', async () => {
    const d = await disclosureNow()
    const charged = d.billing_states.filter((b) => b.state === 'charged')
    expect(charged.length).toBeGreaterThan(0)
    const sum = charged.reduce((acc, b) => acc + Number(b.usd), 0)
    expect(sum).toBeCloseTo(Number(d.chargeable_usd), 2)
  })

  it('the CHARGED rows still add up when each would round on its own', async () => {
    const day = new Date().toISOString().slice(0, 10)
    await bill(day, 1.004, { tool: 'claude-ai' })
    await bill(day, 1.004, { tool: 'claude-desktop' })
    try {
      const d = await disclosureNow()
      const charged = d.billing_states.filter((b) => b.state === 'charged')
      const cents = charged.reduce((acc, b) => acc + Math.round(Number(b.usd) * 100), 0)
      expect(cents).toBe(Math.round(Number(d.chargeable_usd) * 100))
    } finally {
      await t.client`DELETE FROM actual_spend WHERE teammate_id = ${teammateId}::uuid AND tool IN ('claude-ai', 'claude-desktop')`
    }
  })

  it('reports an NFR exemption only when the AGREEMENT is what exempted it', async () => {
    const d = await disclosureNow()
    const exempt = d.billing_states.filter((b) => b.state === 'exempt')
    expect(exempt.map((b) => b.tool)).toEqual(['copilot-cli'])
    expect(Number(exempt[0]!.usd)).toBeCloseTo(TRACKED_EXEMPT_USD, 2)
    expect(exempt.map((b) => b.tool)).not.toContain('claude-cowork')
    expect(exempt.reduce((a, b) => a + Number(b.usd), 0)).not.toBeCloseTo(
      TRACKED_EXEMPT_USD + UNRESOLVED_EXEMPT_USD,
      2,
    )
  })

  it('carries the declaration’s own subscription type on the declared row', async () => {
    const d = await disclosureNow()
    const declared = d.billing_states.filter((b) => b.state === 'declared-personal')
    expect(declared).toHaveLength(1)
    expect(declared[0]!.tool).toBe('claude-code')
    expect(declared[0]!.subscription_type).toBe('Claude Max 20')
    expect(Number(declared[0]!.usd)).toBeGreaterThan(0)
    for (const b of d.billing_states.filter((x) => x.state !== 'declared-personal')) {
      expect(b.subscription_type).toBeNull()
    }
  })

  it('a declaration does NOT suppress the same tool’s charged row', async () => {
    const d = await disclosureNow()
    const claudeCode = d.billing_states.filter((b) => b.tool === 'claude-code')
    expect(claudeCode.map((b) => b.state).sort()).toEqual(['charged', 'declared-personal'])
  })

  it('reads the DECLARED first, then the exempt, then the charged', async () => {
    const d = await disclosureNow()
    const rank: Record<string, number> = { 'declared-personal': 0, exempt: 1, charged: 2 }
    const order = d.billing_states.map((b) => rank[b.state]!)
    expect(order).toEqual([...order].sort((a, b) => a - b))
  })

  it('never reports another teammate’s money', async () => {
    // why(rls): actual_spend has no RLS policy of its own, so the teammate predicate in the query is what scopes it.
    const d = await disclosureNow()
    for (const b of d.billing_states) {
      expect(Number(b.usd)).not.toBeCloseTo(99, 2)
      expect(Number(b.usd)).not.toBeCloseTo(77, 2)
    }
    expect(Number(d.chargeable_usd)).toBeLessThan(77)
  })
})
