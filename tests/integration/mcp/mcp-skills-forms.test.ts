// @vitest-environment node
import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import { startTestDb, stopTestDb, type TestDb } from '../helpers/db'
import { connectDirect, type McpRpcClient } from '../../helpers/mcp-rpc'
import type { BearerTeammate } from '../../../server/auth/oauth-bearer'

let t: TestDb

const R1 = '9a1e0000-0000-4000-8000-0000000000a1'
const R2 = '9a1e0000-0000-4000-8000-0000000000a2'
const BU1 = '9a1e0000-0000-4000-8000-0000000000b1'
const BU2 = '9a1e0000-0000-4000-8000-0000000000b2'
const ME = '9a1e0000-0000-4000-8000-0000000000c1'
const THEM = '9a1e0000-0000-4000-8000-0000000000c2'
const INST = '9a1e0000-0000-4000-8000-0000000000d1'
const P_A = '9a1e0000-0000-4000-8000-0000000000e1'
const P_B = '9a1e0000-0000-4000-8000-0000000000e2'
const P_X = '9a1e0000-0000-4000-8000-0000000000e3'
const CONV_FLOW = 'conv-forms-flow-0001'
const CONV_LEGACY = 'conv-forms-legacy-0001'
const CONV_X1 = 'conv-forms-replay-0001'
const CONV_X2 = 'conv-forms-replay-0002'
const CONV_NONE_FORM = 'conv-forms-none-form'
const CONV_NONE_DIRECT = 'conv-forms-none-direct'
const CONV_MULTI = 'conv-forms-multi-0001'
const CONV_RES_P = 'conv-forms-resume-proj'
const CONV_RES_A = 'conv-forms-resume-act'
const CONV_RES_C = 'conv-forms-resume-chg'

const GUIDANCE_R1 = 'Region one guidance: tag client work to its client budget.'
const GUIDANCE_R2 = 'Region two guidance: tag everything to the shared budget.'

const FORMS = { era: 'modern' as const, clientCapabilities: { elicitation: { form: {} } } }
const NO_FORMS = { era: 'modern' as const, clientCapabilities: {} }
const LEGACY = { era: 'legacy' as const, protocolVersion: '2025-11-25' }

const teammate = (id: string, regionId: string, orgPath: string): BearerTeammate => ({
  teammateId: id,
  email: `${id.slice(-2)}@forms.test`,
  displayName: 'Forms Tester',
  role: 'developer',
  regionId,
  orgPath,
  scope: 'tokenscope.read tokenscope.tag',
  instanceId: null,
  clientId: 'forms-test',
})

const me = () => teammate(ME, R1, 'fm1.bu')
const them = () => teammate(THEM, R2, 'fm2.bu')

const connect = (who: BearerTeammate, opts: Parameters<typeof connectDirect>[2]) =>
  connectDirect(t.db as never, who, opts)

const text = (r: { content: Array<{ text: string }> }) => r.content[0]!.text

function cellRow(conv: string, project: string | null, usd: string, at: string): string {
  return `('${INST}', '${conv}', '${ME}', ${project ? `'${project}'` : 'NULL'}, '${R1}', '${BU1}', '${BU1}',
    'claude-code', 'claude-sonnet-4-7', 'input', 1000, ${usd}, 'tier-1', 'estimated', '${at}')`
}

async function projectsOf(conv: string): Promise<Array<string | null>> {
  const rows = await t.client<{ project_id: string | null }[]>`
    SELECT DISTINCT project_id::text AS project_id FROM attribution_record WHERE claude_session_id = ${conv}`
  return rows.map((r) => r.project_id)
}

async function requestCount(): Promise<number> {
  const [row] = await t.client<{ n: string }[]>`SELECT COUNT(*)::text AS n FROM project_request`
  return Number(row!.n)
}

