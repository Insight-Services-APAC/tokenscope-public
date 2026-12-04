// @vitest-environment node
import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest'
import { randomUUID } from 'node:crypto'
import { startTestDb, stopTestDb, type TestDb } from '../helpers/db'
import { injectTestSession, type Session } from '../../helpers/auth'
import * as schema from '../../../drizzle/schema'
import { detectOverEmission } from '../../../server/usage/over-emission-detection'
import { reconcileUnaccountedUsage } from '../../../server/usage/unaccounted-reconciliation'
import { getMyUsage } from '../../../server/utils/me-queries'
import overGet from '../../../server/api/v1/me/over-emission.get'
import resolveHandler from '../../../server/api/v1/me/over-emission/[id]/resolve.post'
import { getWorker } from '../../../server/workers/registry'
import inboxListHandler from '../../../server/api/v1/me/inbox/index.get'
import { notifyEscalatedOverEmission } from '../../../server/notifications/over-emission'
import { countsForViewer } from '../../../server/alerts'
import { withRlsContext } from '../../../server/db/rls'
import { routeEvent } from '../helpers/route-event'
import adminFlagsGet from '../../../server/api/v1/admin/usage-flags.get'
import adminResolve from '../../../server/api/v1/admin/usage-flags/[id]/resolve.post'

let t: TestDb
let regionId = ''
let orgUnitId = ''
let teammateId = ''
let instanceId = ''
const WINDOW = { startDate: '2026-06-01', endDate: '2026-06-30' }
const DAY = '2026-06-20'

async function bill(costUsd: string): Promise<void> {
  await t.db.insert(schema.actualSpend).values({ teammateId, date: DAY, tool: 'claude-code', inputTokens: 0n, outputTokens: 0n, costUsd, source: 'api' })
}
async function otelSession(conv: string, costUsd: string): Promise<void> {
  await t.db.insert(schema.attributionRecord).values({
    instanceId, claudeSessionId: conv, teammateId, regionId, orgUnitId,
    tool: 'claude-code', model: 'opus', tokenType: 'output', tokens: 1000n, costUsd,
    fidelityTier: 'tier-1', costBasis: 'estimated', tsEvent: new Date(`${DAY}T12:00:00.000Z`), sourceRunId: randomUUID(),
  })
}
async function otelRecordAt(conv: string, costUsd: string, ts: string, tool = 'claude-code'): Promise<void> {
  await t.db.insert(schema.attributionRecord).values({
    instanceId, claudeSessionId: conv, teammateId, regionId, orgUnitId,
    tool, model: 'opus', tokenType: 'output', tokens: 1000n, costUsd,
    fidelityTier: 'tier-1', costBasis: 'estimated', tsEvent: new Date(ts), sourceRunId: randomUUID(),
  })
}
const REAL_ADMIN_OID = '9a1e0000-0000-4000-8000-0000000000ad'
function ev(opts: { id?: string; body?: unknown; impersonatorOid?: string }) {
  const headers: Record<string, string> = { host: 'localhost:3450', origin: 'http://localhost:3450', 'content-type': 'application/json' }
  const e = {
    method: 'POST', path: '/x', context: { params: opts.id ? { id: opts.id } : {} },
    node: {
      req: { method: opts.id ? 'POST' : 'GET', url: '/x', body: opts.body, socket: { remoteAddress: '127.0.0.1' }, get headers() { return headers } },
      res: {
        _headers: {} as Record<string, string | string[]>, statusCode: 200,
        getHeader(n: string) { return this._headers[n.toLowerCase()] }, setHeader(n: string, v: string | string[]) { this._headers[n.toLowerCase()] = v },
        removeHeader(n: string) { this._headers[n.toLowerCase()] = '' }, appendHeader(n: string, v: string | string[]) { this._headers[n.toLowerCase()] = v },
        get headersSent() { return false },
      },
    },
  }
  injectTestSession(e as unknown as Parameters<typeof injectTestSession>[0], {
    teammateId, email: 'oe@x.test', displayName: 'OE', role: 'developer', regionId, orgPath: 'oe',
    ...(opts.impersonatorOid ? { impersonatorOid: opts.impersonatorOid, impersonatorEmail: 'admin@x.test', impersonatedAt: new Date().toISOString() } : {}),
  } as Session)
  return e
}

beforeAll(async () => {
  t = await startTestDb(); process.env.DATABASE_URL = t.url
  const [r] = await t.db.insert(schema.region).values({ code: 'oe', displayName: 'OE' }).returning(); regionId = r!.id
  const [ou] = await t.db.insert(schema.orgUnit).values({ regionId, path: 'oe', code: 'oe-bu', displayName: 'OE', unitType: 'bu', isCostOwningUnit: true }).returning(); orgUnitId = ou!.id
  const [tm] = await t.db.insert(schema.teammate).values({ entraOid: 'oid-oe', email: 'oe@x.test', regionId, orgUnitId }).returning(); teammateId = tm!.id
  instanceId = randomUUID()
  await t.db.insert(schema.instanceAttestation).values({ instanceId, principalOid: 'oid-oe', teammateId, projectCodeHash: 'h', rawProjectCode: 'OE', tool: 'claude-code', tsStart: new Date('2026-06-01T00:00:00Z'), regionId, orgUnitId })
}, 180_000)
afterAll(async () => { if (t) await stopTestDb(t) }, 30_000)
beforeEach(async () => {
  await t.client`DELETE FROM over_emission WHERE teammate_id = ${teammateId}::uuid`
  await t.client`DELETE FROM unaccounted_usage WHERE teammate_id = ${teammateId}::uuid`
  await t.client`DELETE FROM session_quarantine WHERE teammate_id = ${teammateId}::uuid`
  await t.client`DELETE FROM attribution_record WHERE teammate_id = ${teammateId}::uuid`
  await t.client`DELETE FROM actual_spend WHERE teammate_id = ${teammateId}::uuid`
  await t.client`DELETE FROM usage_rollup_refresh WHERE teammate_id = ${teammateId}::uuid`
})

