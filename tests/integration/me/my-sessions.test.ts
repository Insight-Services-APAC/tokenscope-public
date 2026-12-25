// @vitest-environment node
import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import { randomUUID } from 'node:crypto'
import { startTestDb, stopTestDb, type TestDb } from '../helpers/db'
import { routeEvent } from '../helpers/route-event'
import { rebuildUsageRollup } from '../helpers/usage-rollup'
import { REFRESH_DAYS } from '../../../server/workers/usage-rollup'
import * as schema from '../../../drizzle/schema'
import type { Session } from '../../../server/utils/auth'
import type { SessionDetail } from '../../../shared/schemas/usage'
import listHandler from '../../../server/api/v1/me/sessions/index.get'
import changeHandler from '../../../server/api/v1/me/sessions/changes/index.post'
import assignHandler from '../../../server/api/v1/me/sessions/[sid]/assign.post'
import undoHandler from '../../../server/api/v1/me/sessions/changes/undo.post'
import { capped, SORT_GROUPS_MAX } from '../../../server/usage/my-sort'
import alertCountsHandler from '../../../server/api/v1/me/alert-counts.get'
import detailHandler from '../../../server/api/v1/me/sessions/[sid]/index.get'
import sortHandler from '../../../server/api/v1/me/sort.get'
import { WORKLIST_LIST_LIMIT } from '../../../shared/schemas/worklist'
import type { MySessionsResponse, MySortResponse, SessionChangesResponse, SessionRef, SortGroup } from '../../../shared/schemas/my-month'

let t: TestDb
let me = ''
let other = ''
let regionId = ''
let ouId = ''
let projMine = ''
let projTheirs = ''
let reviewDay = ''

const MONTH = '2026-11'
const SPANS = '2a111111-2222-4333-8444-555566667701'
const TAGGED = '2a111111-2222-4333-8444-555566667702'
const BARE = '2a111111-2222-4333-8444-555566667703'
const QUARANTINED = '2a111111-2222-4333-8444-555566667704'
const FOREIGN = '2a111111-2222-4333-8444-555566667705'
const WILD = '2a111111-2222-4333-8444-555566667706'

const session = (): Session => ({
  teammateId: me, email: 'ms-me@x.test', displayName: 'Me', role: 'developer', regionId, orgPath: 'ms.svc',
})

const CHAT = 'lane:2026-11-21:claude-ai'

const list = (query: Record<string, string> = {}): Promise<MySessionsResponse> =>
  listHandler(routeEvent({ method: 'GET', session: session(), query: { month: MONTH, ...query } })) as Promise<MySessionsResponse>

const row = (r: MySessionsResponse, id: string) => r.rows.find((x) => x.id === id)

interface Seed {
  conv: string
  at: string
  usd: string
  teammateId?: string
  projectId?: string | null
  basis?: string | null
  activity?: string | null
  model?: string
}

const instances = new Map<string, string>()

async function seed(s: Seed): Promise<void> {
  const teammateId = s.teammateId ?? me
  let inst = instances.get(s.conv)
  if (!inst) {
    inst = randomUUID()
    instances.set(s.conv, inst)
    await t.client`
      INSERT INTO instance_attestation (instance_id, principal_oid, principal_email, teammate_id, tool, session_token_hash, ts_start, region_id, org_unit_id, attestation_state)
      VALUES (${inst}::uuid, ${'oid-' + inst}, 'ms@x.test', ${teammateId}::uuid, 'claude-code', ${'tok-' + inst}, now(), ${regionId}::uuid, ${ouId}::uuid, 'unassigned')`
  }
  const [rc] = await t.db.select({ id: schema.rateCard.id, version: schema.rateCard.version }).from(schema.rateCard).limit(1)
  await t.db.insert(schema.attributionRecord).values({
    instanceId: inst, claudeSessionId: s.conv, teammateId, projectId: s.projectId ?? null, projectBasis: s.basis ?? null,
    activity: s.activity ?? null, regionId, orgUnitId: ouId, costOwningUnitId: s.projectId ? ouId : null, tool: 'claude-code',
    model: s.model ?? 'claude-sonnet-4-6', tokenType: 'output', tokens: 1000n, costUsd: s.usd, rateCardId: rc!.id,
    rateCardVersion: rc!.version, fidelityTier: 'tier-2', costBasis: 'telemetry-only', tsEvent: new Date(s.at),
  })
}

async function monthTotal(): Promise<number> {
  const [r] = await t.client<{ usd: string }[]>`
    SELECT COALESCE(SUM(cost_usd), 0)::text AS usd FROM v_resolved_usage
     WHERE teammate_id = ${me}::uuid AND ts_event >= '2026-11-01T00:00:00Z' AND ts_event < '2026-12-01T00:00:00Z'`
  return Number(r!.usd)
}

