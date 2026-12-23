// @vitest-environment node
import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import { startTestDb, stopTestDb, type TestDb } from '../helpers/db'
import { connectDirect } from '../../helpers/mcp-rpc'
import type { BearerTeammate } from '../../../server/auth/oauth-bearer'
import { applySessionWork, loadSessionWork } from '../../../server/work/join'
import { setWorkTx } from '../../../server/work/set-work'
import { tagSessionTx } from '../../../server/utils/tag-session'
import type { SetWorkBody, WorkSource } from '../../../shared/work/stretch'

let t: TestDb

const id = (n: number) => `9a1e0000-0000-4000-8000-${String(n).padStart(12, '0')}`
const R1 = id(0xa1)
const BU1 = id(0xb1)
const ME = id(0xc1)
const THEM = id(0xc2)
const INST = id(0xd1)
const INST_THEM = id(0xd2)
const P_A = id(0xe1)
const P_B = id(0xe2)
const P_END = id(0xe3)

const FORMS = { era: 'modern' as const, clientCapabilities: { elicitation: { form: {} } } }
const NO_FORMS = { era: 'modern' as const, clientCapabilities: {} }

const who = (teammateId: string): BearerTeammate => ({
  teammateId,
  email: `${teammateId.slice(-2)}@reclass.test`,
  displayName: 'Reclass Tester',
  role: 'developer',
  regionId: R1,
  orgPath: 'rc1.bu',
  scope: 'tokenscope.read tokenscope.tag',
  instanceId: null,
  clientId: 'reclass-test',
})
const connect = (teammateId: string, opts: typeof FORMS | typeof NO_FORMS) => connectDirect(t.db as never, who(teammateId), opts)
const body = (r: { content: Array<{ text: string }> }) => JSON.parse(r.content[0]!.text)
const formOf = (r: { inputRequests?: Record<string, unknown> }) =>
  (r.inputRequests!['confirm_groups'] as { params: { requestedSchema: { properties: Record<string, { description: string; default?: unknown; oneOf?: Array<{ const: string; title: string }> }> } } }).params.requestedSchema.properties
const accept = (g: Record<string, unknown>) => ({ confirm_groups: { action: 'accept', content: g } })

async function row(session: string, teammate: string, inst: string, project: string | null, usd: string, ago: string, activity: string | null = null) {
  await t.client.unsafe(`
    INSERT INTO attribution_record (instance_id, claude_session_id, teammate_id, project_id, region_id, org_unit_id,
      cost_owning_unit_id, tool, model, token_type, tokens, cost_usd, fidelity_tier, cost_basis, ts_event, activity)
    VALUES ('${inst}', '${session}', '${teammate}', ${project ? `'${project}'` : 'NULL'}, '${R1}', '${BU1}', '${BU1}',
      'claude-code', 'claude-sonnet-4-7', 'input', 1000, ${usd}, 'tier-1', 'estimated', now() - interval '${ago}', ${activity ? `'${activity}'` : 'NULL'})`)
}

const projectsOf = async (conv: string) =>
  (await t.client<{ p: string | null }[]>`SELECT DISTINCT project_id::text AS p FROM attribution_record WHERE claude_session_id = ${conv}`).map((r) => r.p)

async function audit(type: string) {
  return t.client<{ payload: Record<string, unknown> }[]>`SELECT payload FROM audit_event WHERE event_type = ${type} ORDER BY ts_recorded`
}

beforeAll(async () => {
  t = await startTestDb()
  process.env.DATABASE_URL = t.url
  process.env.NUXT_HMAC_SESSION_KEY = 'mcp-reclassify-test-hmac-key-padded-well-beyond-32'
  await t.client.unsafe(`
    INSERT INTO region (id, code, display_name) VALUES ('${R1}', 'rc1', 'Reclass One');
    INSERT INTO org_unit (id, region_id, path, code, display_name, unit_type, is_cost_owning_unit)
      VALUES ('${BU1}', '${R1}', 'rc1.bu'::ltree, 'rc1-bu', 'Reclass BU', 'bu', true);
    INSERT INTO teammate (id, entra_oid, email, region_id, org_unit_id) VALUES
      ('${ME}', 'oid-rc-me', 'me@reclass.test', '${R1}', '${BU1}'),
      ('${THEM}', 'oid-rc-them', 'them@reclass.test', '${R1}', '${BU1}');
    INSERT INTO project (id, code, code_hash, display_name, type, region_id, cost_owning_unit_id, end_date) VALUES
      ('${P_A}', 'RC-A', 'h-rc-a', 'Reclass Alpha', 'billable', '${R1}', '${BU1}', NULL),
      ('${P_B}', 'RC-B', 'h-rc-b', 'Reclass Beta', 'billable', '${R1}', '${BU1}', NULL),
      ('${P_END}', 'RC-E', 'h-rc-e', 'Reclass Ended', 'billable', '${R1}', '${BU1}', now() - interval '30 days');
    INSERT INTO project_assignment (project_id, teammate_id, effective) VALUES
      ('${P_A}', '${ME}', '[2026-01-01, 2099-01-01)'::tstzrange),
      ('${P_B}', '${ME}', '[2026-01-01, 2099-01-01)'::tstzrange),
      ('${P_END}', '${ME}', '[2026-01-01, 2099-01-01)'::tstzrange);
    INSERT INTO activity_type (region_id, label, is_standard, sort_order) VALUES (NULL, 'shared-coding', true, 1);
    INSERT INTO instance_attestation (instance_id, principal_oid, principal_email, teammate_id, project_code_hash, raw_project_code,
       tool, session_token_hash, ts_start, region_id, org_unit_id, cost_owning_unit_id, display_name) VALUES
      ('${INST}', 'oid-rc-me', 'me@reclass.test', '${ME}', 'h-rc-a', 'RC-A', 'claude-code', 'hashRC1', now() - interval '20 days', '${R1}', '${BU1}', '${BU1}', 'Laptop One'),
      ('${INST_THEM}', 'oid-rc-them', 'them@reclass.test', '${THEM}', 'h-rc-a', 'RC-A', 'claude-code', 'hashRC2', now() - interval '20 days', '${R1}', '${BU1}', '${BU1}', 'Theirs');
  `)
}, 180_000)

