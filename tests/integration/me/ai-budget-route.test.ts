// @vitest-environment node
import { describe, it, expect, beforeAll, afterAll, afterEach } from 'vitest'
import { startTestDb, stopTestDb, type TestDb } from '../helpers/db'
import { routeEvent } from '../helpers/route-event'
import * as schema from '../../../drizzle/schema'
import { resolveServerClock } from '../../../shared/reports/clock'
import type { Session } from '../../../server/utils/auth'
import aiBudgetGet from '../../../server/api/v1/me/ai-budget.get'
import type { MyAiBudgetBody } from '../../../shared/usage/me-ai-budget'
import { buildUsageRollup } from '../helpers/usage-rollup'
import { resolveRollupGate } from '../../../server/usage/rollup-gate'
import { REFRESH_DAYS } from '../../../server/workers/usage-rollup'

let t: TestDb
let regionId = ''
let orgUnitId = ''
let meId = ''
let otherId = ''
let projectId = ''
let meInstance = ''
let otherInstance = ''
const savedOffer = process.env.NUXT_PREVIEW_FEATURES
const NOW = '2026-06-15T12:00:00Z'

const sess = (teammateId: string): Session =>
  ({ teammateId, email: 'p@x.test', displayName: 'P', role: 'developer', regionId, orgPath: 'ab', issuedAt: NOW }) as unknown as Session

function call(teammateId: string, query: Record<string, string> = {}) {
  const e = routeEvent({ method: 'GET', session: sess(teammateId), query })
  ;(e.context as { serverClock?: unknown }).serverClock = resolveServerClock(new Date(NOW))
  return aiBudgetGet(e) as Promise<MyAiBudgetBody>
}

async function status(p: Promise<unknown>): Promise<number> {
  try {
    await p
    return 200
  } catch (e) {
    return (e as { statusCode?: number }).statusCode ?? -1
  }
}

async function setSwitches(m365: boolean, budget: boolean) {
  process.env.NUXT_PREVIEW_FEATURES = 'm365-copilot,ai-budget'
  await t.client`INSERT INTO preview_feature_setting (key, m365_copilot, ai_budget)
    VALUES ('policy', ${m365}, ${budget})
    ON CONFLICT (key) DO UPDATE SET m365_copilot = EXCLUDED.m365_copilot, ai_budget = EXCLUDED.ai_budget`
  await t.client`INSERT INTO m365_tenant (tenant_id, display_name) VALUES ('9a1e0000-0000-4000-8000-0000000000f1', 'Fixture') ON CONFLICT DO NOTHING`
}

async function emit(who: 'me' | 'other', tsIso: string, usd: number, tool: string, project: string | null) {
  const teammateId = who === 'me' ? meId : otherId
  const instanceId = who === 'me' ? meInstance : otherInstance
  await t.client`INSERT INTO attribution_record
      (instance_id, teammate_id, region_id, org_unit_id, project_id, tool, model, token_type,
       tokens, cost_usd, fidelity_tier, cost_basis, ts_event, claude_session_id)
    VALUES (${instanceId}::uuid, ${teammateId}::uuid, ${regionId}::uuid, ${orgUnitId}::uuid,
            ${project}::uuid, ${tool}, 'm', 'input', 100, ${usd}, 'tier-1', 'estimated',
            ${tsIso}::timestamptz, ${`s-${who}-${tsIso}-${tool}`})`
}

async function emitCodex(who: 'me' | 'other', tsIso: string, usd: number, unpriced: boolean) {
  const teammateId = who === 'me' ? meId : otherId
  const instanceId = who === 'me' ? meInstance : otherInstance
  await t.client`INSERT INTO attribution_record
      (instance_id, teammate_id, region_id, org_unit_id, project_id, tool, model, token_type,
       tokens, cost_usd, fidelity_tier, cost_basis, ts_event, claude_session_id, metadata)
    VALUES (${instanceId}::uuid, ${teammateId}::uuid, ${regionId}::uuid, ${orgUnitId}::uuid,
            NULL, 'codex', 'gpt-5', 'input', 1000, ${usd}, 'tier-1', 'estimated',
            ${tsIso}::timestamptz, ${`codex-${who}-${tsIso}`},
            ${unpriced ? JSON.stringify({ cost_availability: 'rate-unavailable' }) : null}::jsonb)`
}