beforeAll(async () => {
  t = await startTestDb()
  process.env.DATABASE_URL = t.url
  process.env.NUXT_SESSION_SECRET = 'my-sessions-test-padded-to-thirty-two'
  process.env.NUXT_HMAC_SESSION_KEY = 'my-sessions-test-hmac-key-padded-beyond-32-chars'

  const [r] = await t.db.insert(schema.region).values({ code: 'ms-r', displayName: 'MS R' }).returning()
  regionId = r!.id
  const [o] = await t.db.insert(schema.orgUnit).values({ regionId, path: 'ms.svc', code: 'ms-svc', displayName: 'Svc', unitType: 'bu' }).returning()
  ouId = o!.id
  const person = async (name: string) =>
    (await t.db.insert(schema.teammate).values({ entraOid: `oid-ms-${name}`, email: `ms-${name}@x.test`, role: 'developer', regionId, orgUnitId: ouId }).returning())[0]!.id
  me = await person('me')
  other = await person('other')
  const project = async (code: string, name: string) =>
    (await t.db.insert(schema.project).values({ code, codeHash: `h-${code}`, displayName: name, type: 'billable', regionId, costOwningUnitId: ouId }).returning())[0]!.id
  projMine = await project('MS-MINE', 'Northwind rollout')
  projTheirs = await project('MS-THEIRS', 'Contoso 100%_cover')
  await t.client`INSERT INTO project_assignment (project_id, teammate_id, effective)
                 VALUES (${projMine}::uuid, ${me}::uuid, '[2026-01-01,2099-01-01)'::tstzrange)`

  await seed({ conv: SPANS, at: '2026-10-31T12:00:00Z', usd: '4.00', activity: 'build' })
  await seed({ conv: SPANS, at: '2026-11-02T12:00:00Z', usd: '6.00', activity: 'build' })
  await seed({ conv: TAGGED, at: '2026-11-10T12:00:00Z', usd: '5.00', projectId: projMine, basis: 'repo-claim', activity: 'build' })
  await seed({ conv: TAGGED, at: '2026-11-11T12:00:00Z', usd: '2.00', projectId: projMine, basis: 'repo-claim', activity: 'testing' })
  await seed({ conv: BARE, at: '2026-11-12T12:00:00Z', usd: '1.00' })
  await seed({ conv: WILD, at: '2026-11-13T12:00:00Z', usd: '0.50', projectId: projTheirs, basis: 'person-tag', model: 'claude-opus-4-8' })
  await seed({ conv: QUARANTINED, at: '2026-11-14T12:00:00Z', usd: '50.00' })
  await t.client`INSERT INTO session_quarantine (conversation_id, teammate_id, instance_id, region_id, org_unit_id, session_ts_start, session_ts_end, instance_ts_start, reason)
                 VALUES (${QUARANTINED}, ${me}::uuid, ${instances.get(QUARANTINED)!}::uuid, ${regionId}::uuid, ${ouId}::uuid, '2026-11-14T12:00:00Z', '2026-11-14T13:00:00Z', '2026-11-14T12:00:00Z', 'api-uncorroborated')`
  await seed({ conv: FOREIGN, at: '2026-11-10T12:00:00Z', usd: '9.00', teammateId: other })

  const [d] = await t.db.insert(schema.unaccountedUsage).values({
    teammateId: me, regionId, orgUnitId: ouId, day: '2026-11-20', tool: 'copilot-cli', costUsd: '20.000000',
    source: 'api-reconciled', surface: 'code-review', projectId: projMine, projectBasis: 'repo-binding',
  }).returning({ id: schema.unaccountedUsage.id })
  reviewDay = d!.id
  await t.db.insert(schema.actualSpend).values({
    teammateId: me, date: '2026-11-21', tool: 'claude-ai', inputTokens: 100n, outputTokens: 100n, costUsd: '3.000000',
    source: 'anthropic-analytics-api', regionId, orgUnitId: ouId,
  })
}, 120_000)

afterAll(async () => {
  await stopTestDb(t)
}, 30_000)

describe('GET /api/v1/me/sessions', () => {
  it('lists one person month so that the rows add up to the month total', async () => {
    const r = await list()
    expect(r.rows.map((x) => x.id).sort()).toEqual([SPANS, TAGGED, BARE, WILD, reviewDay, CHAT].sort())
    expect(row(r, CHAT)).toMatchObject({ source: 'provider-day', month_usd: '3.000000', locked: 'not-taggable' })
    const rows = r.rows.reduce((a, x) => a + Number(x.month_usd), 0)
    expect(rows).toBeCloseTo(await monthTotal(), 5)
    expect(Number(r.total_usd)).toBeCloseTo(37.5, 5)
    expect(row(r, SPANS)).toMatchObject({ month_usd: '6.000000', full_usd: '10.000000', first_day: '2026-10-31', last_day: '2026-11-02' })
  })

  it('says "at least" when a part of a session from another month has no price', async () => {
    expect((await list()).at_least).toBeUndefined()
    await t.client`UPDATE attribution_record SET metadata = '{"cost_availability":"rate-unavailable"}'::jsonb
                    WHERE claude_session_id = ${SPANS} AND ts_event < '2026-11-01T00:00:00Z'`
    try {
      const l = await list()
      expect(l.at_least).toBe(true)
      expect(l.rows.filter((x) => x.at_least).map((x) => x.id)).toEqual([SPANS])
    } finally {
      await t.client`UPDATE attribution_record SET metadata = '{}'::jsonb WHERE claude_session_id = ${SPANS}`
    }
  })

  it('says who chose, names several kinds, and reads unlabelled code review as Review', async () => {
    const r = await list()
    expect(row(r, TAGGED)).toMatchObject({ project: { code: 'MS-MINE' }, project_by: 'repo', several_kinds: true, kind: { key: 'build' } })
    expect(row(r, WILD)).toMatchObject({ project_by: 'person', models: ['claude-opus-4-8'], kind: null, kind_by: null, checked: false })
    expect(row(r, reviewDay)).toMatchObject({ source: 'provider-day', kind: { key: 'review' }, kind_by: null, surface: 'code-review' })
  })

  it('searches code, name, model, kind and day, and takes wildcards literally', async () => {
    const ids = async (q: string) => (await list({ q })).rows.map((x) => x.id).sort()
    expect(await ids('northwind')).toEqual([TAGGED, reviewDay].sort())
    expect(await ids('ms-theirs')).toEqual([WILD])
    expect(await ids('opus')).toEqual([WILD])
    expect(await ids('testing')).toEqual([TAGGED])
    expect(await ids('12 Nov')).toEqual([BARE])
    expect(await ids('100%_')).toEqual([WILD])
    expect(await ids('%')).toEqual([WILD])
    expect(await ids('_')).toEqual([WILD])
  })

  it('takes a tool class or id, and a model by any of its names', async () => {
    const ids = async (query: Record<string, string>) => (await list(query)).rows.map((x) => x.id).sort()
    expect(await ids({ tool: 'github-copilot' })).toEqual([reviewDay])
    expect(await ids({ tool: 'claude' })).toEqual([SPANS, TAGGED, BARE, WILD, CHAT].sort())
    expect(await ids({ tool: 'claude-ai' })).toEqual([CHAT])
    expect(await ids({ model: 'claude-opus-4-8' })).toEqual([WILD])
    expect(await ids({ model: 'Opus 4.8' })).toEqual([WILD])
    expect(await ids({ q: 'opus 4.8' })).toEqual([WILD])
    expect(await ids({ model: '__provider_usage_model' })).toEqual([reviewDay, CHAT].sort())
  })

  it('counts the whole month before show but after the other filters, then sorts and pages', async () => {
    const all = await list({ show: 'no-project', limit: '1' })
    expect(all.counts).toEqual({ all: 6, no_project: 3, no_kind: 3, mine: 1 })
    expect(all.total).toBe(3)
    expect(all.rows.map((x) => x.id)).toEqual([SPANS])
    expect((await list({ show: 'no-project', limit: '1', offset: '1' })).rows.map((x) => x.id)).toEqual([CHAT])
    expect((await list({ project: 'MS-MINE' })).counts.all).toBe(2)
    expect((await list({ from_day: '12', to_day: '13' })).rows.map((x) => x.id)).toEqual([BARE, WILD])
    expect((await list({ sort: 'smallest' })).rows[0]!.id).toBe(WILD)
    expect((await list({ sort: 'newest' })).rows[0]!.id).toBe(CHAT)
  })
})