afterAll(async () => {
  await stopTestDb(t)
}, 30_000)

describe('list_recent_sessions', () => {
  it('lists only my sessions, across devices, with budget, cost, device and the window', async () => {
    await row('rc-list-mine', ME, INST, P_A, '4.000000', '3 hours', 'Development')
    await row('rc-list-mine', ME, INST, null, '1.000000', '2 hours')
    await row('rc-list-theirs', THEM, INST_THEM, P_A, '9.000000', '3 hours')
    await row('rc-list-old', ME, INST, P_A, '2.000000', '9 days')
    const c = await connect(ME, FORMS)
    const out = body(await c.callTool({ name: 'list_recent_sessions', arguments: {} }))
    const ids = out.sessions.map((s: { session_id: string }) => s.session_id)
    expect(ids).toContain('rc-list-mine')
    expect(ids).not.toContain('rc-list-theirs')
    expect(ids).not.toContain('rc-list-old')
    const mine = out.sessions.find((s: { session_id: string }) => s.session_id === 'rc-list-mine')
    expect(Number(mine.cost_usd)).toBe(5)
    expect(mine.instance.display_name).toBe('Laptop One')
    expect(mine.budgets[0]).toMatchObject({ code: 'RC-A', name: 'Reclass Alpha' })
    expect(mine.budgets.map((b: { project_id: string | null }) => b.project_id)).toContain(null)
    expect(mine.below_archive_floor).toBe(false)
    expect(out.more).toBe(false)
  })
})

