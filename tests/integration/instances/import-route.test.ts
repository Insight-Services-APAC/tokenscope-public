// @vitest-environment node
import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import { createHash, randomUUID } from 'node:crypto'
import { startTestDb, stopTestDb, type TestDb } from '../helpers/db'
import * as schema from '../../../drizzle/schema'
import { resetHmacKeyForTests } from '../../../server/auth/hmac'
import { issueEmitCredential } from '../../../server/auth/emit-credential'
import postImport from '../../../server/api/v1/instances/[instanceId]/import.post'
import getImport from '../../../server/api/v1/instances/[instanceId]/import.get'
import { IMPORT_MAX_RECORDS } from '../../../server/usage/instance-import'

let t: TestDb
let regionId: string
let ouId: string
let aliceId: string
let bobId: string
let memberProjectId: string

const SETUP = '2026-12-15T10:00:00.000Z'
const HASH_MEMBER = createHash('sha256').update('IMP-MEMBER').digest('hex')
const HASH_OTHER = createHash('sha256').update('IMP-OTHER').digest('hex')
const HASH_UNKNOWN = createHash('sha256').update('IMP-UNKNOWN').digest('hex')

beforeAll(async () => {
  t = await startTestDb()
  process.env.DATABASE_URL = t.url
  process.env.NUXT_HMAC_SESSION_KEY = 'imp-test-key-padded-well-beyond-thirty-two-chars'
  process.env.NUXT_SESSION_SECRET = 'imp-test-secret-padded-to-thirty-two-chars!!'
  resetHmacKeyForTests()

  const [r] = await t.db.insert(schema.region).values({ code: 'imp-r', displayName: 'IMP R' }).returning()
  regionId = r!.id
  const [o] = await t.db
    .insert(schema.orgUnit)
    .values({ regionId, path: 'imp.svc', code: 'imp-svc', displayName: 'Svc', unitType: 'bu' })
    .returning()
  ouId = o!.id
  const mk = async (oid: string) => {
    const [tm] = await t.db
      .insert(schema.teammate)
      .values({ entraOid: oid, email: `${oid}@x.test`, role: 'developer', regionId, orgUnitId: ouId })
      .returning()
    return tm!.id
  }
  aliceId = await mk('oid-imp-alice')
  bobId = await mk('oid-imp-bob')
  const mkProject = async (code: string, codeHash: string) => {
    const [p] = await t.db
      .insert(schema.project)
      .values({ code, codeHash, displayName: code, type: 'billable', regionId, costOwningUnitId: ouId })
      .returning()
    return p!.id
  }
  memberProjectId = await mkProject('IMP-MEMBER', HASH_MEMBER)
  await mkProject('IMP-OTHER', HASH_OTHER)
  await t.db.insert(schema.projectAssignment).values({ projectId: memberProjectId, teammateId: aliceId, effective: '[2020-01-01T00:00:00+00,)' })
}, 120_000)

afterAll(async () => {
  await stopTestDb(t)
}, 30_000)

async function enrolInstance(teammateId: string, opts: { tool?: string; ended?: boolean } = {}): Promise<string> {
  const instanceId = randomUUID()
  await t.client.unsafe(`
    INSERT INTO instance_attestation (instance_id, principal_oid, principal_email, teammate_id, tool, ts_start, ts_actual_end, region_id, org_unit_id, attestation_state)
    VALUES ('${instanceId}','oid-imp','imp@x.test','${teammateId}','${opts.tool ?? 'claude-code'}','${SETUP}',${opts.ended ? 'NOW()' : 'NULL'},'${regionId}','${ouId}','unassigned')`)
  return instanceId
}

async function tokenFor(teammateId: string): Promise<string> {
  const cred = await issueEmitCredential(t.db as never, teammateId)
  return cred.tokens.access_token
}