beforeAll(async () => {
  t = await startTestDb()
  process.env.DATABASE_URL = t.url
  process.env.NUXT_HMAC_SESSION_KEY = 'mcp-forms-test-hmac-key-padded-well-beyond-32-chars'
  await t.client.unsafe(`
    INSERT INTO region (id, code, display_name) VALUES ('${R1}', 'fm1', 'Forms One'), ('${R2}', 'fm2', 'Forms Two');
    INSERT INTO org_unit (id, region_id, path, code, display_name, unit_type, is_cost_owning_unit) VALUES
      ('${BU1}', '${R1}', 'fm1.bu'::ltree, 'fm1-bu', 'Forms One BU', 'bu', true),
      ('${BU2}', '${R2}', 'fm2.bu'::ltree, 'fm2-bu', 'Forms Two BU', 'bu', true);
    INSERT INTO teammate (id, entra_oid, email, region_id, org_unit_id) VALUES
      ('${ME}', 'oid-fm-me', 'me@forms.test', '${R1}', '${BU1}'),
      ('${THEM}', 'oid-fm-them', 'them@forms.test', '${R2}', '${BU2}');
    INSERT INTO project (id, code, code_hash, display_name, type, region_id, cost_owning_unit_id) VALUES
      ('${P_A}', 'FM-A', 'h-fm-a', 'Forms Alpha', 'billable', '${R1}', '${BU1}'),
      ('${P_B}', 'FM-B', 'h-fm-b', 'Forms Beta', 'billable', '${R1}', '${BU1}'),
      ('${P_X}', 'FM-X', 'h-fm-x', 'Forms Not Mine', 'billable', '${R1}', '${BU1}');
    INSERT INTO project_assignment (project_id, teammate_id, effective) VALUES
      ('${P_A}', '${ME}', '[2026-01-01, 2099-01-01)'::tstzrange),
      ('${P_B}', '${ME}', '[2026-01-01, 2099-01-01)'::tstzrange);
    INSERT INTO activity_type (region_id, label, is_standard, sort_order) VALUES
      (NULL, 'shared-coding', true, 1),
      ('${R1}', 'region-one-only', false, 2),
      ('${R2}', 'region-two-only', false, 2);
    INSERT INTO instance_attestation
      (instance_id, principal_oid, principal_email, teammate_id, project_code_hash,
       raw_project_code, tool, session_token_hash, ts_start, ts_actual_end,
       region_id, org_unit_id, cost_owning_unit_id)
    VALUES ('${INST}', 'oid-fm-me', 'me@forms.test', '${ME}', 'h-fm-a', 'FM-A',
       'claude-code', 'hashFM', '2026-04-28 09:00:00+00', '2026-05-02 09:30:00+00',
       '${R1}', '${BU1}', '${BU1}');
    INSERT INTO attribution_record
      (instance_id, claude_session_id, teammate_id, project_id, region_id, org_unit_id,
       cost_owning_unit_id, tool, model, token_type, tokens, cost_usd,
       fidelity_tier, cost_basis, ts_event)
    VALUES
      ${cellRow(CONV_FLOW, P_A, '41.200000', '2026-04-30 10:00:00+00')},
      ${cellRow(CONV_LEGACY, P_A, '3.000000', '2026-04-30 12:00:00+00')},
      ${cellRow(CONV_X1, P_A, '7.000000', '2026-04-30 13:00:00+00')},
      ${cellRow(CONV_X2, P_A, '7.000000', '2026-04-30 14:00:00+00')},
      ${cellRow(CONV_NONE_FORM, P_A, '11.200000', '2026-04-30 15:00:00+00')},
      ${cellRow(CONV_NONE_FORM, null, '30.000000', '2026-04-30 15:30:00+00')},
      ${cellRow(CONV_NONE_DIRECT, P_A, '4.000000', '2026-04-30 16:00:00+00')},
      ${cellRow(CONV_RES_P, P_A, '2.000000', '2026-04-30 19:00:00+00')},
      ${cellRow(CONV_RES_A, P_A, '2.000000', '2026-04-30 19:10:00+00')},
      ${cellRow(CONV_RES_C, P_A, '2.000000', '2026-04-30 19:20:00+00')},
      ${cellRow(CONV_MULTI, P_A, '11.200000', '2026-04-30 17:00:00+00')},
      ${cellRow(CONV_MULTI, null, '30.000000', '2026-04-30 17:30:00+00')};
    INSERT INTO tagging_guidance (region_id, body, updated_by) VALUES
      ('${R1}', '${GUIDANCE_R1}', '${ME}'),
      ('${R2}', '${GUIDANCE_R2}', '${THEM}');
  `)
}, 180_000)