describe('reclassify_sessions: money groups', () => {
  it('asks once for a group of three moves, moves nothing until approved, then audits one event', async () => {
    for (const s of ['rc-g1-a', 'rc-g1-b', 'rc-g1-c']) await row(s, ME, INST, P_A, '10.000000', '5 hours')
    const c = await connect(ME, FORMS)
    const args = { groups: [{ reason: 'Beta work', project_id: P_B, session_ids: ['rc-g1-a', 'rc-g1-b', 'rc-g1-c'] }] }
    const ask = await c.callTool({ name: 'reclassify_sessions', arguments: args })
    expect(ask.resultType).toBe('input_required')
    expect(Object.keys(ask.inputRequests!)).toEqual(['confirm_groups'])
    const props = formOf(ask)
    expect(Object.keys(props)).toEqual(['g0'])
    expect(props.g0!.description).toContain('$30.00')
    expect(props.g0!.description).toContain('Reclass Alpha')
    expect(await projectsOf('rc-g1-a')).toEqual([P_A])

    const done = await c.callTool({ name: 'reclassify_sessions', arguments: args, requestState: ask.requestState, inputResponses: accept({ g0: 'move' }) })
    const report = body(done)
    expect(report.groups[0]).toMatchObject({ applied: 3, skipped: [] })
    expect(await projectsOf('rc-g1-b')).toEqual([P_B])
    const events = (await audit('sessions-reclassified')).filter((e) => e.payload.reason === 'Beta work')
    expect(events).toHaveLength(1)
    expect(events[0]!.payload.session_ids).toEqual(['rc-g1-a', 'rc-g1-b', 'rc-g1-c'])
    expect(events[0]!.payload.to_project_id).toBe(P_B)
    const tagged = (await audit('session-tagged')).filter((e) => e.payload.claude_session_id === 'rc-g1-a')
    expect(tagged[0]!.payload.previous_project_id).toBe(P_A)
  })

  it('one form carries every group; a declined group stays where it is', async () => {
    await row('rc-g2-a', ME, INST, P_A, '6.000000', '5 hours')
    await row('rc-g2-b', ME, INST, P_A, '7.000000', '5 hours')
    const c = await connect(ME, FORMS)
    const args = {
      groups: [
        { reason: 'first', project_id: P_B, session_ids: ['rc-g2-a'] },
        { reason: 'second', project_id: P_B, session_ids: ['rc-g2-b'] },
      ],
    }
    const ask = await c.callTool({ name: 'reclassify_sessions', arguments: args })
    expect(Object.keys(formOf(ask))).toEqual(['g0', 'g1'])
    const done = body(await c.callTool({ name: 'reclassify_sessions', arguments: args, requestState: ask.requestState, inputResponses: accept({ g0: 'move', g1: 'leave' }) }))
    expect(done.groups[0].applied).toBe(1)
    expect(done.groups[1]).toMatchObject({ applied: 0, declined: true })
    expect(await projectsOf('rc-g2-a')).toEqual([P_B])
    expect(await projectsOf('rc-g2-b')).toEqual([P_A])
  })

  it('asks again when the amount changed between the question and the answer', async () => {
    await row('rc-chg', ME, INST, P_A, '5.000000', '5 hours')
    const c = await connect(ME, FORMS)
    const args = { groups: [{ reason: 'changing', project_id: P_B, session_ids: ['rc-chg'] }] }
    const ask = await c.callTool({ name: 'reclassify_sessions', arguments: args })
    await row('rc-chg', ME, INST, P_A, '3.000000', '4 hours')
    const again = await c.callTool({ name: 'reclassify_sessions', arguments: args, requestState: ask.requestState, inputResponses: accept({ g0: 'move' }) })
    expect(again.resultType).toBe('input_required')
    expect(formOf(again).g0!.description).toContain('$8.00')
    expect(await projectsOf('rc-chg')).toEqual([P_A])
    const done = body(await c.callTool({ name: 'reclassify_sessions', arguments: args, requestState: again.requestState, inputResponses: accept({ g0: 'move' }) }))
    expect(done.groups[0].applied).toBe(1)
    expect(await projectsOf('rc-chg')).toEqual([P_B])
  })

  it('a cancelled form moves nothing', async () => {
    await row('rc-cancel', ME, INST, P_A, '5.000000', '5 hours')
    const c = await connect(ME, FORMS)
    const args = { groups: [{ reason: 'cancel', project_id: P_B, session_ids: ['rc-cancel'] }] }
    const ask = await c.callTool({ name: 'reclassify_sessions', arguments: args })
    const out = body(await c.callTool({ name: 'reclassify_sessions', arguments: args, requestState: ask.requestState, inputResponses: { confirm_groups: { action: 'cancel' } } }))
    expect(out.groups[0]).toMatchObject({ applied: 0, declined: true })
    expect(await projectsOf('rc-cancel')).toEqual([P_A])
  })

  it('each group offers Move or Leave where it is, defaulting to Move; Leave on every group is a clear decline, not asked again', async () => {
    await row('rc-leave-a', ME, INST, P_A, '5.000000', '5 hours')
    await row('rc-leave-b', ME, INST, P_A, '6.000000', '5 hours')
    const c = await connect(ME, FORMS)
    const args = {
      groups: [
        { reason: 'leave a', project_id: P_B, session_ids: ['rc-leave-a'] },
        { reason: 'leave b', project_id: P_B, session_ids: ['rc-leave-b'] },
      ],
    }
    const ask = await c.callTool({ name: 'reclassify_sessions', arguments: args })
    const g0 = formOf(ask).g0!
    expect(g0.default).toBe('move')
    expect(g0.oneOf).toEqual([{ const: 'move', title: 'Move' }, { const: 'leave', title: 'Leave where it is' }])
    const done = body(await c.callTool({ name: 'reclassify_sessions', arguments: args, requestState: ask.requestState, inputResponses: accept({ g0: 'leave', g1: 'leave' }) }))
    expect(done.groups.map((g: { declined?: boolean }) => g.declined)).toEqual([true, true])
    expect(await projectsOf('rc-leave-a')).toEqual([P_A])
  })

  it('an answer that leaves a group out or does not parse is asked again, then a valid retry moves', async () => {
    await row('rc-unclear-a', ME, INST, P_A, '5.000000', '5 hours')
    await row('rc-unclear-b', ME, INST, P_A, '6.000000', '5 hours')
    const c = await connect(ME, FORMS)
    const args = {
      groups: [
        { reason: 'unclear a', project_id: P_B, session_ids: ['rc-unclear-a'] },
        { reason: 'unclear b', project_id: P_B, session_ids: ['rc-unclear-b'] },
      ],
    }
    let state = (await c.callTool({ name: 'reclassify_sessions', arguments: args })).requestState
    for (const answer of [accept({ g0: 'move' }), accept({ g0: true, g1: true })]) {
      const again = await c.callTool({ name: 'reclassify_sessions', arguments: args, requestState: state, inputResponses: answer })
      expect(again.resultType).toBe('input_required')
      expect((again.inputRequests!['confirm_groups'] as { params: { message: string } }).params.message).toContain('could not be read')
      expect(Object.keys(formOf(again))).toEqual(['g0', 'g1'])
      expect(await projectsOf('rc-unclear-a')).toEqual([P_A])
      state = again.requestState
    }
    const done = body(await c.callTool({ name: 'reclassify_sessions', arguments: args, requestState: state, inputResponses: accept({ g0: 'move', g1: 'leave' }) }))
    expect(done.groups[0]).toMatchObject({ applied: 1 })
    expect(done.groups[1]).toMatchObject({ applied: 0, declined: true })
    expect(await projectsOf('rc-unclear-a')).toEqual([P_B])
    expect(await projectsOf('rc-unclear-b')).toEqual([P_A])
  })

  it('after two re-asks an unreadable answer ends the call: those groups are not confirmed, stay put and are audited', async () => {
    await row('rc-cap', ME, INST, P_A, '5.000000', '5 hours')
    const c = await connect(ME, FORMS)
    const args = { groups: [{ reason: 'cap', project_id: P_B, session_ids: ['rc-cap'] }] }
    let state = (await c.callTool({ name: 'reclassify_sessions', arguments: args })).requestState
    for (let i = 0; i < 2; i++) {
      const again = await c.callTool({ name: 'reclassify_sessions', arguments: args, requestState: state, inputResponses: { confirm_groups: { action: 'accept' } } })
      expect(again.resultType).toBe('input_required')
      state = again.requestState
    }
    const out = body(await c.callTool({ name: 'reclassify_sessions', arguments: args, requestState: state, inputResponses: { confirm_groups: { action: 'accept' } } }))
    expect(out.groups[0]).toMatchObject({ applied: 0, not_confirmed: true })
    expect(out.groups[0].declined).toBeUndefined()
    expect(await projectsOf('rc-cap')).toEqual([P_A])
    const ev = (await audit('sessions-reclassify-declined')).filter((e) => e.payload.reason === 'cap')
    expect(ev).toHaveLength(1)
    expect(ev[0]!.payload).toMatchObject({ not_confirmed: true, session_ids: ['rc-cap'] })
  })

  it('amounts that keep changing count toward the cap too: after two repeats the group is not confirmed', async () => {
    await row('rc-live', ME, INST, P_A, '5.000000', '5 hours')
    const c = await connect(ME, FORMS)
    const args = { groups: [{ reason: 'live', project_id: P_B, session_ids: ['rc-live'] }] }
    let state = (await c.callTool({ name: 'reclassify_sessions', arguments: args })).requestState
    for (let i = 0; i < 2; i++) {
      await row('rc-live', ME, INST, P_A, '1.000000', `${4 - i} hours`)
      const again = await c.callTool({ name: 'reclassify_sessions', arguments: args, requestState: state, inputResponses: accept({ g0: 'move' }) })
      expect(again.resultType).toBe('input_required')
      state = again.requestState
    }
    await row('rc-live', ME, INST, P_A, '1.000000', '1 hours')
    const out = body(await c.callTool({ name: 'reclassify_sessions', arguments: args, requestState: state, inputResponses: accept({ g0: 'move' }) }))
    expect(out.groups[0]).toMatchObject({ applied: 0, not_confirmed: true })
    expect(await projectsOf('rc-live')).toEqual([P_A])
  })

  it('applies Move for a moving group that is not the first', async () => {
    await row('rc-str-act', ME, INST, P_A, '1.000000', '5 hours')
    await row('rc-str-move', ME, INST, P_A, '4.000000', '5 hours')
    const c = await connect(ME, FORMS)
    const args = {
      groups: [
        { reason: 'activity first', activity: 'shared-coding', session_ids: ['rc-str-act'] },
        { reason: 'second moves', project_id: P_B, activity: 'shared-coding', session_ids: ['rc-str-move'] },
      ],
    }
    const ask = await c.callTool({ name: 'reclassify_sessions', arguments: args })
    expect(Object.keys(formOf(ask))).toEqual(['g1'])
    const done = body(await c.callTool({ name: 'reclassify_sessions', arguments: args, requestState: ask.requestState, inputResponses: accept({ g1: 'move' }) }))
    expect(done.groups[1]).toMatchObject({ applied: 1, activity: 'Shared-Coding' })
    expect(await projectsOf('rc-str-move')).toEqual([P_B])
  })

  it('a declined group leaves an audit record, so a lost reply cannot hide it', async () => {
    await row('rc-dec-a', ME, INST, P_A, '2.000000', '5 hours')
    await row('rc-dec-b', ME, INST, P_A, '3.000000', '5 hours')
    const c = await connect(ME, FORMS)
    const args = {
      groups: [
        { reason: 'kept yes', project_id: P_B, session_ids: ['rc-dec-a'] },
        { reason: 'kept no', project_id: P_B, session_ids: ['rc-dec-b'] },
      ],
    }
    const ask = await c.callTool({ name: 'reclassify_sessions', arguments: args })
    await c.callTool({ name: 'reclassify_sessions', arguments: args, requestState: ask.requestState, inputResponses: accept({ g0: 'move', g1: 'leave' }) })
    const declined = (await audit('sessions-reclassify-declined')).filter((e) => e.payload.reason === 'kept no')
    expect(declined).toHaveLength(1)
    expect(declined[0]!.payload).toMatchObject({ session_ids: ['rc-dec-b'], to_project_id: P_B })
    expect((await audit('sessions-reclassify-declined')).filter((e) => e.payload.reason === 'kept yes')).toHaveLength(0)
  })

  it('refuses a client without forms instead of moving money silently', async () => {
    await row('rc-noform', ME, INST, P_A, '5.000000', '5 hours')
    const c = await connect(ME, NO_FORMS)
    const res = await c.callTool({ name: 'reclassify_sessions', arguments: { groups: [{ reason: 'x', project_id: P_B, session_ids: ['rc-noform'] }] } })
    expect(res.isError).toBe(true)
    expect(res.content![0]!.text).toContain('cannot show the approval form')
    expect(await projectsOf('rc-noform')).toEqual([P_A])
  })

  it("skips another person's session, a missing one and an ended target, per session; unplaced spend needs no approval", async () => {
    await row('rc-theirs', THEM, INST_THEM, P_A, '5.000000', '5 hours')
    await row('rc-mine-ok', ME, INST, null, '2.000000', '5 hours')
    const c = await connect(ME, FORMS)
    const out = body(await c.callTool({
      name: 'reclassify_sessions',
      arguments: { groups: [{ reason: 'mixed', project_id: P_B, session_ids: ['rc-theirs', 'rc-nonexistent', 'rc-mine-ok'] }] },
    }))
    expect(out.groups[0].applied).toBe(1)
    expect(out.groups[0].skipped.map((s: { session_id: string }) => s.session_id).sort()).toEqual(['rc-nonexistent', 'rc-theirs'])
    expect(await projectsOf('rc-theirs')).toEqual([P_A])
    const ended = body(await c.callTool({ name: 'reclassify_sessions', arguments: { groups: [{ reason: 'ended', project_id: P_END, session_ids: ['rc-mine-ok'] }] } }))
    expect(ended.groups[0].applied).toBe(0)
    expect(ended.groups[0].skipped[0].reason).toContain('ended')
  })
})