// why(invariant): the reader's row for a Codex event that raised credits with no new tokens and no USD price: cost 0, tokens 0, no rate.
async function emitCodexCreditsOnly(who: 'me' | 'other', tsIso: string) {
  const teammateId = who === 'me' ? meId : otherId
  const instanceId = who === 'me' ? meInstance : otherInstance
  await t.client`INSERT INTO attribution_record
      (instance_id, teammate_id, region_id, org_unit_id, project_id, tool, model, token_type,
       tokens, cost_usd, fidelity_tier, cost_basis, ts_event, claude_session_id, metadata)
    VALUES (${instanceId}::uuid, ${teammateId}::uuid, ${regionId}::uuid, ${orgUnitId}::uuid,
            NULL, 'codex', 'gpt-5', 'input', 0, 0, 'tier-1', 'estimated',
            ${tsIso}::timestamptz, ${`codex-credits-${who}-${tsIso}`},
            ${JSON.stringify({ cost_availability: 'rate-unavailable', openai_credit_micros: 25_000 })}::jsonb)`
}

beforeAll(async () => {
  t = await startTestDb()
  process.env.DATABASE_URL = t.url
  const [r] = await t.db.insert(schema.region).values({ code: 'ab', displayName: 'AB' }).returning()
  regionId = r!.id
  const [ou] = await t.db
    .insert(schema.orgUnit)
    .values({ regionId, path: 'ab', code: 'ab-bu', displayName: 'AB', unitType: 'bu', isCostOwningUnit: true })
    .returning()
  orgUnitId = ou!.id
  const mk = async (oid: string) => {
    const [row] = await t.db
      .insert(schema.teammate)
      .values({ entraOid: oid, email: `${oid}@x.test`, displayName: oid, regionId, orgUnitId })
      .returning()
    return row!.id
  }
  meId = await mk('oid-ab-me')
  otherId = await mk('oid-ab-other')
  const [pr] = await t.db
    .insert(schema.project)
    .values({ code: 'ab-proj', codeHash: 'h-ab-proj', displayName: 'AB Project', type: 'billable', regionId, costOwningUnitId: orgUnitId })
    .returning()
  projectId = pr!.id
  const inst = async (teammateId: string, oid: string) => {
    await t.client`INSERT INTO instance_attestation
        (instance_id, principal_oid, teammate_id, tool, region_id, org_unit_id, project_code_hash, raw_project_code)
      VALUES (gen_random_uuid(), ${oid}, ${teammateId}::uuid, 'claude-code', ${regionId}::uuid, ${orgUnitId}::uuid, 'h', 'P')`
    const [row] = await t.client<{ id: string }[]>`
      SELECT instance_id::text AS id FROM instance_attestation WHERE teammate_id = ${teammateId}::uuid LIMIT 1`
    return row!.id
  }
  meInstance = await inst(meId, 'p-me')
  otherInstance = await inst(otherId, 'p-other')

  await emit('me', '2026-06-03T10:00:00Z', 40, 'claude-code', projectId)
  await emit('me', '2026-06-04T10:00:00Z', 10, 'claude-code', null)
  await emit('me', '2026-06-05T10:00:00Z', 5, 'copilot-cli', projectId)
  await emit('me', '2026-05-20T10:00:00Z', 99, 'claude-code', projectId)
  await emit('other', '2026-06-03T10:00:00Z', 777, 'claude-code', projectId)
}, 120_000)

afterAll(async () => {
  if (savedOffer === undefined) delete process.env.NUXT_PREVIEW_FEATURES
  else process.env.NUXT_PREVIEW_FEATURES = savedOffer
  await stopTestDb(t)
}, 30_000)

afterEach(async () => {
  delete process.env.NUXT_PREVIEW_FEATURES
  await t.client`DELETE FROM preview_feature_setting`
})