afterAll(async () => {
  await stopTestDb(t)
}, 30_000)

describe('skills (AC2, AC3)', () => {
  it('lists five skills and serves every SKILL.md body', async () => {
    const c = await connect(me(), NO_FORMS)
    const listed = (await c.listSkills()).skills
    const names = listed.map((s) => s.uri.split('/')[3]).sort()
    expect(names).toEqual(['how-we-attribute', 'project', 'setup', 'tag', 'usage'])
    for (const s of listed) {
      const body = (await c.readResource(s.uri)).contents[0]!.text!
      expect(body.startsWith('---\nname: ')).toBe(true)
      expect(body.length).toBeGreaterThan(300)
    }
  })

  it('tells the model about forms in the tag skill', async () => {
    const c = await connect(me(), NO_FORMS)
    const body = (await c.readResource('skill://tokenscope/tag/SKILL.md')).contents[0]!.text!
    expect(body).toContain('request_project')
  })

  it('shows the caller their own region only, under the display labels the website shows', async () => {
    const mine = await (await connect(me(), NO_FORMS)).readResource('skill://tokenscope/how-we-attribute/SKILL.md')
    const body = mine.contents[0]!.text!
    expect(body).toContain(GUIDANCE_R1)
    expect(body).toContain('Region-One-Only')
    expect(body).toContain('Shared-Coding')
    expect(body).not.toContain(GUIDANCE_R2)
    expect(body).not.toContain('Region-Two-Only')

    const theirs = (await (await connect(them(), NO_FORMS)).readResource('skill://tokenscope/how-we-attribute/SKILL.md')).contents[0]!.text!
    expect(theirs).toContain(GUIDANCE_R2)
    expect(theirs).toContain('Region-Two-Only')
    expect(theirs).not.toContain(GUIDANCE_R1)
    expect(theirs).not.toContain('Region-One-Only')
  })

  it('the how-we-attribute prompt carries the same text, and says so when no guidance exists', async () => {
    const c = await connect(me(), LEGACY)
    const prompt = (await c.getPrompt({ name: 'how-we-attribute' })).messages[0]!.content.text
    expect(prompt).toContain(GUIDANCE_R1)
    expect(prompt).not.toContain(GUIDANCE_R2)
    await t.client`DELETE FROM tagging_guidance WHERE region_id = ${R1}::uuid`
    try {
      const body = (await (await connect(me(), NO_FORMS)).readResource('skill://tokenscope/how-we-attribute/SKILL.md')).contents[0]!.text!
      expect(body).toContain('No local guidance has been written')
    } finally {
      await t.client`INSERT INTO tagging_guidance (region_id, body, updated_by) VALUES (${R1}::uuid, ${GUIDANCE_R1}, ${ME}::uuid)`
    }
  })
})

async function askTagForm(c: McpRpcClient, session: string) {
  const res = await c.callTool({ name: 'tag_session', arguments: { session_id: session } })
  expect(res.resultType).toBe('input_required')
  return res
}