describe('reclassify_sessions: activity', () => {
  it('needs no approval, and relabels the whole run as the person, up to 7 days back', async () => {
    await row('rc-act', ME, INST, P_A, '3.000000', '6 days', 'Review')
    await row('rc-act', ME, INST, P_A, '3.000000', '2 hours', 'Review')
    const c = await connect(ME, FORMS)
    const out = body(await c.callTool({ name: 'reclassify_sessions', arguments: { groups: [{ reason: 'it was coding', activity: 'shared-coding', session_ids: ['rc-act'] }] } }))
    expect(out.groups[0]).toMatchObject({ applied: 1, skipped: [] })
    const rows = await t.client<{ activity: string; work_source: string }[]>`SELECT activity, work_source FROM attribution_record WHERE claude_session_id = 'rc-act'`
    expect(rows).toHaveLength(2)
    for (const r of rows) expect(r).toEqual({ activity: 'Shared-Coding', work_source: 'person' })
    expect(await projectsOf('rc-act')).toEqual([P_A])
  })

  it('relabels the whole of a session used this week, from its first row, and later stretches with it', async () => {
    await row('rc-long', ME, INST, P_A, '3.000000', '9 days', 'Review')
    await row('rc-long', ME, INST, P_A, '3.000000', '1 hour', 'Review')
    await t.client.unsafe(`INSERT INTO work_stretch (teammate_id, claude_session_id, activity, work_item, source, ts_from)
      VALUES ('${ME}', 'rc-long', 'Review', 'repo#9', 'person', now() - interval '2 hours')`)
    const c = await connect(ME, FORMS)
    const out = body(await c.callTool({ name: 'reclassify_sessions', arguments: { groups: [{ reason: 'all coding', activity: 'shared-coding', session_ids: ['rc-long'] }] } }))
    expect(out.groups[0]).toMatchObject({ applied: 1, skipped: [] })
    const rows = await t.client<{ activity: string }[]>`SELECT activity FROM attribution_record WHERE claude_session_id = 'rc-long'`
    expect(rows.map((r) => r.activity)).toEqual(['Shared-Coding', 'Shared-Coding'])
    const later = await t.client<{ activity: string; work_item: string | null; source: string }[]>`
      SELECT activity, work_item, source FROM work_stretch WHERE claude_session_id = 'rc-long' AND ts_from > now() - interval '3 hours'
       ORDER BY ts_from, created_at`
    expect(later).toEqual([
      { activity: 'Shared-Coding', work_item: 'repo#9', source: 'person' },
      { activity: 'Review', work_item: 'repo#9', source: 'person' },
    ])
  })

  it('refuses a session that ended more than 7 days ago, and an unknown activity', async () => {
    await row('rc-act-old', ME, INST, P_A, '3.000000', '8 days', 'Review')
    await row('rc-act-bad', ME, INST, P_A, '3.000000', '1 hour', 'Review')
    const c = await connect(ME, FORMS)
    const out = body(await c.callTool({
      name: 'reclassify_sessions',
      arguments: { groups: [
        { reason: 'old', activity: 'shared-coding', session_ids: ['rc-act-old'] },
        { reason: 'nonsense', activity: 'not-a-thing', session_ids: ['rc-act-bad'] },
      ] },
    }))
    expect(out.groups[0]).toMatchObject({ applied: 0 })
    expect(out.groups[0].skipped[0].reason).toContain('7 days')
    expect(out.groups[1].refused).toContain('not an activity')
  })

  it("accepts a preset tag on a budget with that preset only: the target budget's, else each session's own", async () => {
    await t.client.unsafe(`UPDATE project SET activity_preset_id = (SELECT id FROM activity_preset WHERE key = 'software-delivery') WHERE id = '${P_B}'`)
    try {
      await row('rc-pre-in', ME, INST, null, '1.000000', '1 hour', 'Review')
      await row('rc-pre-on', ME, INST, P_B, '1.000000', '1 hour', 'Review')
      await row('rc-pre-off', ME, INST, P_A, '1.000000', '1 hour', 'Review')
      await row('rc-pre-a', ME, INST, null, '1.000000', '1 hour', 'Review')
      const c = await connect(ME, FORMS)
      const out = body(await c.callTool({
        name: 'reclassify_sessions',
        arguments: { groups: [
          { reason: 'bug onto B', project_id: P_B, activity: 'bug fix', session_ids: ['rc-pre-in'] },
          { reason: 'bugs where they are', activity: 'Bug Fix', session_ids: ['rc-pre-on', 'rc-pre-off'] },
          { reason: 'bug onto A', project_id: P_A, activity: 'Bug Fix', session_ids: ['rc-pre-a'] },
        ] },
      }))
      expect(out.groups[0]).toMatchObject({ applied: 1, activity: 'Bug Fix' })
      expect(out.groups[1]).toMatchObject({ applied: 1 })
      expect(out.groups[1].skipped).toEqual([{ session_id: 'rc-pre-off', reason: expect.stringContaining("this session's budget") }])
      expect(out.groups[2].refused).toContain('not an activity')
    } finally {
      await t.client.unsafe(`UPDATE project SET activity_preset_id = NULL WHERE id = '${P_B}'`)
    }
  })
})

