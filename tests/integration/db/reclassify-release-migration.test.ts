// @vitest-environment node
import { readFile } from 'node:fs/promises'
import { resolve } from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { startTestDb, stopTestDb, type TestDb } from '../helpers/db'
import { buildUsageRollup } from '../helpers/usage-rollup'
import { applySessionWork, loadSessionWork } from '../../../server/work/join'
import { setWorkTx } from '../../../server/work/set-work'
import type { SetWorkBody } from '../../../shared/work/stretch'
import { tagSessionTx } from '../../../server/utils/tag-session'
import { runAggregateRollup } from '../../../server/workers/aggregate-rollup'
import { runUsageRollup } from '../../../server/workers/usage-rollup'

const MIGRATION = resolve(__dirname, '../../../drizzle/migrations/0270_reclassify_release.sql')
const DAY = 86_400_000
const BASE = Date.now()
const ago = (days: number) => new Date(BASE - days * DAY).toISOString()

const id = (n: number) => `9a1e0000-0000-4000-8000-${String(n).padStart(12, '0')}`
const R1 = id(0xa1)
const BU1 = id(0xb1)
const ME = id(0xc1)
const THEM = id(0xc2)
const INST = id(0xd1)
const P_A = id(0xe1)
const REPO = 'b'.repeat(64)

const TAG = 'Review'
const FIRST_ROW = 6
const LABELLED = 5.5
const RECLASSIFIED = 5
const USED_AGAIN = 4

let t: TestDb
let nextId = 0x1000

interface Label {
  source: 'person' | 'orchestrator' | 'assistant' | 'detection'
  activity: string
  useCase?: string
  item?: string
}

interface Placed {
  claudeSessionId: string
  tsEvent: Date
  activity: string | null
  useCase?: string | null
  workItem?: string | null
  workSource?: string | null
}

const migrate = async () => t.client.unsafe(await readFile(MIGRATION, 'utf8'))

// why(invariant): the shared test client hands objects to the driver unserialized, so JSON goes in as text.
async function audit(type: string, actorSystem: string, session: string | null, at: string, payload: object) {
  await t.client`
    INSERT INTO audit_event (event_type, actor_teammate_id, actor_system, subject_kind, subject_id, payload, ts_recorded)
    VALUES (${type}, ${ME}::uuid, ${actorSystem}, ${session ? 'session' : 'teammate'}, ${session ?? ME}::uuid,
            ${JSON.stringify(payload)}::text::jsonb, ${at}::timestamptz)`
}

async function usage(session: string, days: number, activity: string | null, source: string | null, item: string | null, teammate = ME) {
  await t.client`
    INSERT INTO attribution_record (instance_id, claude_session_id, teammate_id, region_id, org_unit_id, cost_owning_unit_id,
      tool, model, token_type, tokens, cost_usd, fidelity_tier, cost_basis, ts_event, ts_recorded, activity, work_source, work_item)
    VALUES (${INST}::uuid, ${session}, ${teammate}::uuid, ${R1}::uuid, ${BU1}::uuid, ${BU1}::uuid,
      'claude-code', 'claude-sonnet-4-7', 'input', 1000, 1, 'tier-1', 'estimated', ${ago(days)}::timestamptz, ${ago(3.5)}::timestamptz,
      ${activity}, ${source}, ${item})`
}

async function stretch(session: string, days: number, l: Label, repo: string | null = null): Promise<string> {
  const [s] = await t.client<{ id: string }[]>`
    INSERT INTO work_stretch (teammate_id, claude_session_id, activity, use_case, work_item, source, ts_from, repo_fingerprint, created_at)
    VALUES (${ME}::uuid, ${session}, ${l.activity}, ${l.useCase ?? null}, ${l.item ?? null}, ${l.source}, ${ago(days)}::timestamptz, ${repo}, ${ago(days)}::timestamptz)
    RETURNING id::text AS id`
  return s!.id
}