describe('over-emission (§A integrity)', () => {
  it('flags a material over-emission (API $50, OTel $500 → $450 uncorroborated)', async () => {
    await bill('50.00')
    await otelSession('sess-big', '450.00')
    await otelSession('sess-small', '50.00')
    const res = await detectOverEmission(t.db, WINDOW)
    expect(res.flagged).toBe(1)
    expect(res.totalOverUsd).toBeCloseTo(450, 2)
    const [row] = await t.client<{ reason: string }[]>`SELECT reason FROM over_emission WHERE teammate_id = ${teammateId}::uuid`
    expect(row!.reason).toBe('api-uncorroborated')
  })

  it('does NOT flag legitimate estimate drift (bill $50, OTel estimate $65 = 1.3x)', async () => {
    await bill('50.00')
    await otelSession('sess-a', '65.00')
    const res = await detectOverEmission(t.db, WINDOW)
    expect(res.flagged).toBe(0)
  })

  it('does NOT flag a teammate with OTel but NO API bill (org not reconciled — absence ≠ forgery); (A) the SEPARATE no-bill lane DOES pick it up above its floor', async () => {
    await otelSession('sess-noapi', '300.00')
    const res = await detectOverEmission(t.db, WINDOW)
    expect(res.flagged).toBe(0)
    expect(res.totalOverUsd).toBe(0)
    expect(res.noBillFlagged).toBe(1)
    expect(res.totalNoBillUsd).toBeCloseTo(300, 2)
    const rows = await t.client<{ reason: string; over: string; state: string }[]>`
      SELECT reason, over_usd::text AS over, state FROM over_emission WHERE teammate_id = ${teammateId}::uuid`
    expect(rows).toHaveLength(1)
    expect(rows[0]!.reason).toBe('no-bill-to-corroborate')
    expect(Number(rows[0]!.over)).toBeCloseTo(300, 2)
  })

  it('(A) the persisted no-bill row is NOT a review item: the endpoint does not return it, and it cannot be resolved', async () => {
    await otelSession('sess-noapi', '300.00')
    await detectOverEmission(t.db, WINDOW)
    const [row] = await t.client<{ id: string }[]>`
      SELECT id::text AS id FROM over_emission WHERE teammate_id = ${teammateId}::uuid AND reason = 'no-bill-to-corroborate'`
    expect(row).toBeDefined()

    const out = (await overGet(ev({}) as never)) as { flags: unknown[] }
    expect(out.flags).toHaveLength(0)

    await expect(
      resolveHandler(ev({ id: row!.id, body: { action: 'accept' } }) as never),
    ).rejects.toMatchObject({ statusCode: 404 })
    const [after] = await t.client<{ state: string }[]>`SELECT state FROM over_emission WHERE id = ${row!.id}::uuid`
    expect(after!.state).toBe('open')
  })

  it('(A) a second detector run does not blank the no-bill row (the refresh step checks BOTH lanes)', async () => {
    await otelSession('sess-noapi', '300.00')
    await detectOverEmission(t.db, WINDOW)
    const res = await detectOverEmission(t.db, WINDOW)
    expect(res.noBillFlagged).toBe(1)
    const rows = await t.client<{ over: string }[]>`
      SELECT over_usd::text AS over FROM over_emission WHERE teammate_id = ${teammateId}::uuid AND reason = 'no-bill-to-corroborate'`
    expect(rows).toHaveLength(1)
    expect(Number(rows[0]!.over)).toBeCloseTo(300, 2)
  })

  it('(A) a cell that CHANGES LANE keeps one row and stops describing itself as the lane it left', async () => {
    await otelSession('sess-big', '450.00')
    await otelSession('sess-small', '50.00')
    await detectOverEmission(t.db, WINDOW)
    const [before] = await t.client<{ reason: string }[]>`SELECT reason FROM over_emission WHERE teammate_id = ${teammateId}::uuid`
    expect(before!.reason).toBe('no-bill-to-corroborate')

    await bill('50.00')
    const res = await detectOverEmission(t.db, WINDOW)
    const rows = await t.client<{ reason: string; over: string }[]>`SELECT reason, over_usd::text AS over FROM over_emission WHERE teammate_id = ${teammateId}::uuid`
    expect(rows).toHaveLength(1)
    expect(rows[0]!.reason).toBe('api-uncorroborated')
    expect(Number(rows[0]!.over)).toBeCloseTo(450, 2)
    expect(res.flagged).toBe(1)
    expect(res.totalOverUsd).toBeCloseTo(450, 2)
    expect(res.noBillFlagged).toBe(0)
    const out = (await overGet(ev({}) as never)) as { flags: unknown[] }
    expect(out.flags).toHaveLength(1)
  })

  it('(A) below the no-bill floor: the lower-confidence lane stays silent too (an unreconciled org must not read every small OTel total as a suspected forger)', async () => {
    await otelSession('sess-noapi-small', '100.00')
    const res = await detectOverEmission(t.db, WINDOW)
    expect(res.flagged).toBe(0)
    expect(res.noBillFlagged).toBe(0)
    expect(res.totalNoBillUsd).toBe(0)
  })

  it('(A) a still-settling recent day is exempt from the no-bill lane too (same settled-bill guard)', async () => {
    const recent = new Date(`${WINDOW.endDate}T00:00:00Z`)
    recent.setUTCDate(recent.getUTCDate() - 1)
    const recentDay = recent.toISOString().slice(0, 10)
    await t.db.insert(schema.attributionRecord).values({
      instanceId, claudeSessionId: 'recent-noapi', teammateId, regionId, orgUnitId, tool: 'claude-code',
      model: 'opus', tokenType: 'output', tokens: 1000n, costUsd: '500.00', fidelityTier: 'tier-2',
      costBasis: 'estimated', tsEvent: new Date(`${recentDay}T12:00:00Z`), sourceRunId: randomUUID(),
    })
    const res = await detectOverEmission(t.db, WINDOW)
    expect(res.noBillFlagged).toBe(0)
  })

  it('does NOT flag a still-settling recent day even with a huge over (bill lag)', async () => {
    const recent = new Date(`${WINDOW.endDate}T00:00:00Z`); recent.setUTCDate(recent.getUTCDate() - 1)
    const recentDay = recent.toISOString().slice(0, 10)
    await t.db.insert(schema.actualSpend).values({ teammateId, date: recentDay, tool: 'claude-code', inputTokens: 0n, outputTokens: 0n, costUsd: '50.00', source: 'api' })
    await t.db.insert(schema.attributionRecord).values({
      instanceId, claudeSessionId: 'recent-forge', teammateId, regionId, orgUnitId, tool: 'claude-code',
      model: 'opus', tokenType: 'output', tokens: 1000n, costUsd: '500.00', fidelityTier: 'tier-1',
      costBasis: 'estimated', tsEvent: new Date(`${recentDay}T12:00:00Z`), sourceRunId: randomUUID(),
    })
    const res = await detectOverEmission(t.db, WINDOW)
    expect(res.flagged).toBe(0)
  })

  it('RE-OPENS an accepted flag when a NEW forgery pushes the over materially past the watermark', async () => {
    await bill('50.00'); await otelSession('sess-1', '450.00'); await otelSession('sess-2', '50.00')
    await detectOverEmission(t.db, WINDOW)
    const [flag] = await t.client<{ id: string }[]>`SELECT id::text AS id FROM over_emission WHERE teammate_id = ${teammateId}::uuid`
    await resolveHandler(ev({ id: flag!.id, body: { action: 'accept' } }) as never)
    await otelSession('sess-3-forge', '400.00')
    await detectOverEmission(t.db, WINDOW)
    const [reopened] = await t.client<{ state: string; over: string }[]>`SELECT state, over_usd::text AS over FROM over_emission WHERE id = ${flag!.id}::uuid`
    expect(reopened!.state).toBe('open')
    expect(Number(reopened!.over)).toBeCloseTo(850, 2)
  })

  it('the read endpoint returns the flag with the day sessions (biggest first)', async () => {
    await bill('50.00'); await otelSession('sess-big', '450.00'); await otelSession('sess-small', '50.00')
    await detectOverEmission(t.db, WINDOW)
    const out = (await overGet(ev({}) as never)) as { flags: Array<{ over_usd: string; sessions: Array<{ conversation_id: string; cost_usd: string }> }> }
    expect(out.flags).toHaveLength(1)
    expect(out.flags[0]!.over_usd).toBe('450.00')
    expect(out.flags[0]!.sessions[0]!.conversation_id).toBe('sess-big')
  })

  it('quarantining the suspect session excludes it, clears the over, and removes it from needs-tagging', async () => {
    await bill('50.00'); await otelSession('sess-big', '450.00'); await otelSession('sess-small', '50.00')
    await detectOverEmission(t.db, WINDOW)
    const [flag] = await t.client<{ id: string }[]>`SELECT id::text AS id FROM over_emission WHERE teammate_id = ${teammateId}::uuid`
    const r = (await resolveHandler(ev({ id: flag!.id, body: { action: 'quarantine', conversation_id: 'sess-big' } }) as never)) as { state: string }
    expect(r.state).toBe('quarantined')
    const [sq] = await t.client<{ reason: string }[]>`SELECT reason FROM session_quarantine WHERE teammate_id = ${teammateId}::uuid AND conversation_id = 'sess-big'`
    expect(sq!.reason).toBe('api-uncorroborated')
    const refresh = await t.client<{ teammate_id: string }[]>`
      SELECT teammate_id::text AS teammate_id FROM usage_rollup_refresh WHERE teammate_id = ${teammateId}::uuid`
    expect(refresh).toHaveLength(1)
    expect(refresh[0]!.teammate_id).toBe(teammateId)
    await detectOverEmission(t.db, WINDOW)
    const [cleared] = await t.client<{ state: string; over: string }[]>`SELECT state, over_usd::text AS over FROM over_emission WHERE id = ${flag!.id}::uuid`
    expect(cleared!.state).toBe('quarantined')
    expect(Number(cleared!.over)).toBe(0)
    const usage = await getMyUsage(t.db, teammateId, new Date(`${DAY}T12:00:01.000Z`))
    expect(Number(usage.unallocated.untagged_cost_usd)).toBeCloseTo(50, 2)
  })

  it('quarantining a forgery RESURFACES the genuine unaccounted usage it was masking', async () => {
    await bill('100.00')
    await otelSession('sess-real', '50.00')
    await otelSession('sess-forge', '450.00')
    await reconcileUnaccountedUsage(t.db, WINDOW)
    const [before] = await t.client<{ cost: string }[]>`SELECT COALESCE(MAX(cost_usd),0)::text AS cost FROM unaccounted_usage WHERE teammate_id = ${teammateId}::uuid AND day = ${DAY}::date`
    expect(Number(before!.cost)).toBe(0)
    await detectOverEmission(t.db, WINDOW)
    const [flag] = await t.client<{ id: string }[]>`SELECT id::text AS id FROM over_emission WHERE teammate_id = ${teammateId}::uuid`
    await resolveHandler(ev({ id: flag!.id, body: { action: 'quarantine', conversation_id: 'sess-forge' } }) as never)
    await reconcileUnaccountedUsage(t.db, WINDOW)
    const [after] = await t.client<{ cost: string }[]>`SELECT cost_usd::text AS cost FROM unaccounted_usage WHERE teammate_id = ${teammateId}::uuid AND day = ${DAY}::date`
    expect(Number(after!.cost)).toBeCloseTo(50, 2)
  })

  it('quarantining a conversation with NO claude_session_id (keyed by its instance) excludes its records too', async () => {
    await bill('50.00')
    await otelSession('sess-small', '50.00')
    await t.db.insert(schema.attributionRecord).values({
      instanceId, claudeSessionId: null, teammateId, regionId, orgUnitId,
      tool: 'claude-code', model: 'opus', tokenType: 'output', tokens: 1000n, costUsd: '450.00',
      fidelityTier: 'tier-1', costBasis: 'estimated', tsEvent: new Date(`${DAY}T13:00:00.000Z`), sourceRunId: randomUUID(),
    })
    await detectOverEmission(t.db, WINDOW)
    const [flag] = await t.client<{ id: string }[]>`SELECT id::text AS id FROM over_emission WHERE teammate_id = ${teammateId}::uuid`
    const r = (await resolveHandler(ev({ id: flag!.id, body: { action: 'quarantine', conversation_id: instanceId } }) as never)) as { state: string }
    expect(r.state).toBe('quarantined')

    await detectOverEmission(t.db, WINDOW)
    const [cleared] = await t.client<{ over: string }[]>`SELECT over_usd::text AS over FROM over_emission WHERE id = ${flag!.id}::uuid`
    expect(Number(cleared!.over)).toBe(0)
    const [vcu] = await t.client<{ usd: string }[]>`
      SELECT COALESCE(SUM(cost_usd), 0)::text AS usd FROM v_complete_usage
       WHERE teammate_id = ${teammateId}::uuid AND usage_provenance = 'otel-emitted'`
    expect(Number(vcu!.usd)).toBeCloseTo(50, 2)
    const usage = await getMyUsage(t.db, teammateId, new Date(`${DAY}T13:00:01.000Z`))
    expect(Number(usage.unallocated.untagged_cost_usd)).toBeCloseTo(50, 2)
  })

  it('quarantining over an existing heartbeat-coverage row takes the conversation\'s current figures, not the stale ones', async () => {
    await bill('50.00'); await otelSession('sess-big', '450.00'); await otelSession('sess-small', '50.00')
    await t.client`
      INSERT INTO session_quarantine
        (conversation_id, instance_id, teammate_id, region_id, org_unit_id,
         session_ts_start, session_ts_end, instance_ts_start, cost_usd, tokens, reason)
      VALUES ('sess-big', ${instanceId}::uuid, ${teammateId}::uuid, ${regionId}::uuid, ${orgUnitId}::uuid,
              '2026-06-01T00:00:00Z', '2026-06-01T00:00:01Z', '2026-06-01T00:00:00Z', 1.00, 1, 'no-covering-heartbeat')`
    await detectOverEmission(t.db, WINDOW)
    const [flag] = await t.client<{ id: string }[]>`SELECT id::text AS id FROM over_emission WHERE teammate_id = ${teammateId}::uuid`
    await resolveHandler(ev({ id: flag!.id, body: { action: 'quarantine', conversation_id: 'sess-big' } }) as never)
    const rows = await t.client<{ reason: string; cost: string; tokens: string; start: string }[]>`
      SELECT reason, cost_usd::text AS cost, tokens::text AS tokens,
             (session_ts_start AT TIME ZONE 'UTC')::date::text AS start
        FROM session_quarantine WHERE teammate_id = ${teammateId}::uuid AND conversation_id = 'sess-big'`
    expect(rows).toHaveLength(1)
    expect(rows[0]!.reason).toBe('api-uncorroborated')
    expect(Number(rows[0]!.cost)).toBeCloseTo(450, 2)
    expect(rows[0]!.tokens).toBe('1000')
    expect(rows[0]!.start).toBe(DAY)
  })

  it('accept keeps the OTel (dev vouches for it) and resolves the flag', async () => {
    await bill('50.00'); await otelSession('sess-x', '450.00'); await otelSession('sess-y', '50.00')
    await detectOverEmission(t.db, WINDOW)
    const [flag] = await t.client<{ id: string }[]>`SELECT id::text AS id FROM over_emission WHERE teammate_id = ${teammateId}::uuid`
    const r = (await resolveHandler(ev({ id: flag!.id, body: { action: 'accept' } }) as never)) as { state: string }
    expect(r.state).toBe('accepted')
    const usage = await getMyUsage(t.db, teammateId, new Date(`${DAY}T12:00:01.000Z`))
    expect(Number(usage.unallocated.untagged_cost_usd)).toBeCloseTo(500, 2)
    const refresh = await t.client`SELECT 1 FROM usage_rollup_refresh WHERE teammate_id = ${teammateId}::uuid`
    expect(refresh).toHaveLength(0)
  })

  it('REFUSES (422) to quarantine a conversation that has usage on another day, and writes nothing', async () => {
    await bill('50.00'); await otelSession('sess-big', '450.00'); await otelSession('sess-small', '50.00')
    await detectOverEmission(t.db, WINDOW)
    await otelRecordAt('sess-big', '5000.00', '2026-06-10T12:00:00.000Z')
    const [flag] = await t.client<{ id: string }[]>`SELECT id::text AS id FROM over_emission WHERE teammate_id = ${teammateId}::uuid AND day = ${DAY}::date`
    await expect(
      resolveHandler(ev({ id: flag!.id, body: { action: 'quarantine', conversation_id: 'sess-big' } }) as never),
    ).rejects.toMatchObject({ statusCode: 422 })
    expect(await t.client`SELECT 1 FROM session_quarantine WHERE teammate_id = ${teammateId}::uuid`).toHaveLength(0)
    const [still] = await t.client<{ state: string }[]>`SELECT state FROM over_emission WHERE id = ${flag!.id}::uuid`
    expect(still!.state).toBe('open')
    expect(await t.client`SELECT 1 FROM usage_rollup_refresh WHERE teammate_id = ${teammateId}::uuid`).toHaveLength(0)
    expect(await t.client`SELECT 1 FROM audit_event WHERE subject_id = ${flag!.id}::uuid`).toHaveLength(0)
  })

  it('REFUSES (422) a conversation with usage under another tool on the flagged day', async () => {
    await bill('50.00'); await otelSession('sess-big', '450.00'); await otelSession('sess-small', '50.00')
    await detectOverEmission(t.db, WINDOW)
    await otelRecordAt('sess-big', '300.00', `${DAY}T13:00:00.000Z`, 'copilot-cli')
    const [flag] = await t.client<{ id: string }[]>`SELECT id::text AS id FROM over_emission WHERE teammate_id = ${teammateId}::uuid AND tool = 'claude-code'`
    await expect(
      resolveHandler(ev({ id: flag!.id, body: { action: 'quarantine', conversation_id: 'sess-big' } }) as never),
    ).rejects.toMatchObject({ statusCode: 422 })
    expect(await t.client`SELECT 1 FROM session_quarantine WHERE teammate_id = ${teammateId}::uuid`).toHaveLength(0)
  })

  it('an audited action under persona override records the real admin as impersonator', async () => {
    await bill('50.00'); await otelSession('sess-x', '450.00'); await otelSession('sess-y', '50.00')
    await detectOverEmission(t.db, WINDOW)
    const [flag] = await t.client<{ id: string }[]>`SELECT id::text AS id FROM over_emission WHERE teammate_id = ${teammateId}::uuid`
    await resolveHandler(ev({ id: flag!.id, body: { action: 'escalate' }, impersonatorOid: REAL_ADMIN_OID }) as never)
    const rows = await t.client<{ actor: string; impersonator: string | null }[]>`
      SELECT actor_teammate_id::text AS actor, impersonator_oid AS impersonator
      FROM audit_event WHERE subject_id = ${flag!.id}::uuid AND event_type = 'over-emission-resolved'`
    expect(rows).toHaveLength(1)
    expect(rows[0]!.actor).toBe(teammateId)
    expect(rows[0]!.impersonator).toBe(REAL_ADMIN_OID)
  })

  it('the same action with no override records impersonator NULL', async () => {
    await bill('50.00'); await otelSession('sess-x', '450.00'); await otelSession('sess-y', '50.00')
    await detectOverEmission(t.db, WINDOW)
    const [flag] = await t.client<{ id: string }[]>`SELECT id::text AS id FROM over_emission WHERE teammate_id = ${teammateId}::uuid`
    await resolveHandler(ev({ id: flag!.id, body: { action: 'accept' } }) as never)
    const rows = await t.client<{ impersonator: string | null }[]>`
      SELECT impersonator_oid AS impersonator FROM audit_event
      WHERE subject_id = ${flag!.id}::uuid AND event_type = 'over-emission-resolved'`
    expect(rows).toHaveLength(1)
    expect(rows[0]!.impersonator).toBeNull()
  })

  async function quarantineViaRoute(conv: string): Promise<string> {
    await bill('50.00'); await otelSession(conv, '450.00'); await otelSession('sess-honest', '50.00')
    await detectOverEmission(t.db, WINDOW)
    const [flag] = await t.client<{ id: string }[]>`SELECT id::text AS id FROM over_emission WHERE teammate_id = ${teammateId}::uuid`
    await resolveHandler(ev({ id: flag!.id, body: { action: 'quarantine', conversation_id: conv } }) as never)
    await t.client`DELETE FROM usage_rollup_refresh WHERE teammate_id = ${teammateId}::uuid`
    return flag!.id
  }
  async function runScheduledWorker(): Promise<void> {
    const worker = getWorker('usage-reconciliation')
    expect(worker).toBeDefined()
    await worker!.run(t.db)
  }

  it('the scheduled sweep LIFTS a quarantine whose conversation later records usage on another day, and escalates the flag', async () => {
    const flagId = await quarantineViaRoute('sess-reuse')
    await otelRecordAt('sess-reuse', '120.00', '2026-06-22T09:00:00.000Z')

    await runScheduledWorker()

    const [sq] = await t.client<{ resolved: boolean; reason: string }[]>`
      SELECT resolved_at IS NOT NULL AS resolved, reason FROM session_quarantine
      WHERE teammate_id = ${teammateId}::uuid AND conversation_id = 'sess-reuse'`
    expect(sq!.reason).toBe('api-uncorroborated')
    expect(sq!.resolved).toBe(true)
    const [flag] = await t.client<{ state: string; conv: string | null; by: string | null }[]>`
      SELECT state, quarantined_conversation_id AS conv, resolved_by::text AS by FROM over_emission WHERE id = ${flagId}::uuid`
    expect(flag!.state).toBe('escalated')
    expect(flag!.conv).toBe('sess-reuse')
    expect(flag!.by).toBeNull()
    expect(await t.client`SELECT 1 FROM usage_rollup_refresh WHERE teammate_id = ${teammateId}::uuid`).toHaveLength(1)
    const audits = await t.client<{ actor: string | null; system: string; payload: { conversation_id: string; previous_state: string } }[]>`
      SELECT actor_teammate_id::text AS actor, actor_system AS system, payload FROM audit_event
      WHERE subject_id = ${flagId}::uuid AND event_type = 'over-emission-quarantine-lifted'`
    expect(audits).toHaveLength(1)
    expect(audits[0]!.actor).toBeNull()
    expect(audits[0]!.system).toBe('usage-reconciliation')
    expect(audits[0]!.payload.conversation_id).toBe('sess-reuse')
    expect(audits[0]!.payload.previous_state).toBe('quarantined')
    await expect(
      resolveHandler(ev({ id: flagId, body: { action: 'quarantine', conversation_id: 'sess-reuse' } }) as never),
    ).rejects.toMatchObject({ statusCode: 409 })

    await t.client`DELETE FROM usage_rollup_refresh WHERE teammate_id = ${teammateId}::uuid`
    await runScheduledWorker()
    expect(await t.client`SELECT 1 FROM audit_event WHERE subject_id = ${flagId}::uuid AND event_type = 'over-emission-quarantine-lifted'`).toHaveLength(1)
    expect(await t.client`SELECT 1 FROM usage_rollup_refresh WHERE teammate_id = ${teammateId}::uuid`).toHaveLength(0)
  })

  it('the sweep also catches a later record under ANOTHER TOOL on the flagged day', async () => {
    const flagId = await quarantineViaRoute('sess-reuse')
    await otelRecordAt('sess-reuse', '30.00', `${DAY}T23:30:00.000Z`, 'copilot-cli')
    await runScheduledWorker()
    const [flag] = await t.client<{ state: string }[]>`SELECT state FROM over_emission WHERE id = ${flagId}::uuid`
    expect(flag!.state).toBe('escalated')
    expect(await t.client`SELECT 1 FROM session_quarantine WHERE teammate_id = ${teammateId}::uuid AND resolved_at IS NULL`).toHaveLength(0)
  })

  it('the sweep leaves a quarantine alone while its conversation stays inside the flag cell', async () => {
    const flagId = await quarantineViaRoute('sess-reuse')
    await otelRecordAt('sess-reuse', '20.00', `${DAY}T23:59:00.000Z`)
    await runScheduledWorker()
    const [flag] = await t.client<{ state: string }[]>`SELECT state FROM over_emission WHERE id = ${flagId}::uuid`
    expect(flag!.state).toBe('quarantined')
    expect(await t.client`SELECT 1 FROM session_quarantine WHERE teammate_id = ${teammateId}::uuid AND resolved_at IS NULL`).toHaveLength(1)
    expect(await t.client`SELECT 1 FROM audit_event WHERE subject_id = ${flagId}::uuid AND event_type = 'over-emission-quarantine-lifted'`).toHaveLength(0)
    expect(await t.client`SELECT 1 FROM usage_rollup_refresh WHERE teammate_id = ${teammateId}::uuid`).toHaveLength(0)
  })
})