function event(instanceId: string, token: string, body: unknown) {
  return {
    method: 'POST',
    path: '/x',
    context: { params: { instanceId } },
    node: {
      req: { method: 'POST', url: '/x', body, headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' } },
      res: {
        _headers: {} as Record<string, string | string[]>,
        statusCode: 200,
        getHeader(n: string) { return this._headers[n.toLowerCase()] },
        setHeader(n: string, v: string | string[]) { this._headers[n.toLowerCase()] = v },
        removeHeader(n: string) { this._headers[n.toLowerCase()] = '' },
        appendHeader(n: string, v: string | string[]) { this._headers[n.toLowerCase()] = v },
        get headersSent() { return false },
      },
    },
  }
}

async function post(instanceId: string, token: string, body: unknown) {
  try {
    const result = await (postImport as unknown as (e: unknown) => Promise<Record<string, unknown>>)(event(instanceId, token, body))
    return { status: 200, body: result }
  } catch (e) {
    const err = e as { statusCode?: number; statusMessage?: string }
    return { status: err.statusCode, statusMessage: err.statusMessage }
  }
}

let seq = 0
function rec(ts: string, over: Record<string, unknown> = {}) {
  seq += 1
  return {
    session_id: `imp-session-${seq}`,
    request_id: `req_imp_${seq}`,
    ts,
    model: 'claude-sonnet-4-6',
    input_tokens: 1000,
    output_tokens: 2000,
    cache_read_tokens: 3000,
    cache_creation_tokens: 0,
    ...over,
  }
}

const batch = (records: unknown[], over: Record<string, unknown> = {}) => ({ import_id: randomUUID(), final: false, records, ...over })

describe('POST /instances/:id/import', () => {
  it('lands in-window records the way the joiner would, marked backfilled and imported', async () => {
    const instanceId = await enrolInstance(aliceId)
    const token = await tokenFor(aliceId)
    const r = rec('2026-12-10T08:00:00.000Z')
    const res = await post(instanceId, token, batch([r]))
    expect(res.status).toBe(200)
    expect(res.body).toMatchObject({ records_received: 1, records_new_rows: 3, refused_out_of_window: 0, refused_invalid: 0 })
    expect(Number(res.body!.usd_imported)).toBeGreaterThan(0)
    const rows = await t.client.unsafe(
      `SELECT token_type, tool, fidelity_tier, cost_basis, claude_session_id, metadata, teammate_id::text AS teammate_id, project_id
         FROM attribution_record WHERE instance_id = '${instanceId}' ORDER BY token_type`,
    )
    expect(rows.map((x) => x.token_type)).toEqual(['cache-read', 'input', 'output'])
    for (const row of rows) {
      expect(row).toMatchObject({ tool: 'claude-code', fidelity_tier: 'tier-2', cost_basis: 'telemetry-only', claude_session_id: r.session_id, teammate_id: aliceId, project_id: null })
      expect(row.metadata).toMatchObject({ backfill: true, import: true })
    }
    const [mark] = await t.client.unsafe(`SELECT joiner_reread_from FROM instance_attestation WHERE instance_id = '${instanceId}'`)
    expect(mark!.joiner_reread_from).toBeNull()
    const audit = await t.client.unsafe(`SELECT payload FROM audit_event WHERE event_type = 'usage-imported' AND subject_id = '${instanceId}'`)
    expect(audit).toHaveLength(1)
    expect(audit[0]!.payload).toMatchObject({ rows_new: 3, accepted: 1, window_from: '2026-11-14T00:00:00.000Z', window_to: '2026-12-15T10:00:00.000Z' })
  })

  it('refuses records outside the 31 days before setup, setup itself included, and counts them', async () => {
    const instanceId = await enrolInstance(aliceId)
    const token = await tokenFor(aliceId)
    const res = await post(instanceId, token, batch([
      rec('2026-11-13T23:59:59.000Z'),
      rec('2026-11-14T00:00:00.000Z'),
      rec('2026-12-15T09:59:59.000Z'),
      rec('2026-12-15T10:00:00.000Z'),
      rec('2026-12-30T10:00:00.000Z'),
      { nonsense: true },
    ]))
    expect(res.body).toMatchObject({ refused_out_of_window: 3, refused_invalid: 1, records_new_rows: 6 })
    const days = await t.client.unsafe(`SELECT DISTINCT ts_event::text AS ts FROM attribution_record WHERE instance_id = '${instanceId}' ORDER BY 1`)
    expect(days).toHaveLength(2)
  })

  it('prices the one-hour part of a cache write at 1.6 times, never more than the whole write, and keeps the tokens', async () => {
    const instanceId = await enrolInstance(aliceId)
    const write = (oneHour?: number) => rec('2026-12-05T08:00:00.000Z', {
      cache_creation_tokens: 1_000_000, ...(oneHour === undefined ? {} : { cache_creation_1h_tokens: oneHour }),
    })
    const records = [write(), write(1_000_000), write(500_000), write(5_000_000)]
    const res = await post(instanceId, await tokenFor(aliceId), batch(records))
    expect(res.body).toMatchObject({ refused_invalid: 0, records_new_rows: 16 })
    const rows = await t.client.unsafe(
      `SELECT source_run_id AS run, tokens::int AS tokens, cost_usd::float8 AS usd FROM attribution_record
        WHERE instance_id = '${instanceId}' AND token_type = 'cache-write'`,
    )
    const [plain, full, half, over] = records.map((r) => rows.find((x) => x.run === r.request_id)!)
    expect(rows.map((x) => x.tokens)).toEqual([1_000_000, 1_000_000, 1_000_000, 1_000_000])
    expect(plain!.usd).toBeGreaterThan(0)
    expect([full, half, over].map((x) => Number((x!.usd / plain!.usd).toFixed(6)))).toEqual([1.6, 1.3, 1.6])
  })

  it('writes nothing twice: the same records posted again are all duplicates', async () => {
    const instanceId = await enrolInstance(aliceId)
    const token = await tokenFor(aliceId)
    const records = [rec('2026-12-01T08:00:00.000Z'), rec('2026-12-02T08:00:00.000Z')]
    const importId = randomUUID()
    const first = await post(instanceId, token, batch(records, { import_id: importId }))
    const second = await post(instanceId, token, batch(records, { import_id: importId }))
    expect(first.body).toMatchObject({ records_new_rows: 6, rows_duplicate: 0 })
    expect(second.body).toMatchObject({ records_new_rows: 0, rows_duplicate: 6, usd_imported: '0.000000' })
    const [n] = await t.client.unsafe(`SELECT count(*)::int AS n FROM attribution_record WHERE instance_id = '${instanceId}'`)
    expect(n!.n).toBe(6)
  })

  it('dedups against a row already stored for the same request, also under an earlier enrolment of the device', async () => {
    const earlier = await enrolInstance(aliceId)
    const instanceId = await enrolInstance(aliceId)
    const token = await tokenFor(aliceId)
    const r = rec('2026-12-14T08:00:00.000Z', { cache_read_tokens: 0, input_tokens: 0 })
    const [rc] = await t.db.select({ id: schema.rateCard.id, version: schema.rateCard.version }).from(schema.rateCard).limit(1)
    await t.db.insert(schema.attributionRecord).values({
      instanceId: earlier, claudeSessionId: r.session_id, teammateId: aliceId, projectId: null, regionId, orgUnitId: ouId,
      costOwningUnitId: null, tool: 'claude-code', model: r.model, tokenType: 'output', tokens: 2000n, costUsd: '1.00',
      rateCardId: rc!.id, rateCardVersion: rc!.version, fidelityTier: 'tier-1', costBasis: 'estimated',
      tsEvent: new Date(r.ts), sourceRunId: r.request_id,
    } as never)
    const res = await post(instanceId, token, batch([r]))
    expect(res.body).toMatchObject({ records_new_rows: 0, rows_duplicate: 1 })
  })

  it('stores a request once even when the transcript time differs from the live event time', async () => {
    const instanceId = await enrolInstance(aliceId)
    const token = await tokenFor(aliceId)
    const live = rec('2026-12-14T08:00:00.000Z', { input_tokens: 0, cache_read_tokens: 0 })
    expect((await post(instanceId, token, batch([live]))).body).toMatchObject({ records_new_rows: 1 })
    const again = await post(instanceId, token, batch([{ ...live, ts: '2026-12-14T08:00:02.500Z' }]))
    expect(again.body).toMatchObject({ records_new_rows: 0, rows_duplicate: 1 })
  })

  it('reports the window and whether an import ran, to its owner only', async () => {
    const instanceId = await enrolInstance(aliceId)
    const token = await tokenFor(aliceId)
    const status = async (tok: string) => {
      try {
        return { status: 200, body: await (getImport as unknown as (e: unknown) => Promise<Record<string, unknown>>)({ ...event(instanceId, tok, undefined), method: 'GET' }) }
      } catch (e) {
        return { status: (e as { statusCode?: number }).statusCode }
      }
    }
    expect((await status(token)).body).toMatchObject({ tool: 'claude-code', started: false, complete: false, window: { from: '2026-11-14T00:00:00.000Z', to: '2026-12-15T10:00:00.000Z' } })
    await post(instanceId, token, batch([rec('2026-12-01T08:00:00.000Z')], { final: true }))
    expect((await status(token)).body).toMatchObject({ started: true, complete: true, rows_new: 3 })
    expect([401, 403, 404]).toContain((await status(await tokenFor(bobId))).status)
  })

  it('imports once per instance: a completed import refuses another, an unfinished one resumes', async () => {
    const instanceId = await enrolInstance(aliceId)
    const other = await enrolInstance(aliceId)
    const token = await tokenFor(aliceId)
    const importId = randomUUID()
    expect((await post(instanceId, token, batch([rec('2026-12-01T08:00:00.000Z')], { import_id: importId }))).status).toBe(200)
    expect((await post(instanceId, token, batch([rec('2026-12-02T08:00:00.000Z')], { import_id: importId, final: true }))).body).toMatchObject({ complete: true })
    const again = await post(instanceId, token, batch([rec('2026-12-03T08:00:00.000Z')]))
    expect(again.status).toBe(409)
    const [n] = await t.client.unsafe(`SELECT count(*)::int AS n FROM attribution_record WHERE instance_id = '${instanceId}'`)
    expect(n!.n).toBe(6)
    const state = await t.client.unsafe(`SELECT batches, rows_new, completed_at IS NOT NULL AS done FROM instance_usage_import WHERE instance_id = '${instanceId}'`)
    expect(state).toEqual([{ batches: 2, rows_new: 6, done: true }])
    expect((await post(other, token, batch([rec('2026-12-03T08:00:00.000Z')]))).status).toBe(200)
  })

  it("refuses another person's credential on this instance, and an ended or non-Claude instance", async () => {
    const instanceId = await enrolInstance(aliceId)
    const bobToken = await tokenFor(bobId)
    const res = await post(instanceId, bobToken, batch([rec('2026-12-01T08:00:00.000Z')]))
    expect([401, 403, 404]).toContain(res.status)
    const [n] = await t.client.unsafe(`SELECT count(*)::int AS n FROM attribution_record WHERE instance_id = '${instanceId}'`)
    expect(n!.n).toBe(0)
    const aliceToken = await tokenFor(aliceId)
    expect((await post(await enrolInstance(aliceId, { ended: true }), aliceToken, batch([rec('2026-12-01T08:00:00.000Z')]))).status).toBe(401)
    expect((await post(await enrolInstance(aliceId, { tool: 'copilot-cli' }), aliceToken, batch([rec('2026-12-01T08:00:00.000Z')]))).status).toBe(400)
  })

  it('applies the folder binding by the rules live attribution uses: member placed, non-member and unknown untagged', async () => {
    const instanceId = await enrolInstance(aliceId)
    const token = await tokenFor(aliceId)
    const mine = rec('2026-12-05T08:00:00.000Z', { project_code_hash: HASH_MEMBER })
    const notMine = rec('2026-12-05T09:00:00.000Z', { project_code_hash: HASH_OTHER })
    const unknown = rec('2026-12-05T10:00:00.000Z', { project_code_hash: HASH_UNKNOWN })
    const unbound = rec('2026-12-05T11:00:00.000Z')
    const res = await post(instanceId, token, batch([mine, notMine, unknown, unbound]))
    expect(res.body).toMatchObject({ records_new_rows: 12, rows_in_project: 3, rows_untagged: 9 })
    const placed = await t.client.unsafe(
      `SELECT claude_session_id, project_id::text AS project_id, project_basis FROM attribution_record WHERE instance_id = '${instanceId}' GROUP BY 1,2,3`,
    )
    const by = Object.fromEntries(placed.map((x) => [x.claude_session_id, x]))
    expect(by[mine.session_id]).toMatchObject({ project_id: memberProjectId, project_basis: 'repo-claim' })
    expect(by[notMine.session_id]).toMatchObject({ project_id: null })
    expect(by[unknown.session_id]).toMatchObject({ project_id: null })
    expect(by[unbound.session_id]).toMatchObject({ project_id: null })
  })

  it('asks for the rest-of-day recompute over the days it touched', async () => {
    const instanceId = await enrolInstance(bobId)
    const token = await tokenFor(bobId)
    await t.client.unsafe(`DELETE FROM unaccounted_recompute_request WHERE teammate_id = '${bobId}'`)
    await post(instanceId, token, batch([rec('2026-12-03T08:00:00.000Z'), rec('2026-12-07T08:00:00.000Z')], { final: true }))
    const q = await t.client.unsafe(`SELECT first_day::text AS first_day, last_day::text AS last_day FROM unaccounted_recompute_request WHERE teammate_id = '${bobId}'`)
    expect(q).toEqual([{ first_day: '2026-12-03', last_day: '2026-12-07' }])
  })

  it('asks for the recompute again when a retried batch is all duplicates', async () => {
    const instanceId = await enrolInstance(bobId)
    const token = await tokenFor(bobId)
    const records = [rec('2026-12-04T08:00:00.000Z')]
    const importId = randomUUID()
    await post(instanceId, token, batch(records, { import_id: importId }))
    await t.client.unsafe(`DELETE FROM unaccounted_recompute_request WHERE teammate_id = '${bobId}'`)
    expect((await post(instanceId, token, batch(records, { import_id: importId }))).body).toMatchObject({ records_new_rows: 0 })
    const q = await t.client.unsafe(`SELECT first_day::text AS first_day, last_day::text AS last_day FROM unaccounted_recompute_request WHERE teammate_id = '${bobId}'`)
    expect(q).toEqual([{ first_day: '2026-12-04', last_day: '2026-12-04' }])
  })

  it('400s a malformed body and a batch over the size limit', async () => {
    const instanceId = await enrolInstance(aliceId)
    const token = await tokenFor(aliceId)
    expect((await post(instanceId, token, { records: [] })).status).toBe(400)
    expect((await post(instanceId, token, batch(Array.from({ length: IMPORT_MAX_RECORDS + 1 }, () => ({}))))).status).toBe(400)
  })
})