async function labelled(session: string, days: number, l: Label, stored: Label = l) {
  const stretchId = await stretch(session, days, stored, REPO)
  await audit('work-stretch-set', 'mcp-set-work', session, ago(days), {
    claude_session_id: session,
    after: { id: stretchId, session_id: session, activity: l.activity, use_case: l.useCase ?? null, work_item: l.item ?? null, source: l.source },
  })
}

// why(invariant): the state the app left behind before the fix: every stretch from the first row on is the person's tag, the session's own tag is it too, and usage since then inherited it
async function stuck(before?: Label, usedAgain = USED_AGAIN, taggedBefore?: string | null): Promise<string> {
  const session = id(nextId++)
  if (taggedBefore !== undefined) await audit('session-tagged', 'mcp-tag-session', session, ago(5.2), { claude_session_id: session, activity: taggedBefore })
  const item = before?.item ?? null
  await usage(session, FIRST_ROW, TAG, 'person', null)
  await usage(session, usedAgain, TAG, 'person', item)
  if (before) await labelled(session, LABELLED, before, { source: 'person', activity: TAG, item: before.item })
  await stretch(session, FIRST_ROW, { source: 'person', activity: TAG })
  await t.client`INSERT INTO session_assignment (claude_session_id, teammate_id, activity) VALUES (${session}, ${ME}::uuid, ${TAG})`
  await audit('session-tagged', 'mcp-reclassify-sessions', session, ago(RECLASSIFIED), { claude_session_id: session, activity: TAG })
  await audit('sessions-reclassified', 'mcp-reclassify-sessions', null, ago(RECLASSIFIED), { reason: 'x', session_ids: [session], activity: TAG })
  return session
}

async function placedAt(session: string, when: Date): Promise<Placed> {
  const values: Placed = { claudeSessionId: session, tsEvent: when, activity: null }
  applySessionWork([{ values }], await loadSessionWork(t.db as never, ME, [session]))
  return values
}
const usedNow = (session: string) => placedAt(session, new Date(Date.now() + 60_000))
const lateRow = (session: string, days: number) => placedAt(session, new Date(BASE - days * DAY))

const ledger = async (session: string) => [
  ...(await t.client<{ activity: string | null; work_source: string | null; work_item: string | null }[]>`
    SELECT activity, work_source, work_item FROM attribution_record
     WHERE claude_session_id = ${session} AND teammate_id = ${ME}::uuid ORDER BY ts_event`),
]
const ownTag = async (session: string) => [
  ...(await t.client<{ activity: string | null; project_id: string | null }[]>`
    SELECT activity, project_id::text AS project_id FROM session_assignment WHERE claude_session_id = ${session}`),
]
const everything = async (session: string) => ({
  rows: [...(await t.client`SELECT id::text, activity, use_case, work_source, work_item, ts_recorded FROM attribution_record WHERE claude_session_id = ${session} ORDER BY id`)],
  stretches: [...(await t.client`SELECT * FROM work_stretch WHERE claude_session_id = ${session} ORDER BY id`)],
  assignments: [...(await t.client`SELECT * FROM session_assignment WHERE claude_session_id = ${session}`)],
})

beforeAll(async () => {
  t = await startTestDb()
  await t.client.unsafe(`
    INSERT INTO region (id, code, display_name) VALUES ('${R1}', 'rr1', 'Release One');
    INSERT INTO org_unit (id, region_id, path, code, display_name, unit_type, is_cost_owning_unit)
      VALUES ('${BU1}', '${R1}', 'rr1.bu'::ltree, 'rr1-bu', 'Release BU', 'bu', true);
    INSERT INTO teammate (id, entra_oid, email, region_id, org_unit_id) VALUES
      ('${ME}', 'oid-rr-me', 'me@release.test', '${R1}', '${BU1}'),
      ('${THEM}', 'oid-rr-them', 'them@release.test', '${R1}', '${BU1}');
    INSERT INTO project (id, code, code_hash, display_name, type, region_id, cost_owning_unit_id)
      VALUES ('${P_A}', 'RR-A', 'h-rr-a', 'Release Alpha', 'billable', '${R1}', '${BU1}');
    INSERT INTO instance_attestation (instance_id, principal_oid, principal_email, teammate_id, project_code_hash, raw_project_code,
       tool, session_token_hash, ts_start, region_id, org_unit_id, cost_owning_unit_id) VALUES
      ('${INST}', 'oid-rr-me', 'me@release.test', '${ME}', 'h-rr-a', 'RR-A', 'claude-code', 'hashRR1', now() - interval '20 days', '${R1}', '${BU1}', '${BU1}');
  `)
}, 180_000)