describe('escalated flags are a count for the region admins (issue 693)', () => {
  let regionAdmin = ''
  let platformAdmin = ''
  let otherRegionAdmin = ''
  beforeAll(async () => {
    const [other] = await t.db.insert(schema.region).values({ code: 'oe-other', displayName: 'Other' }).returning()
    const [otherOu] = await t.db.insert(schema.orgUnit).values({ regionId: other!.id, path: 'oe_other', code: 'oe-other-bu', displayName: 'Other', unitType: 'bu', isCostOwningUnit: true }).returning()
    const mk = async (email: string, role: string, region: string, unit: string) => {
      const [tm] = await t.db.insert(schema.teammate).values({ entraOid: `oid-${email}`, email, displayName: email, role, regionId: region, orgUnitId: unit } as never).returning()
      return tm!.id
    }
    regionAdmin = await mk('ra@x.test', 'admin', regionId, orgUnitId)
    platformAdmin = await mk('pa@x.test', 'platform-admin', regionId, orgUnitId)
    otherRegionAdmin = await mk('ora@x.test', 'admin', other!.id, otherOu!.id)
  })
  beforeEach(async () => {
    await t.client`DELETE FROM alert_condition WHERE kind = 'over-emission-escalated'`
  })
  async function escalatedFlag(): Promise<string> {
    await bill('50.00'); await otelSession('sess-x', '450.00'); await otelSession('sess-y', '50.00')
    await detectOverEmission(t.db, WINDOW)
    const [flag] = await t.client<{ id: string }[]>`SELECT id::text AS id FROM over_emission WHERE teammate_id = ${teammateId}::uuid`
    await resolveHandler(ev({ id: flag!.id, body: { action: 'escalate' } }) as never)
    return flag!.id
  }
  const conditions = (flagId: string) => t.client<{ open: boolean; region: string | null; teammate: string; facts: Record<string, unknown> }[]>`
    SELECT cleared_at IS NULL AS open, region_id::text AS region, teammate_id::text AS teammate, facts
      FROM alert_condition WHERE kind = 'over-emission-escalated' AND starts_with(subject_key, ${'over-emission:' + flagId + ':'})
     ORDER BY opened_at`
  const flagCount = (who: string, role: 'admin' | 'platform-admin', region: string) =>
    withRlsContext(t.db, { userTeammateId: who, userRole: role === 'admin' ? 'admin' : 'global-finops', userRegionId: region, userOrgPath: 'oe' }, (tx) =>
      countsForViewer(tx),
    ).then((c) => c['admin-usage-flags'] ?? 0)

  it('a developer escalation is one open condition with the facts, counted for the region and platform admins only', async () => {
    const flagId = await escalatedFlag()
    expect(await conditions(flagId)).toHaveLength(0)
    await getWorker('usage-reconciliation')!.run(t.db)

    const rows = await conditions(flagId)
    expect(rows).toHaveLength(1)
    expect(rows[0]!.open).toBe(true)
    expect(rows[0]!.facts).toMatchObject({
      overEmissionId: flagId, teammateId, day: DAY, tool: 'claude-code',
      resolvedOverUsd: 450, currentOverUsd: 450, escalatedBy: 'teammate',
    })
    const href = new URL(String(rows[0]!.facts.href), 'http://x')
    expect(href.pathname).toBe(`/reporting/teammate/${teammateId}`)
    expect(Object.fromEntries(href.searchParams)).toEqual({ src: `region:${regionId}`, from: DAY, to: DAY })

    expect(await flagCount(regionAdmin, 'admin', regionId)).toBe(1)
    expect(await flagCount(platformAdmin, 'platform-admin', regionId)).toBe(1)
    const [other] = await t.client<{ region: string }[]>`SELECT region_id::text AS region FROM org_unit WHERE code = 'oe-other-bu'`
    expect(await flagCount(otherRegionAdmin, 'admin', other!.region)).toBe(0)
    const [n] = await t.client<{ n: string }[]>`SELECT COUNT(*)::text AS n FROM inbox_item WHERE category = 'over-emission-escalated' AND related_entity_id = ${flagId}::uuid`
    expect(n!.n).toBe('0')
  })

  it('keeps the excess the flag was escalated on beside the current one', async () => {
    const flagId = await escalatedFlag()
    await t.client`UPDATE actual_spend SET cost_usd = 500 WHERE teammate_id = ${teammateId}::uuid`
    await detectOverEmission(t.db, WINDOW)
    await getWorker('usage-reconciliation')!.run(t.db)
    const facts = (await conditions(flagId))[0]!.facts
    expect(facts).toMatchObject({ resolvedOverUsd: 450, currentOverUsd: 0 })
    expect(typeof facts.computedAt).toBe('string')
    expect(facts).not.toHaveProperty('otelUsd')
    expect(facts).not.toHaveProperty('apiUsd')
  })

  it('counts in the region stamped on the flag, not the teammate\'s current region', async () => {
    const flagId = await escalatedFlag()
    const [other] = await t.client<{ region: string }[]>`SELECT region_id::text AS region FROM org_unit WHERE code = 'oe-other-bu'`
    await t.client`UPDATE over_emission SET region_id = ${other!.region}::uuid WHERE id = ${flagId}::uuid`
    try {
      await getWorker('usage-reconciliation')!.run(t.db)
      expect((await conditions(flagId))[0]!.region).toBe(other!.region)
      expect(await flagCount(otherRegionAdmin, 'admin', other!.region)).toBe(1)
      expect(await flagCount(regionAdmin, 'admin', regionId)).toBe(0)
    } finally {
      await t.client`UPDATE over_emission SET region_id = ${regionId}::uuid WHERE id = ${flagId}::uuid`
    }
  })

  it('stays with the region it was raised in when the teammate moves, and the flag is not re-stamped', async () => {
    const flagId = await escalatedFlag()
    const [other] = await t.client<{ region: string; unit: string }[]>`
      SELECT region_id::text AS region, id::text AS unit FROM org_unit WHERE code = 'oe-other-bu'`
    await t.client`UPDATE teammate SET region_id = ${other!.region}::uuid, org_unit_id = ${other!.unit}::uuid WHERE id = ${teammateId}::uuid`
    try {
      await getWorker('usage-reconciliation')!.run(t.db)
      expect((await conditions(flagId))[0]!.region).toBe(regionId)
      expect(await flagCount(regionAdmin, 'admin', regionId)).toBe(1)
      expect(await flagCount(otherRegionAdmin, 'admin', other!.region)).toBe(0)
      const [stamp] = await t.client<{ region_id: string }[]>`SELECT region_id::text AS region_id FROM over_emission WHERE id = ${flagId}::uuid`
      expect(stamp!.region_id).toBe(regionId)
    } finally {
      await t.client`UPDATE teammate SET region_id = ${regionId}::uuid, org_unit_id = ${orgUnitId}::uuid WHERE id = ${teammateId}::uuid`
    }
  })

  it('one episode per escalation; re-opened it clears, escalated again it is a new episode', async () => {
    const flagId = await escalatedFlag()
    await getWorker('usage-reconciliation')!.run(t.db)
    await getWorker('usage-reconciliation')!.run(t.db)
    expect((await conditions(flagId)).map((r) => r.open)).toEqual([true])

    await t.client`UPDATE over_emission SET state = 'open' WHERE id = ${flagId}::uuid`
    await getWorker('usage-reconciliation')!.run(t.db)
    expect((await conditions(flagId)).map((r) => r.open)).toEqual([false])

    await resolveHandler(ev({ id: flagId, body: { action: 'escalate' } }) as never)
    await getWorker('usage-reconciliation')!.run(t.db)
    expect((await conditions(flagId)).map((r) => r.open)).toEqual([false, true])
  })

  function adminEv(who: string, opts: { method: 'GET' | 'POST'; url: string; params?: Record<string, string>; body?: unknown }) {
    const headers: Record<string, string> = { host: 'localhost:3450', origin: 'http://localhost:3450', 'content-type': 'application/json' }
    const e = {
      method: opts.method, path: opts.url, context: { params: opts.params ?? {} },
      node: {
        req: { method: opts.method, url: opts.url, body: opts.body, socket: { remoteAddress: '127.0.0.1' }, get headers() { return headers } },
        res: {
          _headers: {} as Record<string, string | string[]>, statusCode: 200,
          getHeader(n: string) { return this._headers[n.toLowerCase()] }, setHeader(n: string, v: string | string[]) { this._headers[n.toLowerCase()] = v },
          removeHeader(n: string) { this._headers[n.toLowerCase()] = '' }, appendHeader(n: string, v: string | string[]) { this._headers[n.toLowerCase()] = v },
          get headersSent() { return false },
        },
      },
    }
    injectTestSession(e as unknown as Parameters<typeof injectTestSession>[0], {
      teammateId: who, email: `${who}@x.test`, displayName: 'Admin', role: who === platformAdmin ? 'platform-admin' : 'admin', regionId, orgPath: 'oe',
    } as Session)
    return e
  }
  const listAs = async (who: string) =>
    ((await inboxListHandler(adminEv(who, { method: 'GET', url: '/api/v1/me/inbox?category=over-emission-escalated' }) as never)) as {
      items: { id: string; category: string }[]
    }).items

  it('the inbox list route still serves the Over-emission filter the inbox page sends (was a 400), now empty', async () => {
    await escalatedFlag()
    await getWorker('usage-reconciliation')!.run(t.db)
    expect(await listAs(regionAdmin)).toEqual([])
  })

  it('a sweep escalation is marked as the system\'s, not the developer\'s', async () => {
    await bill('50.00'); await otelSession('sess-reuse', '450.00'); await otelSession('sess-honest', '50.00')
    await detectOverEmission(t.db, WINDOW)
    const [flag] = await t.client<{ id: string }[]>`SELECT id::text AS id FROM over_emission WHERE teammate_id = ${teammateId}::uuid`
    await resolveHandler(ev({ id: flag!.id, body: { action: 'quarantine', conversation_id: 'sess-reuse' } }) as never)
    await otelRecordAt('sess-reuse', '120.00', '2026-06-22T09:00:00.000Z')
    await getWorker('usage-reconciliation')!.run(t.db)
    const rows = await conditions(flag!.id)
    expect(rows).toHaveLength(1)
    expect(rows[0]!.facts.escalatedBy).toBe('system')
  })

  it('every escalated flag counts, with no per-run cap, and the menu counts people, not flags', async () => {
    const flagId = await escalatedFlag()
    const [dev2] = await t.db.insert(schema.teammate).values({ entraOid: 'oid-oe-two', email: 'two@x.test', regionId, orgUnitId }).returning()
    const more = await t.client<{ id: string }[]>`
      INSERT INTO over_emission (teammate_id, region_id, day, tool, otel_usd, api_usd, over_usd, state, resolved_at)
      SELECT ${dev2!.id}::uuid, ${regionId}::uuid, ('2026-01-01'::date + g), 'claude-code', 10, 0, 10, 'escalated', now() - interval '30 days'
      FROM generate_series(1, 3) g
      RETURNING id::text AS id`
    try {
      const out = await notifyEscalatedOverEmission(t.db as never)
      expect(out.notified).toBe(4)
      expect(out.items).toBe(0)
      expect((await conditions(flagId))[0]!.open).toBe(true)
      expect(await flagCount(regionAdmin, 'admin', regionId)).toBe(2)
    } finally {
      await t.client`DELETE FROM alert_condition WHERE kind = 'over-emission-escalated'`
      await t.client`DELETE FROM over_emission WHERE id IN ${t.client(more.map((s) => s.id))}`
    }
  })

  it('accepting raises nothing', async () => {
    await bill('50.00'); await otelSession('sess-x', '450.00'); await otelSession('sess-y', '50.00')
    await detectOverEmission(t.db, WINDOW)
    const [flag] = await t.client<{ id: string }[]>`SELECT id::text AS id FROM over_emission WHERE teammate_id = ${teammateId}::uuid`
    await resolveHandler(ev({ id: flag!.id, body: { action: 'accept' } }) as never)
    await getWorker('usage-reconciliation')!.run(t.db)
    expect(await conditions(flag!.id)).toHaveLength(0)
  })
})