describe('GET /api/v1/me/ai-budget', () => {
  it('is a 404 when the ai-budget switch is off, offered or not', async () => {
    expect(await status(call(meId))).toBe(404)
    await setSwitches(true, false)
    expect(await status(call(meId))).toBe(404)
  })

  it('returns only the caller own month, by tool and by project, UTC month', async () => {
    await setSwitches(false, true)
    const body = await call(meId)
    expect(body.month).toBe('2026-06')
    expect(body.window).toMatchObject({ from: '2026-06-01', is_month: true, month: '2026-06' })
    expect(body.tools.map((x) => [x.tool, x.spend_usd])).toEqual([
      ['claude', '50.00'],
      ['github-copilot', '5.00'],
    ])
    expect(body.total_usd).toBe('55.00')
    const withProject = body.where_it_went.find((r) => r.project_id === projectId)!
    expect(withProject.total_usd).toBe('45.00')
    expect(withProject.by_tool.map((x) => x.tool).sort()).toEqual(['claude', 'github-copilot'])
    expect(body.where_it_went.find((r) => r.project_id === null)!.total_usd).toBe('10.00')
  })

  it('never shows another person spend, and gives a person with none an empty body', async () => {
    await setSwitches(false, true)
    const mine = await call(meId)
    const otherPersonsAmountAsWritten = '777.00'
    expect(JSON.stringify(mine)).not.toContain(otherPersonsAmountAsWritten)
    expect(mine.total_usd).toBe('55.00')
    expect(mine.where_it_went.find((r) => r.project_id === projectId)!.total_usd).toBe('45.00')
    const other = await call(otherId)
    expect(other.total_usd).toBe('777.00')
    const past = await call(meId, { month: '2026-05' })
    expect(past.tools.map((x) => [x.tool, x.spend_usd])).toEqual([
      ['claude', '50.00'],
      ['github-copilot', '5.00'],
    ])
    expect(past.where_it_went.map((r) => r.total_usd)).toEqual(['99.00'])
    const nobody = await call(meId, { month: '2026-04' })
    expect(nobody.where_it_went).toEqual([])
  })

  it('Microsoft 365 Copilot appears in the tool cards only with both switches on', async () => {
    await emit('me', '2026-06-06T10:00:00Z', 3, 'm365-copilot', null)
    try {
      await setSwitches(false, true)
      expect((await call(meId)).tools.map((x) => x.tool)).not.toContain('m365-copilot')
      await t.client`UPDATE preview_feature_setting SET m365_copilot = true WHERE key = 'policy'`
      expect((await call(meId)).tools.map((x) => x.tool)).toContain('m365-copilot')
    } finally {
      await t.client`DELETE FROM attribution_record WHERE tool = 'm365-copilot'`
    }
  })

  it('a Microsoft 365 Copilot month with credits and no dollars still shows its credits on the live read', async () => {
    await t.client`INSERT INTO unaccounted_usage (teammate_id, region_id, org_unit_id, day, tool, cost_usd, tokens, credits)
      VALUES (${meId}::uuid, ${regionId}::uuid, ${orgUnitId}::uuid, '2026-06-07', 'm365-copilot', 0, 0, 120)`
    try {
      await setSwitches(true, true)
      const card = (await call(meId)).tools.find((x) => x.tool === 'm365-copilot')
      expect(card?.credits).toBe('120')
      expect(card?.unpriced_credits).toBe('120')
      expect(card?.unpriced).toBe(true)
    } finally {
      await t.client`DELETE FROM unaccounted_usage WHERE tool = 'm365-copilot'`
    }
  })

  it('a fraction of an unpriced credit still sets the unpriced flag', async () => {
    await t.client`INSERT INTO unaccounted_usage (teammate_id, region_id, org_unit_id, day, tool, cost_usd, tokens, credits)
      VALUES (${meId}::uuid, ${regionId}::uuid, ${orgUnitId}::uuid, '2026-06-07', 'm365-copilot', 0, 0, 0.1)`
    try {
      await setSwitches(true, true)
      const card = (await call(meId)).tools.find((x) => x.tool === 'm365-copilot')
      expect(card?.unpriced_credits).toBe('0')
      expect(card?.unpriced).toBe(true)
    } finally {
      await t.client`DELETE FROM unaccounted_usage WHERE tool = 'm365-copilot'`
    }
  })

  it('flags the Codex card unpriced when some of the month has no price, and rounds its lower bound down', async () => {
    await emitCodex('me', '2026-06-08T10:00:00Z', 0.089, false)
    await emitCodex('me', '2026-06-08T11:00:00Z', 0, true)
    try {
      await setSwitches(false, true)
      const body = await call(meId)
      expect(body.tools.find((x) => x.tool === 'codex')).toMatchObject({ spend_usd: '0.08', unpriced: true })
      const noProject = body.where_it_went.find((r) => r.project_id === null)!
      expect(noProject.by_tool.find((x) => x.tool === 'codex')).toEqual({ tool: 'codex', usd: '0.08', unpriced: true })
      expect(noProject.by_tool.find((x) => x.tool === 'claude')).not.toHaveProperty('unpriced')
      // why(invariant): the row adds the same floored $0.08 its Codex entry shows, not the unfloored $0.089, so the total never exceeds its parts.
      expect(noProject.total_usd).toBe('10.08')
    } finally {
      await t.client`DELETE FROM attribution_record WHERE tool = 'codex'`
    }
  })

  it('keeps a Codex card whose usage is all unpriced, flagged, instead of dropping it as $0', async () => {
    await emitCodex('me', '2026-06-08T11:00:00Z', 0, true)
    try {
      await setSwitches(false, true)
      const card = (await call(meId)).tools.find((x) => x.tool === 'codex')
      expect(card).toMatchObject({ spend_usd: '0.00', unpriced: true })
    } finally {
      await t.client`DELETE FROM attribution_record WHERE tool = 'codex'`
    }
  })

  it('flags the Codex card when its only unpriced usage raised credits with no tokens', async () => {
    await emitCodex('me', '2026-06-08T10:00:00Z', 0.089, false)
    await emitCodexCreditsOnly('me', '2026-06-08T11:00:00Z')
    try {
      await setSwitches(false, true)
      const body = await call(meId)
      expect(body.tools.find((x) => x.tool === 'codex')).toMatchObject({ spend_usd: '0.08', unpriced: true })
      const noProject = body.where_it_went.find((r) => r.project_id === null)!
      expect(noProject.by_tool.find((x) => x.tool === 'codex')).toEqual({ tool: 'codex', usd: '0.08', unpriced: true })
    } finally {
      await t.client`DELETE FROM attribution_record WHERE tool = 'codex'`
    }
  })

  it('a month whose only Codex usage is a credits-only row reads as unpriced, not as a priced $0', async () => {
    await emitCodexCreditsOnly('me', '2026-06-08T11:00:00Z')
    try {
      await setSwitches(false, true)
      expect((await call(meId)).tools.find((x) => x.tool === 'codex')).toMatchObject({ spend_usd: '0.00', unpriced: true })
    } finally {
      await t.client`DELETE FROM attribution_record WHERE tool = 'codex'`
    }
  })

  it('a fully priced Codex month is not flagged', async () => {
    await emitCodex('me', '2026-06-08T10:00:00Z', 0.08, false)
    try {
      await setSwitches(false, true)
      const card = (await call(meId)).tools.find((x) => x.tool === 'codex')
      expect(card).toMatchObject({ spend_usd: '0.08', unpriced: false })
    } finally {
      await t.client`DELETE FROM attribution_record WHERE tool = 'codex'`
    }
  })

  it('the month total adds the floored Codex lower bound, so it agrees with the card', async () => {
    await emitCodex('me', '2026-06-08T10:00:00Z', 0.006, false)
    await emitCodex('me', '2026-06-08T11:00:00Z', 0, true)
    try {
      await setSwitches(false, true)
      const body = await call(meId)
      expect(body.tools.find((x) => x.tool === 'codex')).toMatchObject({ spend_usd: '0.00', unpriced: true })
      expect(body.total_usd).toBe('55.00')
    } finally {
      await t.client`DELETE FROM attribution_record WHERE tool = 'codex'`
    }
  })

  it('keeps a Where it went row whose only usage is unpriced Codex, so its split can say so', async () => {
    await emitCodex('other', '2026-06-08T11:00:00Z', 0, true)
    try {
      await setSwitches(false, true)
      const noProject = (await call(otherId)).where_it_went.find((r) => r.project_id === null)
      expect(noProject).toMatchObject({ total_usd: '0.00', by_tool: [{ tool: 'codex', usd: '0.00', unpriced: true }] })
    } finally {
      await t.client`DELETE FROM attribution_record WHERE tool = 'codex'`
    }
  })

  it('the tools stay on the current month while Where it went follows a custom range', async () => {
    await setSwitches(false, true)
    const body = await call(meId, { from: '2026-06-04', to: '2026-06-04' })
    expect(body.total_usd).toBe('55.00')
    expect(body.window).toMatchObject({ from: '2026-06-04', to: '2026-06-04', is_month: false })
    expect(body.where_it_went.map((r) => [r.project_id, r.total_usd])).toEqual([[null, '10.00']])
  })

  it('states no Copilot included allowance when the rate plan has none', async () => {
    await setSwitches(false, true)
    const body = await call(meId)
    expect(body.tools.find((x) => x.tool === 'github-copilot')!.included_usd).toBeNull()
  })

  it('states the included allowance per seat when the enterprise plan has one', async () => {
    await setSwitches(false, true)
    const [ent] = await t.db
      .insert(schema.providerEnterprise)
      .values({ provider: 'github', externalId: 'ab-ent', displayName: 'AB Ent', includedAllowanceUsd: '30.000000' })
      .returning()
    await t.db.insert(schema.reconciliationRecord).values({
      teammateId: meId,
      provider: 'github',
      enterpriseRef: 'ab-ent',
      providerEnterpriseId: ent!.id,
      periodDate: '2026-06-05',
      category: 'copilot_interactive',
      actualUsd: '5.000000',
      otelAttributedUsd: '0.000000',
      deltaUsd: '5.000000',
      spendClass: 'billed',
      disposition: 'matched',
    })
    const body = await call(meId)
    expect(body.tools.find((x) => x.tool === 'github-copilot')!.included_usd).toBe('30.00')
    expect(body.tools.find((x) => x.tool === 'claude')).not.toHaveProperty('included_usd')
  })
})