afterAll(async () => {
  await stopTestDb(t)
}, 30_000)

describe('0270 releases sessions stuck on a reclassified tag', () => {
  it('with no earlier label: the past keeps the tag, usage since loses it, and nothing new inherits it', async () => {
    const S = await stuck()
    await usage(S, 4.1, TAG, 'person', null, THEM)
    await migrate()
    expect(await ledger(S)).toEqual([
      { activity: TAG, work_source: 'person', work_item: null },
      { activity: null, work_source: null, work_item: null },
    ])
    expect(await ownTag(S)).toEqual([])
    expect(await usedNow(S)).toMatchObject({ activity: null, workItem: null })
    expect(await lateRow(S, LABELLED)).toMatchObject({ activity: TAG, workSource: 'person' })
    const [theirs] = await t.client`SELECT activity FROM attribution_record WHERE claude_session_id = ${S} AND teammate_id = ${THEM}::uuid`
    expect(theirs).toEqual({ activity: TAG })
  })

  it('puts the earlier label back from the migration on; the time since the reclassify, late rows included, is not given', async () => {
    const S = await stuck({ source: 'orchestrator', activity: 'Development', useCase: 'bug fix', item: 'repo#1' })
    await migrate()
    expect(await usedNow(S)).toMatchObject({ activity: 'Development', useCase: 'bug fix', workItem: 'repo#1', workSource: 'orchestrator' })
    expect(await lateRow(S, 4.5)).toMatchObject({ activity: null, useCase: null, workItem: 'repo#1' })
    expect(await lateRow(S, 5.25)).toMatchObject({ activity: TAG, workItem: 'repo#1', workSource: 'person' })
    expect((await ledger(S))[1]).toEqual({ activity: null, work_source: null, work_item: 'repo#1' })
    const repos = await t.client`SELECT DISTINCT repo_fingerprint FROM work_stretch WHERE claude_session_id = ${S} AND ts_from >= ${ago(RECLASSIFIED)}::timestamptz`
    expect([...repos]).toEqual([{ repo_fingerprint: REPO }])
  })

  it("puts the person's own earlier choice back as theirs", async () => {
    const S = await stuck({ source: 'person', activity: 'Design', item: 'repo#2' })
    await migrate()
    expect(await usedNow(S)).toMatchObject({ activity: 'Design', workItem: 'repo#2', workSource: 'person' })
    expect(await lateRow(S, 4.5)).toMatchObject({ activity: null })
  })

  it('an earlier Release comes back as unlabelled, so the work item does not read as delivered', async () => {
    const S = await stuck({ source: 'orchestrator', activity: 'Release', useCase: 'deploy', item: 'repo#3' })
    await migrate()
    expect(await usedNow(S)).toMatchObject({ activity: null, useCase: null, workItem: 'repo#3' })
    expect(await t.client`SELECT 1 FROM work_stretch WHERE claude_session_id = ${S} AND lower(activity) = 'release'`).toHaveLength(0)
  })

  it('finds an earlier label that was set before the first request, which the old relabel left as it was', async () => {
    const S = await stuck()
    await labelled(S, 6.5, { source: 'orchestrator', activity: 'Development' })
    await migrate()
    expect(await usedNow(S)).toMatchObject({ activity: 'Development', workSource: 'orchestrator' })
  })

  it('leaves a session alone when the person set a stretch after the reclassify', async () => {
    const S = await stuck()
    await labelled(S, 4.5, { source: 'person', activity: TAG })
    const before = await everything(S)
    await migrate()
    expect(await everything(S)).toEqual(before)
  })

  it('keeps the usage and the own tag when the person tagged the session the same way again afterwards', async () => {
    const S = await stuck()
    await audit('session-tagged', 'mcp-tag-session', S, ago(4.5), { claude_session_id: S, activity: TAG })
    await migrate()
    expect((await ledger(S)).map((r) => r.activity)).toEqual([TAG, TAG])
    expect(await ownTag(S)).toEqual([{ activity: TAG, project_id: null }])
    expect(await usedNow(S)).toMatchObject({ activity: TAG })
  })

  it("a tag chosen again afterwards is not overruled by the person's own earlier label", async () => {
    const S = await stuck({ source: 'person', activity: 'Design', item: 'W-9' })
    await audit('session-tagged', 'mcp-tag-session', S, ago(4.5), { claude_session_id: S, activity: TAG })
    await migrate()
    expect(await usedNow(S)).toMatchObject({ activity: TAG, workItem: 'W-9' })
  })

  it.each<[string, Label | undefined, boolean]>([
    ["the person's own earlier label", { source: 'person', activity: 'Design', item: 'W-10' }, false],
    ["an orchestrator's earlier label", { source: 'orchestrator', activity: 'Development', item: 'W-10' }, false],
    ['no earlier label', undefined, false],
    ['the same tag chosen again in between', undefined, true],
  ])('another activity chosen afterwards holds, over %s, for the usage since and all that follows', async (_what, before, again) => {
    const S = await stuck(before)
    if (again) await audit('session-tagged', 'mcp-tag-session', S, ago(4.7), { claude_session_id: S, activity: TAG })
    await t.client`UPDATE session_assignment SET activity = 'Testing' WHERE claude_session_id = ${S}`
    await audit('session-tagged', 'mcp-tag-session', S, ago(4.5), { claude_session_id: S, activity: 'Testing' })
    await migrate()
    expect((await ledger(S)).map((r) => r.activity)).toEqual([TAG, 'Testing'])
    expect(await ownTag(S)).toEqual([{ activity: 'Testing', project_id: null }])
    expect(await usedNow(S)).toMatchObject({ activity: 'Testing', workItem: before?.item ?? null })
    expect(await lateRow(S, 4.2)).toMatchObject({ activity: 'Testing' })
  })

  it.each<[string, boolean, Label | undefined, string | null]>([
    ['with no tag in between', false, undefined, null],
    ['after the same tag was chosen again', true, undefined, null],
    ["after the same tag was chosen again, over the person's own earlier label", true, { source: 'person', activity: 'Design' }, 'Design'],
  ])('an activity cleared afterwards leaves none of the tag, %s', async (_what, again, before, follows) => {
    const S = await stuck(before)
    if (again) await audit('session-tagged', 'mcp-tag-session', S, ago(4.7), { claude_session_id: S, activity: TAG })
    await t.client`DELETE FROM session_assignment WHERE claude_session_id = ${S}`
    await audit('session-tagged', 'mcp-tag-session', S, ago(4.5), { claude_session_id: S, activity: null })
    await migrate()
    expect((await ledger(S)).map((r) => r.activity)).toEqual([TAG, null])
    expect(await ownTag(S)).toEqual([])
    expect(await lateRow(S, 4.2)).toMatchObject({ activity: null })
    expect(await usedNow(S)).toMatchObject({ activity: follows })
  })

  it.each<[string, (string | null)[], string | null]>([
    ['a tag from before the reclassify', ['Design'], 'Design'],
    ['the last of two', ['Design', 'Research'], 'Research'],
    ['a tag cleared before it', ['Design', null], null],
  ])('puts back %s, with its project left as it is', async (_what, tags, own) => {
    const S = await stuck()
    await t.client`UPDATE session_assignment SET project_id = ${P_A}::uuid WHERE claude_session_id = ${S}`
    for (const [i, activity] of tags.entries()) await audit('session-tagged', 'me-sessions-assign', S, ago(5.4 - i * 0.1), { claude_session_id: S, activity })
    await migrate()
    expect((await ledger(S)).map((r) => r.activity)).toEqual([TAG, own])
    expect(await ownTag(S)).toEqual([{ activity: own, project_id: P_A }])
    expect(await usedNow(S)).toMatchObject({ activity: own })
  })

  it('a project-only move between two reclassifies is not taken for the tag from before them', async () => {
    const S = await stuck(undefined, USED_AGAIN, 'Design')
    await audit('session-tagged', 'home-repo-group', S, ago(4.5), { claude_session_id: S, activity: TAG, project_id: P_A })
    await audit('session-tagged', 'mcp-reclassify-sessions', S, ago(3), { claude_session_id: S, activity: TAG })
    await audit('sessions-reclassified', 'mcp-reclassify-sessions', null, ago(3), { reason: 'y', session_ids: [S], activity: TAG })
    await usage(S, 2, TAG, 'person', null)
    await migrate()
    expect((await ledger(S)).map((r) => r.activity)).toEqual([TAG, TAG, 'Design'])
    expect(await ownTag(S)).toEqual([{ activity: 'Design', project_id: null }])
  })

  it('a later project-only move is not taken for a choice of activity, and its project stays', async () => {
    const S = await stuck()
    await t.client`UPDATE session_assignment SET project_id = ${P_A}::uuid WHERE claude_session_id = ${S}`
    await audit('session-tagged', 'mcp-worklist-bulk', S, ago(4.5), { claude_session_id: S, activity: TAG, project_id: P_A })
    await migrate()
    expect((await ledger(S)).map((r) => r.activity)).toEqual([TAG, null])
    expect(await ownTag(S)).toEqual([{ activity: null, project_id: P_A }])
  })

  it('goes by the latest reclassify: usage between two of them keeps the second tag', async () => {
    const S = await stuck()
    await audit('sessions-reclassified', 'mcp-reclassify-sessions', null, ago(3), { reason: 'y', session_ids: [S], activity: TAG })
    await usage(S, 2, TAG, 'person', null)
    await migrate()
    expect((await ledger(S)).map((r) => r.activity)).toEqual([TAG, TAG, null])
  })

  it('leaves days below the archive floor as they are', async () => {
    const S = await stuck()
    await usage(S, 1, TAG, 'person', null)
    await t.client`UPDATE provider_usage_archive_state SET archived_through = ${ago(2).slice(0, 10)}::date WHERE id = 'singleton'`
    try {
      await migrate()
    } finally {
      await t.client`UPDATE provider_usage_archive_state SET archived_through = NULL WHERE id = 'singleton'`
    }
    expect((await ledger(S)).map((r) => r.activity)).toEqual([TAG, TAG, null])
  })

  it('leaves a session the new app reclassified alone, even when the label it put back is the same tag', async () => {
    const S = await stuck()
    await t.client`UPDATE work_stretch SET ts_from = 'epoch'::timestamptz WHERE claude_session_id = ${S}`
    await stretch(S, RECLASSIFIED, { source: 'person', activity: TAG })
    const before = await everything(S)
    await migrate()
    expect(await everything(S)).toEqual(before)
  })

  it('changes nothing when it runs again', async () => {
    const sessions = [
      await stuck(),
      await stuck({ source: 'person', activity: TAG, item: 'repo#4' }),
      await stuck({ source: 'detection', activity: 'Development' }),
    ]
    await migrate()
    const before = await Promise.all(sessions.map(everything))
    await migrate()
    expect(await Promise.all(sessions.map(everything))).toEqual(before)
  })

  it('every stored total that carries the activity follows on its next run', async () => {
    // why(invariant): a day no other test here writes, older than the days both workers always rebuild, so only this session's ts_recorded can bring it back
    const usedAgain = 3
    const S = await stuck(undefined, usedAgain)
    const day = ago(usedAgain).slice(0, 10)
    const totals = async () => {
      const [r] = await t.client<{ usage: string | null; session: string | null; spend: string | null; ledger: string | null }[]>`
        SELECT (SELECT SUM(cost_usd)::text FROM usage_rollup_daily WHERE teammate_id = ${ME}::uuid AND day = ${day}::date AND activity = ${TAG}) AS usage,
               (SELECT SUM(cost_usd)::text FROM usage_session_daily WHERE session_key = ${S} AND teammate_id = ${ME}::uuid AND day = ${day}::date AND activity = ${TAG}) AS session,
               (SELECT SUM(total_cost_usd)::text FROM spend_rollup_daily
                 WHERE teammate_id = ${ME}::uuid AND period_start = ${day}::timestamp AT TIME ZONE 'UTC' AND activity = ${TAG}) AS spend,
               (SELECT SUM(cost_usd)::text FROM attribution_record
                 WHERE teammate_id = ${ME}::uuid AND (ts_event AT TIME ZONE 'UTC')::date = ${day}::date AND activity = ${TAG}) AS ledger`
      return r!
    }
    await buildUsageRollup(t.db)
    await runAggregateRollup(t.db)
    await t.client`INSERT INTO worker_run (worker_name, started_at, finished_at, status, result)
      VALUES ('aggregate-rollup', now(), now(), 'success', '{"backfillComplete": true}'::jsonb)`
    const before = await totals()
    expect(Number(before.session)).toBe(1)
    expect(Number(before.usage)).toBe(Number(before.ledger))
    expect(Number(before.spend)).toBe(Number(before.ledger))

    await migrate()
    await runUsageRollup(t.db)
    await runAggregateRollup(t.db)
    const after = await totals()
    expect(after.session).toBeNull()
    expect(Number(after.ledger ?? 0)).toBe(Number(before.ledger) - 1)
    expect(Number(after.usage ?? 0)).toBe(Number(after.ledger ?? 0))
    expect(Number(after.spend ?? 0)).toBe(Number(after.ledger ?? 0))
  })
})