describe('an admin decides an escalated flag on Admin, Usage flags (issue 693 step 4)', () => {
  let admin = ''
  let otherAdmin = ''
  let otherRegion = ''
  let otherUnit = ''
  const adminSession = (): Session =>
    ({ teammateId: admin, email: 'dec-ra@x.test', displayName: 'Dee Admin', role: 'admin', regionId, orgPath: 'oe', issuedAt: '2026-11-18T00:00:00Z' }) as Session
  const otherAdminSession = (): Session =>
    ({ teammateId: otherAdmin, email: 'dec-ora@x.test', displayName: 'Other Admin', role: 'admin', regionId: otherRegion, orgPath: 'oe_dec', issuedAt: '2026-11-18T00:00:00Z' }) as Session
  const count = (who: string, region: string) =>
    withRlsContext(t.db, { userTeammateId: who, userRole: 'admin', userRegionId: region, userOrgPath: 'oe' }, (tx) => countsForViewer(tx)).then(
      (c) => c['admin-usage-flags'] ?? 0,
    )
  beforeAll(async () => {
    const [r] = await t.db.insert(schema.region).values({ code: 'oe-dec', displayName: 'Dec' }).returning()
    otherRegion = r!.id
    const [ou] = await t.db.insert(schema.orgUnit).values({ regionId: otherRegion, path: 'oe_dec', code: 'oe-dec-bu', displayName: 'Dec', unitType: 'bu', isCostOwningUnit: true }).returning()
    otherUnit = ou!.id
    const [a] = await t.db.insert(schema.teammate).values({ entraOid: 'oid-dec-ra', email: 'dec-ra@x.test', displayName: 'Dee Admin', role: 'admin', regionId, orgUnitId }).returning()
    admin = a!.id
    const [o] = await t.db.insert(schema.teammate).values({ entraOid: 'oid-dec-ora', email: 'dec-ora@x.test', displayName: 'Other Admin', role: 'admin', regionId: otherRegion, orgUnitId: otherUnit }).returning()
    otherAdmin = o!.id
  })
  beforeEach(async () => {
    await t.client`DELETE FROM alert_condition WHERE kind = 'over-emission-escalated'`
  })
  async function escalated(): Promise<string> {
    await bill('50.00'); await otelSession('sess-x', '450.00'); await otelSession('sess-y', '50.00')
    await detectOverEmission(t.db, WINDOW)
    const [flag] = await t.client<{ id: string }[]>`SELECT id::text AS id FROM over_emission WHERE teammate_id = ${teammateId}::uuid`
    await resolveHandler(ev({ id: flag!.id, body: { action: 'escalate' } }) as never)
    await getWorker('usage-reconciliation')!.run(t.db)
    return flag!.id
  }
  const decide = (id: string, body: unknown, session = adminSession()) =>
    adminResolve(routeEvent({ method: 'POST', session, params: { id }, body }) as never) as Promise<{ state: string }>

  it('lists the flag grouped by person with the sessions of its day, for its region only', async () => {
    const id = await escalated()
    const page = (await adminFlagsGet(routeEvent({ method: 'GET', session: adminSession(), query: { limit: '25' } }) as never)) as {
      rows: { teammate_id: string; flags: { id: string; escalated_by: string; sessions: { conversation_id: string }[] }[] }[]
      people: { total: number; matched: number; nextCursor: string | null }
    }
    expect(page.people).toMatchObject({ total: 1, matched: 1, nextCursor: null })
    expect(page.rows[0]!.teammate_id).toBe(teammateId)
    expect(page.rows[0]!.flags.map((f) => f.id)).toEqual([id])
    expect(page.rows[0]!.flags[0]!.escalated_by).toBe('teammate')
    expect(page.rows[0]!.flags[0]!.sessions.map((s) => s.conversation_id).sort()).toEqual(['sess-x', 'sess-y'])
    const other = (await adminFlagsGet(routeEvent({ method: 'GET', session: otherAdminSession() }) as never)) as { rows: unknown[] }
    expect(other.rows).toEqual([])
    const none = (await adminFlagsGet(routeEvent({ method: 'GET', session: adminSession(), query: { q: 'nobody-by-this-name' } }) as never)) as {
      rows: unknown[]; people: { total: number; matched: number; totalUsd: number }
    }
    expect(none.rows).toEqual([])
    expect(none.people).toMatchObject({ total: 1, matched: 0, totalUsd: 450 })
  })

  it('"It\'s all correct": accepted by the admin, the escalation kept, the count cleared at once, audited, and shown to the person', async () => {
    const id = await escalated()
    expect(await count(admin, regionId)).toBe(1)
    expect(await decide(id, { action: 'accept' })).toEqual({ id, state: 'accepted' })
    const [row] = await t.client<{ state: string; resolved_by: string | null; admin_decided_by: string | null; admin_decided_at: string | null }[]>`
      SELECT state, resolved_by::text AS resolved_by, admin_decided_by::text AS admin_decided_by, admin_decided_at::text AS admin_decided_at
        FROM over_emission WHERE id = ${id}::uuid`
    expect(row).toMatchObject({ state: 'accepted', resolved_by: teammateId, admin_decided_by: admin })
    expect(row!.admin_decided_at).not.toBeNull()
    expect(await count(admin, regionId)).toBe(0)
    const audits = await t.client`SELECT 1 FROM audit_event WHERE event_type = 'over-emission-admin-decided' AND subject_id = ${id}::uuid`
    expect(audits.length).toBe(1)
    const mine = (await overGet(ev({}) as never)) as { handed_on: { id: string; status: string; decided_by: string | null }[] }
    expect(mine.handed_on).toEqual([expect.objectContaining({ id, status: 'accepted', decided_by: 'Dee Admin' })])
  })

  it('"Flag as wrong": one session inside the flag is excluded; one that strays outside it is refused', async () => {
    const id = await escalated()
    await otelRecordAt('sess-x', '5.00', '2026-06-21T09:00:00.000Z')
    await expect(decide(id, { action: 'quarantine', conversation_id: 'sess-x' })).rejects.toMatchObject({ statusCode: 422 })
    expect(await decide(id, { action: 'quarantine', conversation_id: 'sess-y' })).toEqual({ id, state: 'quarantined' })
    const [sq] = await t.client<{ reason: string }[]>`
      SELECT reason FROM session_quarantine WHERE teammate_id = ${teammateId}::uuid AND conversation_id = 'sess-y'`
    expect(sq!.reason).toBe('api-uncorroborated')
    const mine = (await overGet(ev({}) as never)) as { handed_on: { id: string; status: string }[] }
    expect(mine.handed_on[0]).toMatchObject({ id, status: 'flagged-wrong' })
  })

  it('a flag waiting for an admin shows as waiting to the person; one not escalated is 409; another region\'s admin gets 404', async () => {
    const id = await escalated()
    const mine = (await overGet(ev({}) as never)) as { handed_on: { id: string; status: string; decided_by: string | null }[] }
    expect(mine.handed_on).toEqual([expect.objectContaining({ id, status: 'waiting', decided_by: null })])
    await expect(decide(id, { action: 'accept' }, otherAdminSession())).rejects.toMatchObject({ statusCode: 404 })
    await decide(id, { action: 'accept' })
    await expect(decide(id, { action: 'accept' })).rejects.toMatchObject({ statusCode: 409 })
  })

  it('a person who moved region: the admin of the flag\'s region still sees, opens and decides it, sessions and all', async () => {
    const id = await escalated()
    await t.client`UPDATE teammate SET region_id = ${otherRegion}::uuid, org_unit_id = ${otherUnit}::uuid WHERE id = ${teammateId}::uuid`
    try {
      await getWorker('usage-reconciliation')!.run(t.db)
      expect(await count(admin, regionId)).toBe(1)
      expect(await count(otherAdmin, otherRegion)).toBe(0)
      const page = (await adminFlagsGet(routeEvent({ method: 'GET', session: adminSession() }) as never)) as {
        rows: { teammate_id: string; flags: { region: string | null; sessions: { conversation_id: string }[] }[] }[]
      }
      expect(page.rows.map((r) => r.teammate_id)).toEqual([teammateId])
      expect(page.rows[0]!.flags[0]!.region).toBe('OE')
      expect(page.rows[0]!.flags[0]!.sessions.map((s) => s.conversation_id).sort()).toEqual(['sess-x', 'sess-y'])
      expect(await decide(id, { action: 'quarantine', conversation_id: 'sess-y' })).toEqual({ id, state: 'quarantined' })
    } finally {
      await t.client`UPDATE teammate SET region_id = ${regionId}::uuid, org_unit_id = ${orgUnitId}::uuid WHERE id = ${teammateId}::uuid`
    }
  })
})