describe('tag_session form (AC4)', () => {
  it('offers exactly the caller\'s own budgets plus the two extra choices', async () => {
    const c = await connect(me(), FORMS)
    const res = await askTagForm(c, CONV_FLOW)
    const schema = res.inputRequests!['tag']!.params!.requestedSchema as {
      properties: { budget: { oneOf: Array<{ const: string; title: string }> } }
    }
    const consts = schema.properties.budget.oneOf.map((o) => o.const)
    expect(consts).toEqual(expect.arrayContaining([P_A, P_B, 'none', 'request']))
    expect(consts).not.toContain(P_X)
    expect(schema.properties.budget.oneOf.find((o) => o.const === 'request')!.title).toBe('Not listed: request a new budget')
  })

  it('refuses a project id that is not in the list exactly as an unknown id is refused today', async () => {
    const c = await connect(me(), FORMS)
    await askTagForm(c, CONV_FLOW)
    const forged = await c.callTool({
      name: 'tag_session',
      arguments: { session_id: CONV_FLOW },
      inputResponses: { tag: { action: 'accept', content: { budget: P_X } } },
    })
    const today = await (await connect(me(), LEGACY)).callTool({
      name: 'tag_session',
      arguments: { session_id: CONV_FLOW, project_id: P_X },
    })
    expect(forged.isError).toBe(true)
    expect(text(forged)).toBe(text(today))
    expect(await projectsOf(CONV_FLOW)).toEqual([P_A])
  })

  it('tags nothing when the form is declined or cancelled', async () => {
    const c = await connect(me(), FORMS)
    for (const action of ['decline', 'cancel'] as const) {
      const res = await c.callTool({
        name: 'tag_session',
        arguments: { session_id: CONV_FLOW },
        inputResponses: { tag: { action } },
      })
      expect(res.isError).not.toBe(true)
      expect(text(res)).toContain('Nothing was tagged')
    }
    expect(await projectsOf(CONV_FLOW)).toEqual([P_A])
  })
})