interface Placed {
  claudeSessionId: string
  tsEvent: Date
  activity: string | null
  useCase?: string | null
  workItem?: string | null
  workSource?: string | null
}

describe('reclassify_sessions: what the session does next', () => {
  const HOUR = 3_600_000
  const PERSON = { activity: 'Shared-Coding', workSource: 'person' }

  const reclassify = async (session: string, extra: Record<string, unknown> = {}) => {
    const c = await connect(ME, FORMS)
    const out = body(await c.callTool({
      name: 'reclassify_sessions',
      arguments: { groups: [{ reason: 'it was coding', activity: 'shared-coding', session_ids: [session], ...extra }] },
    }))
    expect(out.groups[0]).toMatchObject({ applied: 1, skipped: [] })
  }
  // why(invariant): the joiner's own placement, so these assert what a new row is labelled, not only what the stretch table holds
  const usageAt = async (session: string, msFromNow: number): Promise<Placed> => {
    const values: Placed = { claudeSessionId: session, tsEvent: new Date(Date.now() + msFromNow), activity: null }
    applySessionWork([{ values }], await loadSessionWork(t.db as never, ME, [session]))
    return values
  }
  const usedAgain = (session: string) => usageAt(session, 60_000)
  const label = (session: string, source: WorkSource, activity: string) =>
    t.db.transaction((tx) =>
      setWorkTx(tx as never, { teammateId: ME, regionId: R1 }, { session_id: session, activity, source } as SetWorkBody, { actorSystem: 'test-work', now: new Date() }),
    )
  const earlier = (session: string, source: WorkSource, activity: string, useCase: string | null, item: string | null, ago = '2 hours') =>
    t.client`
      INSERT INTO work_stretch (teammate_id, claude_session_id, activity, use_case, work_item, source, ts_from)
      VALUES (${ME}::uuid, ${session}, ${activity}, ${useCase}, ${item}, ${source}, now() - ${ago}::interval)`
  const ledger = (session: string) =>
    t.client<{ activity: string | null; use_case: string | null; work_source: string | null }[]>`
      SELECT activity, use_case, work_source FROM attribution_record WHERE claude_session_id = ${session} ORDER BY ts_event`
  const ownTag = async (session: string) =>
    [...(await t.client<{ activity: string | null; project_id: string | null }[]>`
      SELECT activity, project_id::text AS project_id FROM session_assignment WHERE claude_session_id = ${session}`)]

  beforeAll(async () => {
    await t.client.unsafe(`
      UPDATE governance_setting SET value_numeric = 1 WHERE key IN ('work.detection_source', 'work.assistant_source') AND scope_type = 'platform';
      UPDATE governance_setting SET value_numeric = 0 WHERE key = 'work.detection_on_from'`)
  })

  it('with no earlier label, new usage is not given one, and each automatic label sent afterwards applies', async () => {
    const S = 'rc-next-none'
    await row(S, ME, INST, P_A, '3.000000', '3 hours')
    await reclassify(S)
    expect(await usedAgain(S)).toMatchObject({ activity: null, useCase: null, workItem: null })
    expect(await ownTag(S)).toEqual([])
    for (const source of ['detection', 'assistant', 'orchestrator'] as const) {
      expect(await label(S, source, 'Review')).toMatchObject({ applied: true })
      expect(await usedAgain(S)).toMatchObject({ activity: 'Review', workSource: source })
    }
    expect([...(await ledger(S))]).toEqual([{ activity: 'Shared-Coding', use_case: null, work_source: 'person' }])
  })

  it("with no earlier label, the folder's default activity comes back for new usage, and automatic labels still replace it", async () => {
    const S = 'rc-next-folder'
    await row(S, ME, INST, P_A, '3.000000', '3 hours', 'Design')
    await row(S, ME, INST, P_A, '3.000000', '1 hour', 'Testing')
    await reclassify(S)
    expect(await usedAgain(S)).toMatchObject({ activity: 'Testing', useCase: null, workItem: null, workSource: 'detection' })
    expect(await usageAt(S, -HOUR)).toMatchObject(PERSON)
    await reclassify(S, { activity: 'design' })
    expect(await usedAgain(S)).toMatchObject({ activity: 'Testing', workSource: 'detection' })
    for (const r of await ledger(S)) expect(r).toEqual({ activity: 'Design', use_case: null, work_source: 'person' })
    expect(await label(S, 'detection', 'Review')).toMatchObject({ applied: true })
    expect(await usedAgain(S)).toMatchObject({ activity: 'Review', workSource: 'detection' })
  })

  it.each(['detection', 'orchestrator'] as const)('an earlier %s label is back in force for new usage, and a later one replaces it', async (source) => {
    const S = `rc-next-${source}`
    await row(S, ME, INST, P_A, '3.000000', '3 hours')
    await row(S, ME, INST, P_A, '3.000000', '1 hour', 'Review')
    await earlier(S, source, 'Review', 'PR review', 'repo#7')
    await reclassify(S)
    expect(await usedAgain(S)).toMatchObject({ activity: 'Review', useCase: 'PR review', workItem: 'repo#7', workSource: source })
    expect(await label(S, source, 'Design')).toMatchObject({ applied: true })
    expect(await usedAgain(S)).toMatchObject({ activity: 'Design', workSource: source })
    for (const r of await ledger(S)) expect(r).toEqual({ activity: 'Shared-Coding', use_case: null, work_source: 'person' })
  })

  it("the person's own choice from /tokenscope:activity carries on, and still overrules automatic labels", async () => {
    const S = 'rc-next-person'
    await row(S, ME, INST, P_A, '3.000000', '1 hour', 'Design')
    await earlier(S, 'person', 'Design', null, 'repo#8')
    await reclassify(S)
    expect(await usedAgain(S)).toMatchObject({ activity: 'Design', workItem: 'repo#8', workSource: 'person' })
    expect(await label(S, 'orchestrator', 'Review')).toMatchObject({ applied: false, reason: 'overruled' })
    expect(await usageAt(S, -HOUR)).toMatchObject(PERSON)
  })

  it('a tag set with tag_session before stays the tag of new usage, and the past keeps the reclassified one', async () => {
    const S = 'rc-next-tagged'
    await row(S, ME, INST, P_A, '3.000000', '1 hour')
    await t.db.transaction((tx) =>
      tagSessionTx(tx as never, ME, S, { setProject: false, projectVal: null, setActivity: true, activityVal: 'Design' }, { actorSystem: 'test-tag' }),
    )
    await reclassify(S)
    expect(await ownTag(S)).toEqual([{ activity: 'Design', project_id: null }])
    expect(await usedAgain(S)).toMatchObject({ activity: 'Design' })
    expect((await ledger(S))[0]).toMatchObject({ activity: 'Shared-Coding', work_source: 'person' })
    // why(invariant): the row showed the tag, not a folder default, so clearing the tag later must leave nothing of it behind
    await t.db.transaction((tx) =>
      tagSessionTx(tx as never, ME, S, { setProject: false, projectVal: null, setActivity: true, activityVal: null }, { actorSystem: 'test-tag' }),
    )
    expect(await usedAgain(S)).toMatchObject({ activity: null })
  })

  it('a group that also moves the budget keeps the budget as the choice for new usage, not the activity', async () => {
    const S = 'rc-next-budget'
    await row(S, ME, INST, null, '3.000000', '1 hour')
    await reclassify(S, { project_id: P_B })
    expect(await ownTag(S)).toEqual([{ activity: null, project_id: P_B }])
    expect(await usedAgain(S)).toMatchObject({ activity: null })
  })

  it('reclassified twice: the second covers the time since the first, and the earlier label comes back again', async () => {
    const S = 'rc-next-twice'
    await row(S, ME, INST, P_A, '3.000000', '3 hours')
    await earlier(S, 'orchestrator', 'Review', null, 'repo#7')
    await reclassify(S)
    await reclassify(S, { activity: 'design' })
    expect(await usedAgain(S)).toMatchObject({ activity: 'Review', workItem: 'repo#7', workSource: 'orchestrator' })
    expect(await usageAt(S, -HOUR)).toMatchObject({ activity: 'Design', workSource: 'person' })
    expect(await label(S, 'orchestrator', 'Testing')).toMatchObject({ applied: true })
  })

  it('an earlier Release label comes back as unlabelled, so its work item no longer reads as delivered', async () => {
    const S = 'rc-next-release'
    await row(S, ME, INST, P_A, '3.000000', '1 hour', 'Release')
    await earlier(S, 'orchestrator', 'Release', 'deploy', 'repo#99')
    await reclassify(S)
    expect(await usedAgain(S)).toMatchObject({ activity: null, useCase: null, workItem: 'repo#99' })
    const released = await t.client`SELECT 1 FROM work_stretch WHERE work_item = 'repo#99' AND lower(activity) = 'release'`
    expect(released).toHaveLength(0)
  })

  it("a row that arrives late from before the reclassify takes the person's tag, even one older than every row and label known then", async () => {
    const S = 'rc-next-late'
    await row(S, ME, INST, P_A, '3.000000', '3 hours')
    await earlier(S, 'detection', 'Review', null, 'repo#7')
    await reclassify(S)
    expect(await usageAt(S, -HOUR)).toMatchObject({ ...PERSON, workItem: 'repo#7' })
    expect(await usageAt(S, -2.5 * HOUR)).toMatchObject({ ...PERSON, workItem: null })
    expect(await usageAt(S, -5 * HOUR)).toMatchObject({ ...PERSON, workItem: null })
  })

  it('a label set before the first request is covered too, and comes back', async () => {
    const S = 'rc-next-early'
    await earlier(S, 'orchestrator', 'Review', null, 'repo#7', '4 hours')
    await row(S, ME, INST, P_A, '3.000000', '3 hours')
    await reclassify(S)
    expect(await usageAt(S, -3.5 * HOUR)).toMatchObject({ ...PERSON, workItem: 'repo#7' })
    expect(await usedAgain(S)).toMatchObject({ activity: 'Review', workItem: 'repo#7', workSource: 'orchestrator' })
  })

  it('list_recent_sessions shows the past under the reclassified tag', async () => {
    const S = 'rc-next-list'
    await row(S, ME, INST, P_A, '3.000000', '1 hour', 'Review')
    await reclassify(S)
    const c = await connect(ME, FORMS)
    const out = body(await c.callTool({ name: 'list_recent_sessions', arguments: {} }))
    const mine = out.sessions.find((x: { session_id: string }) => x.session_id === S)
    expect(mine.activities.map((a: { activity: string | null }) => a.activity)).toEqual(['Shared-Coding'])
  })
})