const change = (items: SessionRef[], set: Record<string, unknown>): Promise<SessionChangesResponse> =>
  changeHandler(routeEvent({ method: 'POST', session: session(), body: { items, set } })) as Promise<SessionChangesResponse>
const undo = (items: SessionChangesResponse['changed']): Promise<SessionChangesResponse> =>
  undoHandler(
    routeEvent({ method: 'POST', session: session(), body: { items: items.map(({ source, id }) => ({ source, id })) } }),
  ) as Promise<SessionChangesResponse>

const ref = (id: string, source: SessionRef['source'] = 'session'): SessionRef => ({ source, id })

// why(invariant): every column a change may move, so an undo is compared with what was there and not with what the list shows.
async function ledger() {
  return {
    rows: await t.client`SELECT id, project_id, cost_owning_unit_id, project_basis, activity, use_case, work_source
                           FROM attribution_record ORDER BY id`,
    assignments: await t.client`SELECT claude_session_id, teammate_id, project_id, activity, no_project, source, dismissed_at
                                  FROM session_assignment ORDER BY claude_session_id`,
    stretches: await t.client`SELECT id, activity, use_case, source FROM work_stretch ORDER BY id`,
    days: await t.client`SELECT id, project_id, activity, project_basis, tagged_at, tagged_by, dismissed_at
                           FROM unaccounted_usage ORDER BY id`,
  }
}

describe('GET /api/v1/me/sessions, usage with no session record of its own', () => {
  it('says a Codex day with tokens and no money has no price', async () => {
    const [d] = await t.client<{ id: string }[]>`
      INSERT INTO unaccounted_usage (teammate_id, region_id, org_unit_id, day, tool, cost_usd, tokens, source)
      VALUES (${me}::uuid, ${regionId}::uuid, ${ouId}::uuid, '2026-11-22', 'codex', 0, 500, 'api-reconciled') RETURNING id::text AS id`
    try {
      expect(row(await list(), d!.id)).toMatchObject({ month_usd: '0.000000', at_least: true })
    } finally {
      await t.client`DELETE FROM unaccounted_usage WHERE id = ${d!.id}::uuid`
    }
  })

  it('names the models of usage kept under its device, and finds it by them', async () => {
    await seed({ conv: 'ms-device-model', at: '2026-11-12T10:00:00Z', usd: '0.01', model: 'claude-opus-4-8' })
    const [r] = await t.client<{ id: string }[]>`
      UPDATE attribution_record SET claude_session_id = NULL WHERE claude_session_id = 'ms-device-model' RETURNING instance_id::text AS id`
    try {
      const found = row(await list({ model: 'claude-opus-4-8' }), r!.id)
      expect(found?.models).toHaveLength(1)
    } finally {
      await t.client`DELETE FROM attribution_record WHERE instance_id = ${r!.id}::uuid`
    }
  })

  it('names the models of a day only the provider reports', async () => {
    await t.client`INSERT INTO provider_usage_fact (date, provider, teammate_id, tool, model, cost_usd, cost_type, source)
                   VALUES ('2026-11-21', 'anthropic', ${me}::uuid, 'claude-ai', 'claude-opus-4-8', 3, 'token', 'anthropic-analytics-api')`
    try {
      expect(row(await list({ model: 'claude-opus-4-8' }), CHAT)?.models).toHaveLength(1)
    } finally {
      await t.client`DELETE FROM provider_usage_fact WHERE teammate_id = ${me}::uuid`
    }
  })

  it('keeps the money of sessions whose records are archived, once', async () => {
    const before = await list()
    await rebuildUsageRollup(t.db)
    await t.client`UPDATE usage_rollup_slice SET sessions_at = now() + interval '1 hour'`
    await t.client`UPDATE usage_rollup_daily SET sessions_at = now() + interval '1 hour'`
    await t.client`INSERT INTO kv_store (mount, key, value)
      VALUES ('usage-rollup', 'backfill-complete', now()::text), ('usage-rollup', 'wide-through', ${new Date().toISOString().slice(0, 10)}),
             ('usage-rollup', 'wide-days', ${String(REFRESH_DAYS)})
      ON CONFLICT (mount, key) DO UPDATE SET value = EXCLUDED.value`
    await t.client`INSERT INTO worker_run (worker_name, status, started_at, finished_at) VALUES ('usage-rollup', 'success', now(), now())`
    const [kept] = await t.client`SELECT * FROM attribution_record WHERE claude_session_id = ${BARE}`
    try {
      await t.client`UPDATE ledger_archive_state SET archived_through = '2026-11-13T00:00:00Z' WHERE id = 'singleton'`
      expect((await list()).total_usd).toBe(before.total_usd)
      await t.client`DELETE FROM attribution_record WHERE claude_session_id = ${BARE}`
      const after = await list()
      expect(after.total_usd).toBe(before.total_usd)
      expect(row(after, BARE)).toBeUndefined()
      expect(row(after, 'lane:2026-11-12:claude-code:sessions')).toMatchObject({ month_usd: '1.000000', locked: 'archived' })
    } finally {
      await t.client`UPDATE ledger_archive_state SET archived_through = NULL WHERE id = 'singleton'`
      await t.client`DELETE FROM kv_store WHERE mount = 'usage-rollup'`
      await t.client`DELETE FROM worker_run WHERE worker_name = 'usage-rollup'`
      await t.client`INSERT INTO attribution_record ${t.client(kept!)}`
    }
    expect((await list()).total_usd).toBe(before.total_usd)
  })
})