describe('moving money asks first (AC5)', () => {
  it('confirms the amount and both budgets, and moves nothing when declined', async () => {
    const c = await connect(me(), FORMS)
    const ask = await c.callTool({ name: 'tag_session', arguments: { session_id: CONV_FLOW, project_id: P_B } })
    expect(ask.resultType).toBe('input_required')
    const message = ask.inputRequests!['confirm_move']!.params!.message!
    expect(message).toContain('$41.20')
    expect(message).toContain('Forms Alpha')
    expect(message).toContain('Forms Beta')
    expect(await projectsOf(CONV_FLOW)).toEqual([P_A])

    const declined = await c.callTool({
      name: 'tag_session',
      arguments: { session_id: CONV_FLOW, project_id: P_B },
      requestState: ask.requestState,
      inputResponses: { confirm_move: { action: 'accept', content: { confirm: false } } },
    })
    expect(text(declined)).toContain('Nothing moved')
    const cancelled = await c.callTool({
      name: 'tag_session',
      arguments: { session_id: CONV_FLOW, project_id: P_B },
      requestState: ask.requestState,
      inputResponses: { confirm_move: { action: 'cancel' } },
    })
    expect(text(cancelled)).toContain('Nothing moved')
    expect(await projectsOf(CONV_FLOW)).toEqual([P_A])

    const done = await c.callTool({
      name: 'tag_session',
      arguments: { session_id: CONV_FLOW, project_id: P_B },
      requestState: ask.requestState,
      inputResponses: { confirm_move: { action: 'accept', content: { confirm: true } } },
    })
    expect(done.isError).not.toBe(true)
    expect(await projectsOf(CONV_FLOW)).toEqual([P_B])
  })

  it('does not accept a request state minted for another session, even where it would move the same money', async () => {
    const c = await connect(me(), FORMS)
    const ask = await c.callTool({ name: 'tag_session', arguments: { session_id: CONV_X1, project_id: P_B } })
    expect(ask.resultType).toBe('input_required')
    // why(invariant): CONV_X2 holds the same source and amount and the same target, so only the session binding stops this replay from moving it.
    const replay = await c.callTool({
      name: 'tag_session',
      arguments: { session_id: CONV_X2, project_id: P_B },
      requestState: ask.requestState,
      inputResponses: { confirm_move: { action: 'accept', content: { confirm: true } } },
    })
    expect(replay.resultType).toBe('input_required')
    expect(await projectsOf(CONV_X2)).toEqual([P_A])
    expect(await projectsOf(CONV_X1)).toEqual([P_A])
  })

  it('names every source with its amount, and asks again when a source changed after the confirmation', async () => {
    const c = await connect(me(), FORMS)
    const ask = await c.callTool({ name: 'tag_session', arguments: { session_id: CONV_MULTI, project_id: P_B } })
    const message = ask.inputRequests!['confirm_move']!.params!.message!
    expect(message).toContain('$30.00 unallocated')
    expect(message).toContain('$11.20 from Forms Alpha')
    await t.client.unsafe(`
      INSERT INTO attribution_record
        (instance_id, claude_session_id, teammate_id, project_id, region_id, org_unit_id, cost_owning_unit_id, tool, model,
         token_type, tokens, cost_usd, fidelity_tier, cost_basis, ts_event)
      VALUES ('${INST}', '${CONV_MULTI}', '${ME}', NULL, '${R1}', '${BU1}', '${BU1}', 'claude-code', 'claude-sonnet-4-7',
         'input', 1000, 1.000000, 'tier-1', 'estimated', '2026-04-30 18:00:00+00')`)
    const again = await c.callTool({
      name: 'tag_session',
      arguments: { session_id: CONV_MULTI, project_id: P_B },
      requestState: ask.requestState,
      inputResponses: { confirm_move: { action: 'accept', content: { confirm: true } } },
    })
    expect(again.resultType).toBe('input_required')
    expect(again.inputRequests!['confirm_move']!.params!.message).toContain('$31.00 unallocated')
    expect(await projectsOf(CONV_MULTI)).toEqual(expect.arrayContaining([P_A, null]))
    const done = await c.callTool({
      name: 'tag_session',
      arguments: { session_id: CONV_MULTI, project_id: P_B },
      requestState: again.requestState,
      inputResponses: { confirm_move: { action: 'accept', content: { confirm: true } } },
    })
    expect(done.isError).not.toBe(true)
    expect(await projectsOf(CONV_MULTI)).toEqual([P_B])
  })

  it('the form\'s "Not on a project" confirms the amount leaving a budget first, and moves nothing until confirmed', async () => {
    const c = await connect(me(), FORMS)
    const ask = await c.callTool({
      name: 'tag_session',
      arguments: { session_id: CONV_NONE_FORM },
      inputResponses: { tag: { action: 'accept', content: { budget: 'none' } } },
    })
    expect(ask.resultType).toBe('input_required')
    const message = ask.inputRequests!['confirm_move']!.params!.message!
    expect(message).toContain('$11.20 from Forms Alpha')
    expect(message).toContain('no project')
    expect(message).not.toContain('unallocated')
    expect(await projectsOf(CONV_NONE_FORM)).toEqual(expect.arrayContaining([P_A, null]))
    const declined = await c.callTool({
      name: 'tag_session',
      arguments: { session_id: CONV_NONE_FORM },
      requestState: ask.requestState,
      inputResponses: { confirm_move: { action: 'accept', content: { confirm: false } } },
    })
    expect(text(declined)).toContain('Nothing moved')
    expect(await projectsOf(CONV_NONE_FORM)).toEqual(expect.arrayContaining([P_A, null]))
    const done = await c.callTool({
      name: 'tag_session',
      arguments: { session_id: CONV_NONE_FORM },
      requestState: ask.requestState,
      inputResponses: { confirm_move: { action: 'accept', content: { confirm: true } } },
    })
    expect(done.isError).not.toBe(true)
    expect(await projectsOf(CONV_NONE_FORM)).toEqual([null])
  })

  describe('resuming a confirmation restores an omitted axis and refuses a changed one', () => {
    const activityOf = async (conv: string) =>
      (await t.client<{ activity: string | null }[]>`SELECT DISTINCT activity FROM attribution_record WHERE claude_session_id = ${conv}`).map((r) => r.activity)
    const accept = { confirm_move: { action: 'accept', content: { confirm: true } } }
    const askWithActivity = async (c: Awaited<ReturnType<typeof connect>>, conv: string) =>
      c.callTool({
        name: 'tag_session',
        arguments: { session_id: conv },
        inputResponses: { tag: { action: 'accept', content: { budget: P_B, activity: 'shared-coding' } } },
      })

    it('a resume that repeats only the project keeps the activity from the form', async () => {
      const c = await connect(me(), FORMS)
      const ask = await askWithActivity(c, CONV_RES_P)
      expect(ask.resultType).toBe('input_required')
      const done = await c.callTool({
        name: 'tag_session',
        arguments: { session_id: CONV_RES_P, project_id: P_B },
        requestState: ask.requestState,
        inputResponses: accept,
      })
      expect(done.isError).not.toBe(true)
      expect(await projectsOf(CONV_RES_P)).toEqual([P_B])
      expect(await activityOf(CONV_RES_P)).toEqual(['shared-coding'])
    })

    it('a resume that repeats only the activity still makes the confirmed move', async () => {
      const c = await connect(me(), FORMS)
      const ask = await askWithActivity(c, CONV_RES_A)
      const done = await c.callTool({
        name: 'tag_session',
        arguments: { session_id: CONV_RES_A, activity: 'shared-coding' },
        requestState: ask.requestState,
        inputResponses: accept,
      })
      expect(done.isError).not.toBe(true)
      expect(await projectsOf(CONV_RES_A)).toEqual([P_B])
      expect(await activityOf(CONV_RES_A)).toEqual(['shared-coding'])
    })

    it('a resume that changes the activity is a new request: nothing is confirmed for it', async () => {
      const c = await connect(me(), FORMS)
      const ask = await askWithActivity(c, CONV_RES_C)
      const changed = await c.callTool({
        name: 'tag_session',
        arguments: { session_id: CONV_RES_C, project_id: P_B, activity: 'region-one-only' },
        requestState: ask.requestState,
        inputResponses: accept,
      })
      expect(changed.resultType).toBe('input_required')
      expect(await projectsOf(CONV_RES_C)).toEqual([P_A])
      expect(await activityOf(CONV_RES_C)).toEqual([null])
    })
  })

  it('a direct tool call with project_id null stays a single explicit act with no form (spec AC4)', async () => {
    const c = await connect(me(), FORMS)
    const res = await c.callTool({ name: 'tag_session', arguments: { session_id: CONV_NONE_DIRECT, project_id: null } })
    expect(res.resultType ?? 'complete').toBe('complete')
    expect(res.isError).not.toBe(true)
    expect(await projectsOf(CONV_NONE_DIRECT)).toEqual([null])
  })
})