describe('set_work reach', () => {
  it('lets the person reach back 7 days and keeps the other sources at 24 hours', async () => {
    const c = await connect(ME, FORMS)
    const at = (h: number) => new Date(Date.now() - h * 3_600_000).toISOString()
    const call = (source: string, from: string) =>
      c.callTool({ name: 'set_work', arguments: { session_id: 'rc-setwork', activity: 'shared-coding', source, from } })
    await row('rc-setwork', ME, INST, P_A, '1.000000', '1 hour')
    expect((await call('orchestrator', at(48))).isError).toBe(true)
    expect((await call('person', at(24 * 8))).isError).toBe(true)
    const ok = await call('person', at(24 * 6))
    expect(ok.isError).not.toBe(true)
    expect(body(ok).applied).toBe(true)
  })
})

describe('explain_spend', () => {
  it("a member sees only their own lines; the budget's project manager sees everyone's, by name, and the totals agree", async () => {
    await t.client.unsafe(`INSERT INTO project_assignment (project_id, teammate_id, effective) VALUES ('${P_B}', '${THEM}', '[2026-01-01, 2099-01-01)'::tstzrange)`)
    await row('ex-mine', ME, INST, P_B, '7.000000', '1 hours', 'shared-coding')
    await row('ex-theirs', THEM, INST_THEM, P_B, '11.000000', '1 hours')
    const explain = async () => body(await (await connect(ME, NO_FORMS)).callTool({ name: 'explain_spend', arguments: { project_code: 'RC-B' } }))
    const mine = await explain()
    expect(mine.viewer).toMatch(/member/)
    expect(JSON.stringify(mine)).not.toContain('ex-theirs')
    expect(mine.lines.find((l: { session_id?: string }) => l.session_id === 'ex-mine')).toMatchObject({ cost_usd: expect.stringMatching(/^7\./) })
    await t.client.unsafe(`UPDATE project_assignment SET role = 'manager' WHERE project_id = '${P_B}' AND teammate_id = '${ME}'`)
    try {
      const pm = await explain()
      expect(pm.viewer).toMatch(/project manager/)
      const theirs = pm.lines.find((l: { session_id?: string }) => l.session_id === 'ex-theirs')
      expect(theirs).toBeDefined()
      expect(typeof theirs.person).toBe('string')
      expect(Number(pm.total_usd)).toBeCloseTo(Number(mine.total_usd) + 11, 2)
    } finally {
      await t.client.unsafe(`UPDATE project_assignment SET role = 'member' WHERE project_id = '${P_B}' AND teammate_id = '${ME}'`)
    }
  })

  it('a budget the caller is not a member of is refused, the same as an unknown code', async () => {
    const c = await connect(THEM, NO_FORMS)
    const a = await c.callTool({ name: 'explain_spend', arguments: { project_code: 'RC-A' } })
    const b = await c.callTool({ name: 'explain_spend', arguments: { project_code: 'NO-SUCH' } })
    expect(a.isError).toBe(true)
    expect(b.isError).toBe(true)
    expect((a.content as Array<{ text: string }>)[0]!.text.replace('RC-A', 'X')).toBe((b.content as Array<{ text: string }>)[0]!.text.replace('NO-SUCH', 'X'))
  })
})