describe('POST /api/v1/me/sessions/changes and undo', () => {
  const OWN = '2a111111-2222-4333-8444-555566667711'
  const EMPTY = '2a111111-2222-4333-8444-555566667712'

  beforeAll(async () => {
    await seed({ conv: OWN, at: '2026-11-15T12:00:00Z', usd: '3.00', activity: 'build' })
    await seed({ conv: OWN, at: '2026-11-15T13:00:00Z', usd: '2.00', activity: 'testing' })
    await seed({ conv: EMPTY, at: '2026-11-16T12:00:00Z', usd: '1.00' })
    await t.client`UPDATE attribution_record SET work_source = 'person' WHERE claude_session_id = ${OWN} AND activity = 'testing'`
    await t.client`INSERT INTO work_stretch (teammate_id, claude_session_id, activity, source, ts_from)
                   VALUES (${me}::uuid, ${OWN}, 'testing', 'person', '2026-11-15T13:00:00Z')`
  })

  it('lets the newest choice win over the person own earlier label, and undo puts every row back', async () => {
    const before = await ledger()
    const done = await change([ref(OWN), ref(EMPTY), ref(reviewDay, 'provider-day')], { project_id: projMine, kind: 'design' })
    expect(done.skipped).toEqual([])
    expect(done.changed.map((c) => c.id).sort()).toEqual([OWN, EMPTY, reviewDay].sort())
    expect(done.changed.find((c) => c.id === OWN)!.before).toEqual({ project_id: null, no_project: false, activity: 'build', checked: false })
    const after = await list()
    for (const id of [OWN, EMPTY, reviewDay]) {
      expect(row(after, id)).toMatchObject({ project: { code: 'MS-MINE' }, project_by: 'person', kind: { key: 'design' }, kind_by: 'person' })
      expect(row(after, id)!.several_kinds).toBeUndefined()
    }

    const back = await undo(done.changed)
    expect(back.skipped).toEqual([])
    expect(back.changed).toHaveLength(3)
    expect(await ledger()).toEqual(before)
    expect((await undo(done.changed)).skipped.map((s) => s.reason)).toEqual(['changed-since', 'changed-since', 'changed-since'])
  })

  it('refuses an undo once usage or a label has arrived since, and leaves the session whole', async () => {
    const LIVE = '2a111111-2222-4333-8444-555566667713'
    const project = async () =>
      (await t.client<{ p: string | null }[]>`SELECT DISTINCT project_id::text AS p FROM attribution_record WHERE claude_session_id = ${LIVE}`).map((r) => r.p)
    try {
      await seed({ conv: LIVE, at: '2026-11-15T09:00:00Z', usd: '1.00', activity: 'build' })
      const first = await change([ref(LIVE)], { project_id: projMine })
      await seed({ conv: LIVE, at: '2026-11-15T10:00:00Z', usd: '2.00', projectId: projMine, basis: 'person-tag', activity: 'build' })
      expect((await undo(first.changed)).skipped).toEqual([{ ...ref(LIVE), reason: 'changed-since' }])
      expect(await project()).toEqual([projMine])

      const second = await change([ref(LIVE)], { project_id: null })
      await t.client`UPDATE attribution_record SET use_case = 'later' WHERE claude_session_id = ${LIVE}`
      expect((await undo(second.changed)).skipped).toEqual([{ ...ref(LIVE), reason: 'changed-since' }])

      const third = await change([ref(LIVE)], { project_id: projMine })
      await t.client`INSERT INTO work_stretch (teammate_id, claude_session_id, activity, source, ts_from)
                     VALUES (${me}::uuid, ${LIVE}, 'testing', 'person', '2026-11-15T10:00:00Z')`
      expect((await undo(third.changed)).skipped).toEqual([{ ...ref(LIVE), reason: 'changed-since' }])

      const last = await change([ref(LIVE)], { project_id: null })
      expect((await undo(last.changed)).skipped).toEqual([])
      expect(await project()).toEqual([projMine])
    } finally {
      await t.client`DELETE FROM attribution_record WHERE claude_session_id = ${LIVE}`
      await t.client`DELETE FROM work_stretch WHERE claude_session_id = ${LIVE}`
      await t.client`DELETE FROM session_assignment WHERE claude_session_id = ${LIVE}`
      await t.client`DELETE FROM session_review WHERE item_id = ${LIVE}`
    }
  })

  it('marks as checked, drops the mark when the labels change, and undo restores it', async () => {
    const ticked = await change([ref(TAGGED)], { checked: true })
    expect(row(await list(), TAGGED)!.checked).toBe(true)
    await t.client`UPDATE attribution_record SET activity = 'rework' WHERE claude_session_id = ${TAGGED} AND activity = 'testing'`
    expect(row(await list(), TAGGED)!.checked).toBe(false)
    await t.client`UPDATE attribution_record SET activity = 'testing' WHERE claude_session_id = ${TAGGED} AND activity = 'rework'`
    expect((await undo(ticked.changed)).skipped).toEqual([])
    expect(row(await list(), TAGGED)!.checked).toBe(false)
  })

  it('refuses another person session, a project the person is not on, and an archived day', async () => {
    const before = await ledger()
    expect((await change([ref(FOREIGN), ref(CHAT, 'provider-day')], { kind: 'design' })).skipped).toEqual([
      { source: 'provider-day', id: CHAT, reason: 'not-taggable' },
      { source: 'session', id: FOREIGN, reason: 'not-yours' },
    ])
    expect((await change([ref(BARE)], { project_id: projTheirs })).skipped).toEqual([{ ...ref(BARE), reason: 'not-member' }])
    expect((await undo([{ ...ref(FOREIGN), before: { project_id: null, no_project: false, activity: null, checked: false } }])).skipped).toEqual([
      { ...ref(FOREIGN), reason: 'not-yours' },
    ])
    await t.client`UPDATE provider_usage_archive_state SET archived_through = '2026-11-13' WHERE id = 'singleton'`
    try {
      expect((await change([ref(BARE)], { kind: 'design' })).skipped).toEqual([{ ...ref(BARE), reason: 'archived' }])
    } finally {
      await t.client`UPDATE provider_usage_archive_state SET archived_through = NULL WHERE id = 'singleton'`
    }
    expect(await ledger()).toEqual(before)
  })

  it('splits a session by kind of work in its detail, with who set each', async () => {
    const d = (await detailHandler(routeEvent({ method: 'GET', session: session(), params: { sid: OWN } }))) as SessionDetail
    expect(d.by_kind).toEqual([
      { kind: { key: 'build', label: expect.any(String) }, usd: '3.000000', by: null },
      { kind: { key: 'testing', label: expect.any(String) }, usd: '2.000000', by: 'person' },
    ])
  })

  it('locks usage that names no conversation, in the list as in the change', async () => {
    const conv = 'ms-device-keyed'
    await seed({ conv, at: '2026-11-12T10:00:00Z', usd: '0.01' })
    const [row] = await t.client<{ id: string }[]>`UPDATE attribution_record SET claude_session_id = NULL WHERE claude_session_id = ${conv} RETURNING instance_id::text AS id`
    const device = row!.id
    try {
      expect((await list()).rows.find((x) => x.id === device)?.locked).toBe('not-taggable')
      for (const set of [{ project_id: projMine }, { kind: 'design' }, { checked: true }]) {
        expect((await change([ref(device)], set)).skipped).toEqual([{ ...ref(device), reason: 'not-taggable' }])
      }
    } finally {
      await t.client`DELETE FROM attribution_record WHERE instance_id = ${device}::uuid`
    }
  })

  it('reads and undoes only the caller own marks, though row security is not on', async () => {
    const theirs = (): Session => ({ ...session(), teammateId: other, email: 'ms-other@x.test' })
    const marks = async (who: string) => t.client`SELECT * FROM session_review WHERE teammate_id = ${who}::uuid AND item_id = ${BARE}`
    const checked = await change([ref(BARE)], { checked: true })
    await t.client`UPDATE session_review SET teammate_id = ${other}::uuid WHERE teammate_id = ${me}::uuid AND item_id = ${BARE}`
    const before = await marks(other)
    expect((await list()).rows.find((x) => x.id === BARE)?.checked).toBe(false)
    expect((await undo(checked.changed)).skipped).toEqual([{ ...ref(BARE), reason: 'changed-since' }])
    expect(await marks(other)).toEqual(before)

    await change([ref(BARE)], { checked: true })
    const mine = await marks(me)
    const asOther = (await undoHandler(routeEvent({ method: 'POST', session: theirs(), body: { items: [ref(BARE)] } }))) as SessionChangesResponse
    expect(asOther.skipped).toEqual([{ ...ref(BARE), reason: 'not-yours' }])
    expect(await marks(me)).toEqual(mine)
    await t.client`DELETE FROM session_review WHERE item_id = ${BARE}`
  })

  it('keeps what undo needs for a day and drops it at the next change', async () => {
    const kept = async () =>
      (await t.client<{ item_id: string }[]>`SELECT item_id FROM session_review WHERE teammate_id = ${me}::uuid AND undo IS NOT NULL`).map((r) => r.item_id)
    await change([ref(BARE)], { kind: 'design' })
    await t.client`UPDATE session_review SET changed_at = changed_at - interval '2 days' WHERE item_id = ${BARE}`
    await change([ref(TAGGED)], { checked: true })
    expect(await kept()).not.toContain(BARE)
    expect(await kept()).toContain(TAGGED)
    expect((await undo([{ ...ref(BARE), before: { project_id: null, no_project: false, activity: null, checked: false } }])).skipped).toEqual([
      { ...ref(BARE), reason: 'changed-since' },
    ])
  })

  it('hands a cleared label back, so a later choice for the session reaches it', async () => {
    const CLEARED = '2a111111-2222-4333-8444-555566667714'
    await seed({ conv: CLEARED, at: '2026-11-15T12:00:00Z', usd: '1.00', activity: 'testing' })
    await t.client`UPDATE attribution_record SET work_source = 'person' WHERE claude_session_id = ${CLEARED}`
    await t.client`INSERT INTO work_stretch (teammate_id, claude_session_id, activity, source, ts_from)
                   VALUES (${me}::uuid, ${CLEARED}, 'testing', 'person', '2026-11-15T12:00:00Z')`
    try {
      await change([ref(CLEARED)], { kind: null })
      await assignHandler(routeEvent({ method: 'POST', session: session(), params: { sid: CLEARED }, body: { activity: 'research' } }))
      const [r] = await t.client<{ activity: string }[]>`SELECT activity FROM attribution_record WHERE claude_session_id = ${CLEARED}`
      expect(r!.activity).toBe('research')
    } finally {
      await t.client`DELETE FROM attribution_record WHERE claude_session_id = ${CLEARED}`
      await t.client`DELETE FROM work_stretch WHERE claude_session_id = ${CLEARED}`
      await t.client`DELETE FROM session_assignment WHERE claude_session_id = ${CLEARED}`
    }
  })

  it('leaves usage on an ended project where it is', async () => {
    await t.client`UPDATE project SET end_date = '2026-11-01' WHERE id = ${projTheirs}::uuid`
    try {
      expect((await change([ref(WILD)], { project_id: projMine })).skipped).toEqual([{ ...ref(WILD), reason: 'ended-project' }])
      expect(row(await list(), WILD)!.locked).toBe('ended-project')
    } finally {
      await t.client`UPDATE project SET end_date = NULL WHERE id = ${projTheirs}::uuid`
    }
  })

  it('changes 200 items at once', async () => {
    const ids = Array.from({ length: 200 }, (_, i) => `ms-bulk-${String(i).padStart(3, '0')}`)
    for (const conv of ids) await seed({ conv, at: '2026-11-17T12:00:00Z', usd: '0.01' })
    const done = await change(ids.map((id) => ref(id)), { project_id: projMine })
    expect(done.changed).toHaveLength(200)
    expect((await undo(done.changed)).changed).toHaveLength(200)
  }, 120_000)
})