describe('request a budget (AC4b)', () => {
  const answer = (unit: string) => ({
    display_name: 'Forms Gamma',
    type: 'billable',
    cost_owning_unit_id: unit,
    budget_usd: '5000.00',
    budget_from: '2026-06-01',
    budget_to: '2026-12-01',
    justification: 'A new client engagement.',
  })

  it('lists only this region\'s Business Units, and refuses a forged one from another region', async () => {
    const before = await requestCount()
    const c = await connect(me(), FORMS)
    const ask = await c.callTool({ name: 'request_project', arguments: {} })
    expect(ask.resultType).toBe('input_required')
    const schema = ask.inputRequests!['request_form']!.params!.requestedSchema as {
      properties: { cost_owning_unit_id: { oneOf: Array<{ const: string }> } }
    }
    expect(schema.properties.cost_owning_unit_id.oneOf.map((o) => o.const)).toEqual([BU1])

    const forged = await c.callTool({
      name: 'request_project',
      arguments: {},
      requestState: ask.requestState,
      inputResponses: { request_form: { action: 'accept', content: answer(BU2) } },
    })
    expect(forged.isError).toBe(true)
    expect(await requestCount()).toBe(before)

    const ok = await c.callTool({
      name: 'request_project',
      arguments: {},
      requestState: ask.requestState,
      inputResponses: { request_form: { action: 'accept', content: answer(BU1) } },
    })
    expect(ok.isError).not.toBe(true)
    expect(JSON.parse(text(ok))).toMatchObject({ requested: true, display_name: 'Forms Gamma' })
    expect(await requestCount()).toBe(before + 1)
  })

  it('the "request" choice on the tag form files the request through the tag_session state and tags nothing', async () => {
    const c = await connect(me(), FORMS)
    const first = await askTagForm(c, CONV_LEGACY)
    expect(first.requestState).toBeUndefined()
    const next = await c.callTool({
      name: 'tag_session',
      arguments: { session_id: CONV_LEGACY },
      inputResponses: { tag: { action: 'accept', content: { budget: 'request' } } },
    })
    expect(next.resultType).toBe('input_required')
    expect(next.inputRequests!['request_form']).toBeDefined()
    const before = await requestCount()
    const tagged = await projectsOf(CONV_LEGACY)
    const filed = await c.callTool({
      name: 'tag_session',
      arguments: { session_id: CONV_LEGACY },
      requestState: next.requestState,
      inputResponses: { request_form: { action: 'accept', content: { ...answer(BU1), display_name: 'Forms Epsilon' } } },
    })
    expect(filed.isError).not.toBe(true)
    expect(JSON.parse(text(filed))).toMatchObject({ requested: true, display_name: 'Forms Epsilon' })
    expect(await requestCount()).toBe(before + 1)
    expect(await projectsOf(CONV_LEGACY)).toEqual(tagged)
  })

  it('without forms, request_project takes the same fields as arguments and lists what is missing otherwise', async () => {
    const c = await connect(me(), NO_FORMS)
    const missing = await c.callTool({ name: 'request_project', arguments: { display_name: 'Forms Delta' } })
    expect(missing.isError).toBe(true)
    expect(text(missing)).toContain(BU1)
    expect(text(missing)).not.toContain(BU2)
    const before = await requestCount()
    const filed = await c.callTool({ name: 'request_project', arguments: answer(BU1) })
    expect(filed.isError).not.toBe(true)
    expect(await requestCount()).toBe(before + 1)
    const forged = await c.callTool({ name: 'request_project', arguments: answer(BU2) })
    expect(forged.isError).toBe(true)
    expect(await requestCount()).toBe(before + 1)
  })
})

describe('clients without forms keep today\'s answers (AC6)', () => {
  // why(invariant): a modern result always carries resultType complete, an SDK envelope field; what must not appear is input_required.
  const TODAY = 'Provide project_id and/or activity (null to clear).'

  it('legacy, modern without elicitation and URL-only clients get the plain text', async () => {
    for (const opts of [LEGACY, NO_FORMS, { era: 'modern' as const, clientCapabilities: { elicitation: { url: {} } } }]) {
      const c = await connect(me(), opts)
      const res = await c.callTool({ name: 'tag_session', arguments: { session_id: 's' } })
      expect(res.isError).toBe(true)
      expect(res.resultType ?? 'complete').toBe('complete')
      expect(text(res)).toBe(TODAY)
    }
  })

  it('a tag that moves money goes straight through for them, with no confirmation', async () => {
    const c = await connect(me(), NO_FORMS)
    const res = await c.callTool({ name: 'tag_session', arguments: { session_id: CONV_LEGACY, project_id: P_B } })
    expect(res.resultType ?? 'complete').toBe('complete')
    expect(res.isError).not.toBe(true)
    expect(await projectsOf(CONV_LEGACY)).toEqual([P_B])
  })
})