describe('GET /api/v1/me/ai-budget: Codex on settled days, read through the rollup', () => {
  const MONTH = { startIso: '2026-06-01T00:00:00.000Z', endIso: NOW }

  async function openRollup() {
    await buildUsageRollup(t.db)
    await t.client`INSERT INTO kv_store (mount, key, value) VALUES ('usage-rollup', 'backfill-complete', now()::text)
      ON CONFLICT (mount, key) DO UPDATE SET value = EXCLUDED.value`
    await t.client`INSERT INTO kv_store (mount, key, value)
      VALUES ('usage-rollup', 'wide-through', ${NOW.slice(0, 10)}), ('usage-rollup', 'wide-days', ${String(REFRESH_DAYS)})
      ON CONFLICT (mount, key) DO UPDATE SET value = EXCLUDED.value`
    await t.client`INSERT INTO worker_run (worker_name, status, started_at) VALUES ('usage-rollup', 'success', now())`
    const gate = await resolveRollupGate(t.db, MONTH, NOW, meId)
    expect(gate, 'the gate must be OPEN, or this reads the live view').not.toBeNull()
    expect(gate!.settledThrough >= '2026-06-08', 'the Codex day must be settled, so the rollup arm reads it').toBe(true)
  }

  async function closeRollup() {
    await t.client`DELETE FROM attribution_record WHERE tool = 'codex'`
    await t.client`DELETE FROM kv_store WHERE mount = 'usage-rollup'`
    await t.client`DELETE FROM worker_run WHERE worker_name = 'usage-rollup'`
    await t.client`DELETE FROM usage_rollup_daily`
    await t.client`DELETE FROM usage_session_daily`
  }

  it('flags the card unpriced from the rollup row of a settled day', async () => {
    await emitCodex('me', '2026-06-08T10:00:00Z', 0.08, false)
    await emitCodex('me', '2026-06-08T11:00:00Z', 0, true)
    try {
      await openRollup()
      await setSwitches(false, true)
      expect((await call(meId)).tools.find((x) => x.tool === 'codex')).toMatchObject({ spend_usd: '0.08', unpriced: true })
    } finally {
      await closeRollup()
    }
  })

  it('flags the card from a settled day whose only unpriced usage raised credits with no tokens, summed into a priced cell', async () => {
    await emitCodex('me', '2026-06-08T10:00:00Z', 0.08, false)
    await emitCodexCreditsOnly('me', '2026-06-08T11:00:00Z')
    try {
      await openRollup()
      const [cell] = await t.client<{ n: number; unpriced: string; records: string }[]>`
        SELECT count(*)::int AS n, SUM(unpriced_tokens)::text AS unpriced, SUM(unpriced_records)::text AS records
          FROM usage_rollup_daily WHERE teammate_id = ${meId}::uuid AND tool = 'codex' AND day = '2026-06-08'::date`
      expect(cell, 'one priced cell holds both rows, so only the record count can flag it').toEqual({ n: 1, unpriced: '0', records: '1' })
      await setSwitches(false, true)
      expect((await call(meId)).tools.find((x) => x.tool === 'codex')).toMatchObject({ spend_usd: '0.08', unpriced: true })
    } finally {
      await closeRollup()
    }
  })

  it('another teammate unpriced Codex leaves my priced card unflagged', async () => {
    await emitCodex('me', '2026-06-08T10:00:00Z', 0.08, false)
    await emitCodex('other', '2026-06-08T11:00:00Z', 0, true)
    try {
      await openRollup()
      await setSwitches(false, true)
      expect((await call(meId)).tools.find((x) => x.tool === 'codex')).toMatchObject({ spend_usd: '0.08', unpriced: false })
      expect((await call(otherId)).tools.find((x) => x.tool === 'codex')).toMatchObject({ unpriced: true })
    } finally {
      await closeRollup()
    }
  })
})