const sort = (): Promise<MySortResponse> => sortHandler(routeEvent({ method: 'GET', session: session() })) as Promise<MySortResponse>
const applyGroup = (group: SortGroup, set: Record<string, unknown>): Promise<SessionChangesResponse> =>
  changeHandler(routeEvent({ method: 'POST', session: session(), body: { items: group.items, set, only_unset: true } })) as Promise<SessionChangesResponse>

describe('GET /api/v1/me/sort', () => {
  const day = new Date().toISOString().slice(0, 8) + '01'
  const BIG = '2a111111-2222-4333-8444-555566667721'
  const SMALL = '2a111111-2222-4333-8444-555566667722'
  const NO_PROJECT_ANSWER = '2a111111-2222-4333-8444-555566667723'
  const DISMISSED = '2a111111-2222-4333-8444-555566667724'
  const DETECTED = '2a111111-2222-4333-8444-555566667725'
  const LATE = '2a111111-2222-4333-8444-555566667726'

  beforeAll(async () => {
    const at = `${day}T00:00:01Z`
    await t.client`DELETE FROM attribution_record`
    await t.client`DELETE FROM unaccounted_usage`
    await t.client`DELETE FROM actual_spend`
    await t.client`DELETE FROM session_assignment`
    await seed({ conv: BIG, at, usd: '40.00' })
    await seed({ conv: SMALL, at, usd: '0.20' })
    await seed({ conv: NO_PROJECT_ANSWER, at, usd: '7.00', basis: 'person-none' })
    await seed({ conv: DISMISSED, at, usd: '8.00' })
    await t.client`INSERT INTO session_assignment (claude_session_id, teammate_id, dismissed_at, source)
                   VALUES (${DISMISSED}, ${me}::uuid, now(), 'manual')`
    await seed({ conv: DETECTED, at, usd: '6.00', projectId: projMine, basis: 'repo-claim', activity: 'build' })
    await t.client`INSERT INTO work_stretch (teammate_id, claude_session_id, activity, source, ts_from)
                   VALUES (${me}::uuid, ${DETECTED}, 'build', 'detection', ${at}::timestamptz)`
  })

  const ids = async (items: SessionChangesResponse['changed']) => items.map((c) => c.id).sort()

  it('counts in the header what waits for a project, and nothing answered or dismissed', async () => {
    const counts = (await alertCountsHandler(routeEvent({ method: 'GET', session: session() }))) as { entries: Record<string, number> }
    expect(counts.entries['sort-my-work']).toBe(2)
  })

  it('keeps usage still waiting from before the month, and not what a default project placed', async () => {
    const OLD = '2a111111-2222-4333-8444-555566667727'
    const PLACED = '2a111111-2222-4333-8444-555566667728'
    const before = new Date(Date.parse(`${day}T00:00:00Z`) - 3 * 86_400_000).toISOString()
    await seed({ conv: OLD, at: before, usd: '0.05' })
    await seed({ conv: PLACED, at: `${day}T00:00:01Z`, usd: '30.00', projectId: projMine, basis: 'default-project' })
    const r = await sort()
    expect(r.totals.no_project_usd).toBe('40.250000')
    expect((await applyGroup(r.no_project.at(-1)!, { project_id: projMine })).changed.map((c) => c.id).sort()).toEqual([SMALL, OLD].sort())
    await undo([{ source: 'session', id: SMALL, before: { project_id: null, no_project: false, activity: null, checked: false } }])
    await undo([{ source: 'session', id: OLD, before: { project_id: null, no_project: false, activity: null, checked: false } }])
    await t.client`DELETE FROM attribution_record WHERE claude_session_id = ANY(${[OLD, PLACED]})`
  })

  it('says apart what has no label in a session whose other work has one', async () => {
    const PART = '2a111111-2222-4333-8444-555566667730'
    const before = await sort()
    await seed({ conv: PART, at: `${day}T00:00:01Z`, usd: '2.00', projectId: projMine, basis: 'person-tag', activity: 'build' })
    await seed({ conv: PART, at: `${day}T00:00:02Z`, usd: '3.00', projectId: projMine, basis: 'person-tag' })
    const r = await sort()
    expect(Number(r.totals.part_kind_usd) - Number(before.totals.part_kind_usd)).toBeCloseTo(3)
    expect(r.totals.no_kind_usd).toBe(before.totals.no_kind_usd)
    await t.client`DELETE FROM attribution_record WHERE claude_session_id = ${PART}`
  })

  it('reads the older usage that waits past any number already answered or dismissed', async () => {
    const OLD = '2a111111-2222-4333-8444-555566667729'
    const older = (days: number) => new Date(Date.parse(`${day}T00:00:00Z`) - days * 86_400_000).toISOString()
    await seed({ conv: OLD, at: older(9), usd: '0.30' })
    const answered = Array.from({ length: WORKLIST_LIST_LIMIT }, (_, i) => `ms-answered-${i}`)
    for (const [i, conv] of answered.entries()) await seed({ conv, at: older(3), usd: '1.00', basis: i % 2 ? 'person-none' : null })
    await t.client`INSERT INTO session_assignment (claude_session_id, teammate_id, dismissed_at, source)
                   SELECT c, ${me}::uuid, now(), 'manual' FROM unnest(${answered.filter((_, i) => i % 2 === 0)}::text[]) c`
    try {
      expect((await sort()).no_project.flatMap((g) => g.items.map((i) => i.id))).toContain(OLD)
    } finally {
      await t.client`DELETE FROM attribution_record WHERE claude_session_id = ANY(${[OLD, ...answered]})`
      await t.client`DELETE FROM session_assignment WHERE claude_session_id = ANY(${answered})`
    }
  }, 60_000)

  it('counts in the header as the list does when a part is already on a project', async () => {
    const count = async () => ((await alertCountsHandler(routeEvent({ method: 'GET', session: session() }))) as { entries: Record<string, number> }).entries['sort-my-work']
    expect(await count()).toBe(2)
    await t.client`INSERT INTO usage_effective (teammate_id, tool, period, basis, source_id, shares)
      VALUES (${me}::uuid, '*', '[2020-01-01,)'::daterange, 'assigned', ${projMine}::uuid,
              jsonb_build_array(jsonb_build_object('p', ${projMine}::text, 'pct', 50, 'b', 'assigned', 'src', ${projMine}::text)))`
    try {
      expect((await sort()).no_project).toEqual([])
      expect(await count() ?? 0).toBe(0)
    } finally {
      await t.client`DELETE FROM usage_effective WHERE teammate_id = ${me}::uuid`
    }
  })

  it('counts a session with no price, and not one that cost nothing', async () => {
    const FREE = '2a111111-2222-4333-8444-555566667731'
    const NO_PRICE = '2a111111-2222-4333-8444-555566667732'
    const count = async () => ((await alertCountsHandler(routeEvent({ method: 'GET', session: session() }))) as { entries: Record<string, number> }).entries['sort-my-work'] ?? 0
    const before = await count()
    try {
      await seed({ conv: FREE, at: `${day}T00:00:01Z`, usd: '0' })
      expect(await count()).toBe(before)
      await seed({ conv: NO_PRICE, at: `${day}T00:00:01Z`, usd: '0' })
      await t.client`UPDATE attribution_record SET metadata = '{"cost_availability":"rate-unavailable"}'::jsonb WHERE claude_session_id = ${NO_PRICE}`
      expect(await count()).toBe(before + 1)
    } finally {
      await t.client`DELETE FROM attribution_record WHERE claude_session_id = ANY(${[FREE, NO_PRICE]})`
    }
  })

  it('does not count a session answered long before the days it still ran in', async () => {
    const LONG = '2a111111-2222-4333-8444-555566667733'
    const count = async () => ((await alertCountsHandler(routeEvent({ method: 'GET', session: session() }))) as { entries: Record<string, number> }).entries['sort-my-work'] ?? 0
    const before = await count()
    try {
      await seed({ conv: LONG, at: `${day}T00:00:01Z`, usd: '2.00' })
      expect(await count()).toBe(before + 1)
      await seed({ conv: LONG, at: new Date(Date.parse(`${day}T00:00:00Z`) - 100 * 86_400_000).toISOString(), usd: '1.00', projectId: projMine, basis: 'person-tag' })
      expect(await count()).toBe(before)
    } finally {
      await t.client`DELETE FROM attribution_record WHERE claude_session_id = ${LONG}`
    }
  })

  it('counts the same from the daily totals, and sees an answer that arrived after its day was archived', async () => {
    const LATE = '2a111111-2222-4333-8444-555566667734'
    const count = async () => ((await alertCountsHandler(routeEvent({ method: 'GET', session: session() }))) as { entries: Record<string, number> }).entries['sort-my-work'] ?? 0
    const back = (days: number) => Date.parse(`${day}T00:00:00Z`) - days * 86_400_000
    const fresh = async () => {
      await rebuildUsageRollup(t.db)
      await t.client`INSERT INTO usage_rollup_slice (day, tool, rebuilt_at, sessions_at)
        SELECT DISTINCT (ts_event AT TIME ZONE 'UTC')::date, tool, now(), now() FROM attribution_record ON CONFLICT DO NOTHING`
      await t.client`UPDATE usage_rollup_slice SET sessions_at = now() + interval '1 hour'`
      await t.client`UPDATE usage_rollup_daily SET sessions_at = now() + interval '1 hour'`
      await t.client`INSERT INTO kv_store (mount, key, value)
        VALUES ('usage-rollup', 'backfill-complete', now()::text), ('usage-rollup', 'wide-through', ${new Date().toISOString().slice(0, 10)}),
               ('usage-rollup', 'wide-days', ${String(REFRESH_DAYS)})
        ON CONFLICT (mount, key) DO UPDATE SET value = EXCLUDED.value`
      await t.client`INSERT INTO worker_run (worker_name, status, started_at, finished_at) VALUES ('usage-rollup', 'success', now(), now())`
    }
    const before = await count()
    try {
      await seed({ conv: LATE, at: new Date(back(1) + 3_600_000).toISOString(), usd: '2.00' })
      const raw = await count()
      expect(raw).toBe(before + 1)
      await fresh()
      expect(await count()).toBe(raw)
      await t.client`UPDATE ledger_archive_state SET archived_through = ${new Date(back(100)).toISOString()}::timestamptz WHERE id = 'singleton'`
      await seed({ conv: LATE, at: new Date(back(110)).toISOString(), usd: '1.00', projectId: projMine, basis: 'person-tag' })
      await fresh()
      expect(await count()).toBe(before)
    } finally {
      await t.client`UPDATE ledger_archive_state SET archived_through = NULL WHERE id = 'singleton'`
      await t.client`DELETE FROM kv_store WHERE mount = 'usage-rollup'`
      await t.client`DELETE FROM worker_run WHERE worker_name = 'usage-rollup'`
      await t.client`DELETE FROM attribution_record WHERE claude_session_id = ${LATE}`
    }
  })

  it('groups an item under the label with the most money in all, as the list shows it', async () => {
    const MANY = '2a111111-2222-4333-8444-555566667730'
    for (const h of [1, 2, 3]) await seed({ conv: MANY, at: `${day}T00:00:0${h}Z`, usd: '3.00', projectId: projMine, basis: h === 1 ? 'person-tag' : h === 2 ? 'repo-claim' : 'default-project', activity: 'build' })
    await seed({ conv: MANY, at: `${day}T00:00:04Z`, usd: '4.00', projectId: projMine, basis: 'person-tag', activity: 'testing' })
    await t.client`INSERT INTO work_stretch (teammate_id, claude_session_id, activity, source, ts_from)
                   VALUES (${me}::uuid, ${MANY}, 'build', 'detection', ${`${day}T00:00:01Z`}::timestamptz)`
    try {
      expect(row(await list({ month: day.slice(0, 7) }), MANY)!.kind?.key).toBe('build')
      expect((await sort()).check.flatMap((g) => g.items.map((i) => i.id))).toContain(MANY)
    } finally {
      await t.client`DELETE FROM attribution_record WHERE claude_session_id = ${MANY}`
      await t.client`DELETE FROM work_stretch WHERE claude_session_id = ${MANY}`
    }
  })

  it('folds what is past the most groups into Everything else', () => {
    const group = (n: number) => ({ id: `g${n}`, title: `G${n}`, detail: '', suggested: null, members: [{ item: {} as never, usd: n }] })
    const out = capped(Array.from({ length: 20 }, (_, i) => group(i + 1)))
    expect(out).toHaveLength(SORT_GROUPS_MAX)
    expect(out[0]!.id).toBe('g20')
    expect(out.at(-1)).toMatchObject({ title: 'Everything else' })
    expect(out.at(-1)!.members.map((m) => m.usd).sort((a, b) => a - b)).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9])
  })

  it('groups what waits, leaving out answered and dismissed, largest first', async () => {
    const r = await sort()
    expect(r.no_project.map((g) => [g.title, g.sessions, g.usd])).toEqual([
      ['1 large session', 1, '40.000000'],
      ['Everything else', 1, '0.200000'],
    ])
    expect(r.totals.no_project_usd).toBe('40.200000')
    expect(r.no_kind.map((g) => [g.title, g.sessions])).toEqual([['No project', 3]])
    expect(r.check).toMatchObject([{ title: 'Northwind rollout', sessions: 1, suggested: { kind: { key: 'build' }, project_id: projMine } }])
  })

  it('applies a group as it was read, leaving a newcomer alone, and marks a check group checked', async () => {
    const r = await sort()
    await seed({ conv: LATE, at: `${day}T00:00:02Z`, usd: '0.10' })
    expect(await ids((await applyGroup(r.no_project[1]!, { project_id: projMine })).changed)).toEqual([SMALL])
    expect(await ids((await applyGroup(r.no_project[0]!, { project_id: projMine })).changed)).toEqual([BIG])
    expect((await sort()).no_project.map((g) => g.usd)).toEqual(['0.100000'])

    const checked = await applyGroup((await sort()).check[0]!, { checked: true })
    expect(await ids(checked.changed)).toEqual([DETECTED])
    expect((await sort()).check).toEqual([])
  })

  it('skips what was answered since the list was read, and leaves it as it is', async () => {
    const r = await sort()
    const group = r.no_project.at(-1)!
    await change([ref(LATE)], { project_id: null })
    const before = await ledger()
    const done = await applyGroup(group, { project_id: projMine })
    expect(done.changed).toEqual([])
    expect(done.skipped).toEqual([{ ...ref(LATE), reason: 'changed-since' }])
    expect(await ledger()).toEqual(before)

    const stale = r.no_kind[0]!
    await change([stale.items[0]!], { kind: 'design' })
    const rest = await applyGroup(stale, { kind: 'build' })
    expect(rest.skipped).toEqual([{ ...stale.items[0]!, reason: 'changed-since' }])
    expect(rest.changed).toHaveLength(stale.items.length - 1)
    await undo(rest.changed)
  })

  it('applies again what was changed and then undone', async () => {
    const group = (await sort()).no_kind[0]!
    const first = await applyGroup(group, { kind: 'build' })
    expect((await undo(first.changed)).skipped).toEqual([])
    const again = await applyGroup(group, { kind: 'build' })
    expect(await ids(again.changed)).toEqual(await ids(first.changed))
    await undo(again.changed)
  })

})