// why(invariant): the whole state table, through the app's own tag and label calls, so the states are the ones the app really leaves. Whatever was done after the reclassify and before the upgrade, the person's last word on the tag decides: the usage since, usage from that time that arrives late, and new usage all follow it.
describe('0270 after every sequence of tag, same tag again, other tag, clear and detection', () => {
  const OTHER = 'Testing'
  const DETECTED = 'Research'
  const OPS = ['same', 'other', 'clear', 'detect'] as const
  type Op = (typeof OPS)[number]
  type Shown = Pick<Label, 'source'> & { activity: string | null }

  const EARLIER: [string, Label | undefined][] = [
    ['no label', undefined],
    ["the person's own label", { source: 'person', activity: 'Design', item: 'W-1' }],
    ["an orchestrator's label", { source: 'orchestrator', activity: 'Development', item: 'W-1' }],
    ["detection's label", { source: 'detection', activity: 'Development', item: 'W-1' }],
    ["an orchestrator's Release", { source: 'orchestrator', activity: 'Release', item: 'W-1' }],
  ]
  const UNLABELLED: Shown = { source: 'detection', activity: null }

  const apply = async (session: string, op: Op) =>
    t.db.transaction(async (tx) => {
      if (op === 'detect') {
        return setWorkTx(tx as never, { teammateId: ME, regionId: R1 }, { session_id: session, activity: DETECTED, source: 'detection' } as SetWorkBody, { actorSystem: 'mcp-set-work', now: new Date() })
      }
      const activityVal = op === 'same' ? TAG : op === 'other' ? OTHER : null
      return tagSessionTx(tx as never, ME, session, { setProject: false, projectVal: null, setActivity: true, activityVal }, { actorSystem: 'mcp-tag-session' })
    })

  // why(invariant): the tag the person's last word leaves on the session; detection says nothing about it, and the reclassify itself is no word about what follows.
  const tagAfter = (seq: readonly Op[], start: string | null = null) =>
    seq.reduce<string | null>((own, op) => (op === 'same' ? TAG : op === 'other' ? OTHER : op === 'clear' ? null : own), start)
  // why(invariant): a person's label outranks a tag, so it comes back only when they chose no tag since; Release never does.
  const labelBack = (before: Label | undefined, chosen: string | null): Shown =>
    !before || before.activity === 'Release' || (before.source === 'person' && chosen !== null) ? UNLABELLED : before
  const newUsage = (own: string | null, label: Shown) => (label.source === 'person' ? label.activity : (own ?? label.activity))

  const BEFORE_UPGRADE: Op[][] = [[], ...OPS.map((a) => [a]), ...OPS.flatMap((a) => OPS.map((b) => [a, b]))]

  beforeAll(async () => {
    await t.client.unsafe(`
      UPDATE governance_setting SET value_numeric = 1 WHERE key = 'work.detection_source' AND scope_type = 'platform';
      UPDATE governance_setting SET value_numeric = 0 WHERE key = 'work.detection_on_from'`)
  })

  const TAGGED_BEFORE = 'Planning'
  it.each(EARLIER.flatMap(([what, before]) => [
    [what, before, undefined] as const,
    [`${what} and a tag from before the reclassify`, before, TAGGED_BEFORE] as const,
  ]))('before the upgrade, over %s', async (_what, before, taggedBefore) => {
    const cases: { seq: Op[]; session: string }[] = []
    for (const seq of BEFORE_UPGRADE) {
      const session = await stuck(before, USED_AGAIN, taggedBefore)
      for (const op of seq) {
        const done = await apply(session, op)
        if (op === 'detect') expect(done, 'the old state refuses detection').toMatchObject({ applied: false, reason: 'overruled' })
      }
      cases.push({ seq, session })
    }
    await migrate()
    for (const { seq, session } of cases) {
      const own = tagAfter(seq, taggedBefore)
      const chosen = seq.some((op) => op !== 'detect') ? own : null
      const got = {
        usage: (await ledger(session)).map((r) => r.activity),
        tag: (await ownTag(session))[0]?.activity ?? null,
        late: (await lateRow(session, 4.5)).activity,
        next: (await usedNow(session)).activity,
      }
      expect(got, seq.join(', ') || 'nothing').toEqual({ usage: [TAG, own], tag: own, late: own, next: newUsage(own, labelBack(before, chosen)) })
    }
    const settled = await Promise.all(cases.map((c) => everything(c.session)))
    await migrate()
    expect(await Promise.all(cases.map((c) => everything(c.session)))).toEqual(settled)
  }, 120_000)

  it.each(EARLIER)('after the upgrade, over %s, the session takes tags and labels as any other', async (_what, before) => {
    const cases: { first: Op | null; then: Op; session: string }[] = []
    for (const first of [null, 'same', 'other', 'clear'] as const) {
      for (const then of OPS) {
        const session = await stuck(before)
        if (first) await apply(session, first)
        cases.push({ first, then, session })
      }
    }
    await migrate()
    for (const { first, then, session } of cases) {
      const own = tagAfter(first ? [first] : [])
      const back = labelBack(before, own)
      const heard = back.source === 'detection'
      const done = await apply(session, then)
      const what = `${first ?? 'nothing'}, upgrade, ${then}`
      if (then === 'detect') expect(done, what).toMatchObject({ applied: heard })
      const label: Shown = then === 'detect' && heard ? { source: 'detection', activity: DETECTED } : back
      const left = tagAfter([then], own)
      const got = { usage: (await ledger(session)).map((r) => r.activity), late: (await lateRow(session, 4.5)).activity, next: (await usedNow(session)).activity }
      expect(got, what).toEqual({ usage: [TAG, left], late: left, next: newUsage(left, label) })
    }
  }, 120_000)
})
