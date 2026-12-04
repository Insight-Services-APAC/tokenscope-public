// @vitest-environment node
import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import { startTestDb, stopTestDb, type TestDb } from '../helpers/db'
import { previewSessionMove, tagSessionTx } from '../../../server/utils/tag-session'

const amounts = (sources: ReadonlyArray<{ usd: string; credits: string }>) =>
  sources.map((x) => ({ ...x, usd: Number(x.usd), credits: Number(x.credits) }))

type Tx = Parameters<typeof tagSessionTx>[0]

let t: TestDb

const REGION = '9a1e0000-0000-4000-8000-0000000000a1'
const BU = '9a1e0000-0000-4000-8000-0000000000b1'
const ME = '9a1e0000-0000-4000-8000-0000000000c1'
const OTHER = '9a1e0000-0000-4000-8000-0000000000c2'
const INST = '9a1e0000-0000-4000-8000-0000000000d1'
const P_FROM = '9a1e0000-0000-4000-8000-0000000000e1'
const P_TO = '9a1e0000-0000-4000-8000-0000000000e2'
const P_ENDED = '9a1e0000-0000-4000-8000-0000000000e3'
const P_NOT_MINE = '9a1e0000-0000-4000-8000-0000000000e4'
const CONV = 'conv-preview-0001'

const AXES = (projectVal: string) => ({ setProject: true, projectVal, setActivity: false, activityVal: null })

function row(project: string | null, usd: string, at: string): string {
  return `('${INST}', '${CONV}', '${ME}', ${project ? `'${project}'` : 'NULL'}, '${REGION}', '${BU}', NULL,
    'claude-code', 'claude-sonnet-4-7', 'input', 1000, ${usd}, 'tier-1', 'estimated', '${at}')`
}

beforeAll(async () => {
  t = await startTestDb()
  await t.client.unsafe(`
    INSERT INTO region (id, code, display_name) VALUES ('${REGION}', 'pv-a', 'PV A');
    INSERT INTO org_unit (id, region_id, path, code, display_name, unit_type)
      VALUES ('${BU}', '${REGION}', 'pv.bu'::ltree, 'pv-bu', 'PV BU', 'bu');
    INSERT INTO teammate (id, entra_oid, email, region_id, org_unit_id) VALUES
      ('${ME}', 'oid-pv-me', 'pv-me@i.com', '${REGION}', '${BU}'),
      ('${OTHER}', 'oid-pv-other', 'pv-other@i.com', '${REGION}', '${BU}');
    INSERT INTO project (id, code, code_hash, display_name, type, region_id, cost_owning_unit_id, end_date) VALUES
      ('${P_FROM}', 'PV-FROM', 'h-pv-from', 'Preview From', 'billable', '${REGION}', '${BU}', NULL),
      ('${P_TO}', 'PV-TO', 'h-pv-to', 'Preview To', 'billable', '${REGION}', '${BU}', NULL),
      ('${P_ENDED}', 'PV-OLD', 'h-pv-old', 'Preview Ended', 'billable', '${REGION}', '${BU}', '2026-05-01 00:00:00+00'),
      ('${P_NOT_MINE}', 'PV-NOPE', 'h-pv-nope', 'Preview Not Mine', 'billable', '${REGION}', '${BU}', NULL);
    INSERT INTO project_assignment (project_id, teammate_id, effective) VALUES
      ('${P_FROM}', '${ME}', '[2026-01-01, 2099-01-01)'::tstzrange),
      ('${P_TO}', '${ME}', '[2026-01-01, 2099-01-01)'::tstzrange);
    INSERT INTO instance_attestation
      (instance_id, principal_oid, principal_email, teammate_id, project_code_hash,
       raw_project_code, tool, session_token_hash, ts_start, ts_actual_end,
       region_id, org_unit_id, cost_owning_unit_id)
    VALUES ('${INST}', 'oid-pv-me', 'pv-me@i.com', '${ME}', 'h-pv-from', 'PV-FROM',
       'claude-code', 'hashPV', '2026-04-28 09:00:00+00', '2026-05-02 09:30:00+00',
       '${REGION}', '${BU}', '${BU}');
    INSERT INTO attribution_record
      (instance_id, claude_session_id, teammate_id, project_id, region_id, org_unit_id,
       cost_owning_unit_id, tool, model, token_type, tokens, cost_usd,
       fidelity_tier, cost_basis, ts_event)
    VALUES
      ${row(P_FROM, '0.300000', '2026-04-30 10:00:00+00')},
      ${row(P_FROM, '0.100000', '2026-04-30 11:00:00+00')},
      ${row(null, '0.050000', '2026-05-02 10:00:00+00')},
      ${row(P_TO, '0.900000', '2026-05-03 10:00:00+00')},
      ${row(P_ENDED, '0.700000', '2026-05-04 10:00:00+00')};
  `)
}, 180_000)

afterAll(async () => {
  await stopTestDb(t)
}, 30_000)

async function preview(teammate: string, project: string) {
  return t.db.transaction((tx) => previewSessionMove(tx as unknown as Tx, teammate, CONV, project))
}

async function snapshot() {
  return t.client<{ id: string; project_id: string | null; cost: string }[]>`
    SELECT id::text AS id, project_id::text AS project_id, cost_usd::text AS cost
      FROM attribution_record WHERE claude_session_id = ${CONV} ORDER BY id`
}

describe('previewSessionMove', () => {
  it('counts only the movable rows, names both projects, and writes nothing', async () => {
    const before = await snapshot()
    const out = await preview(ME, P_TO)
    expect(out.to).toEqual({ id: P_TO, display_name: 'Preview To' })
    expect(amounts(out.sources)).toEqual([
      { project_id: P_FROM, display_name: 'Preview From', usd: 0.4, credits: 0 },
      { project_id: null, display_name: null, usd: 0.05, credits: 0 },
    ])
    expect(out.moves_off_budget).toBe(true)
    expect(await snapshot()).toEqual(before)
    const assignments = await t.client`SELECT 1 FROM session_assignment WHERE claude_session_id = ${CONV}`
    expect(assignments).toHaveLength(0)
  })

  it('equals what the real tag then moves', async () => {
    const before = await snapshot()
    const out = await preview(ME, P_TO)
    await t.db.transaction((tx) => tagSessionTx(tx as unknown as Tx, ME, CONV, AXES(P_TO), { actorSystem: 'test' }))
    const after = await snapshot()
    const byId = new Map(before.map((r) => [r.id, r]))
    const moved = after
      .filter((r) => byId.get(r.id)!.project_id !== r.project_id)
      .reduce((acc, r) => acc + Number(r.cost), 0)
    expect(out.sources.reduce((acc, x) => acc + Number(x.usd), 0)).toBeCloseTo(moved, 6)
    expect(after.find((r) => r.cost === '0.700000')!.project_id).toBe(P_ENDED)
  })

  it('previews nothing for a session that is not the caller\'s, with the same 403 as the tag', async () => {
    await expect(preview(OTHER, P_TO)).rejects.toMatchObject({ statusCode: 403 })
    await expect(
      t.db.transaction((tx) => tagSessionTx(tx as unknown as Tx, OTHER, CONV, AXES(P_TO), { actorSystem: 'test' })),
    ).rejects.toMatchObject({ statusCode: 403 })
  })

  it('refuses a project the caller may not tag to, as the tag does', async () => {
    await expect(preview(ME, P_NOT_MINE)).rejects.toMatchObject({ statusCode: 403 })
  })

  it('previews a move to no project: only budgets leave (the real tag has already moved the rest onto the target)', async () => {
    const out = await t.db.transaction((tx) => previewSessionMove(tx as unknown as Tx, ME, CONV, null))
    expect(out.to).toBeNull()
    expect(out.sources.map((x) => x.project_id)).toEqual([P_TO])
    expect(out.moves_off_budget).toBe(true)
  })

  describe('spend with no project of its own that dated shares already place on budgets', () => {
    const C_LADDER = 'conv-preview-ladder-01'
    const C_NONE = 'conv-preview-ladder-none'
    const SRC = '9a1e0000-0000-4000-8000-000000000101'
    const ins = (conv: string, usd: string, basis: string | null) => `('${INST}', '${conv}', '${ME}', NULL, '${REGION}', '${BU}', NULL,
      'claude-code', 'claude-sonnet-4-7', 'input', 1000, ${usd}, 'tier-1', 'estimated', '2026-06-10 10:00:00+00', ${basis ? `'${basis}'` : 'NULL'})`

    beforeAll(async () => {
      await t.client.unsafe(`
        INSERT INTO usage_effective (teammate_id, tool, period, basis, source_id, shares)
          VALUES ('${ME}', 'claude-code', daterange('2026-06-01', '2026-07-01'), 'assigned', '${SRC}',
                  '[{"p": "${P_FROM}", "pct": 60, "b": "assigned", "src": "${SRC}"}]'::jsonb);
        INSERT INTO attribution_record
          (instance_id, claude_session_id, teammate_id, project_id, region_id, org_unit_id,
           cost_owning_unit_id, tool, model, token_type, tokens, cost_usd,
           fidelity_tier, cost_basis, ts_event, project_basis)
        VALUES ${ins(C_LADDER, '10.000000', null)}, ${ins(C_NONE, '5.000000', 'person-none')};`)
    })

    const previewOf = (conv: string, to: string | null) =>
      t.db.transaction((tx) => previewSessionMove(tx as unknown as Tx, ME, conv, to))

    it('names the budget the share places it on, and only the rest as unallocated', async () => {
      const out = await previewOf(C_LADDER, P_TO)
      expect(amounts(out.sources)).toEqual([
        { project_id: P_FROM, display_name: 'Preview From', usd: 6, credits: 0 },
        { project_id: null, display_name: null, usd: 4, credits: 0 },
      ])
      expect(out.moves_off_budget).toBe(true)
    })

    it('leaves out the share that is already on the target', async () => {
      const out = await previewOf(C_LADDER, P_FROM)
      expect(amounts(out.sources)).toEqual([{ project_id: null, display_name: null, usd: 4, credits: 0 }])
      expect(out.moves_off_budget).toBe(false)
    })

    it('a move to no project takes the share off its budget', async () => {
      const out = await previewOf(C_LADDER, null)
      expect(amounts(out.sources)).toEqual([{ project_id: P_FROM, display_name: 'Preview From', usd: 6, credits: 0 }])
      expect(out.moves_off_budget).toBe(true)
    })

    it('spend the person already put on no project is unallocated, not placed by the shares', async () => {
      const out = await previewOf(C_NONE, P_TO)
      expect(amounts(out.sources)).toEqual([{ project_id: null, display_name: null, usd: 5, credits: 0 }])
      expect(out.moves_off_budget).toBe(false)
    })
  })

  describe('Microsoft 365 sessions', () => {
    const M_FREE = '9a1e0000-0000-4000-8000-0000000009c1'
    const M_ON_BUDGET = '9a1e0000-0000-4000-8000-0000000009c2'
    const M_UNKNOWN = '9a1e0000-0000-4000-8000-0000000009c3'
    const saved = process.env.NUXT_PREVIEW_FEATURES

    beforeAll(async () => {
      process.env.NUXT_PREVIEW_FEATURES = 'm365-copilot'
      await t.client`INSERT INTO preview_feature_setting (key, m365_copilot, ai_budget) VALUES ('policy', true, false)
        ON CONFLICT (key) DO UPDATE SET m365_copilot = true`
      await t.client`INSERT INTO m365_tenant (tenant_id, display_name) VALUES ('9a1e0000-0000-4000-8000-0000000000f1', 'Fixture') ON CONFLICT DO NOTHING`
      await t.client`INSERT INTO m365_session (id, teammate_id, day, ms_row_id, credits, first_at, last_at)
        VALUES (${M_FREE}::uuid, ${ME}::uuid, '2026-03-12'::date, 'row-free', 3000, NULL, NULL),
               (${M_ON_BUDGET}::uuid, ${ME}::uuid, '2026-03-12'::date, 'row-on', 1200, NULL, NULL)`
      await t.client`UPDATE m365_session SET project_id = ${P_FROM}::uuid, project_basis = 'person-tag' WHERE id = ${M_ON_BUDGET}::uuid`
    })

    afterAll(() => {
      if (saved === undefined) Reflect.deleteProperty(process.env, 'NUXT_PREVIEW_FEATURES')
      else process.env.NUXT_PREVIEW_FEATURES = saved
    })

    const previewM = (id: string, teammate = ME) =>
      t.db.transaction((tx) => previewSessionMove(tx as unknown as Tx, teammate, id, P_TO))

    it('previews credits, not dollars, and says whether the move leaves a budget', async () => {
      const free = await previewM(M_FREE)
      expect(free.moves_off_budget).toBe(false)
      expect(amounts(free.sources)).toMatchObject([{ project_id: null, usd: 0 }])
      expect(Number(free.sources[0]!.credits)).toBe(3000)
      const on = await previewM(M_ON_BUDGET)
      expect(on.moves_off_budget).toBe(true)
      expect(amounts(on.sources)).toMatchObject([{ project_id: P_FROM, usd: 0 }])
      expect(Number(on.sources[0]!.credits)).toBe(1200)
      expect(on.to?.id).toBe(P_TO)
    })

    it('splits credits by the dated shares for a session with no project of its own', async () => {
      const M_SHARED = '9a1e0000-0000-4000-8000-0000000009c4'
      const SRC = '9a1e0000-0000-4000-8000-000000000101'
      await t.client`INSERT INTO m365_session (id, teammate_id, day, ms_row_id, credits, first_at, last_at)
        VALUES (${M_SHARED}::uuid, ${ME}::uuid, '2026-08-12'::date, 'row-shared', 1000, NULL, NULL)`
      await t.client`INSERT INTO usage_effective (teammate_id, tool, period, basis, source_id, shares)
        VALUES (${ME}::uuid, 'm365-copilot', daterange('2026-08-01', '2026-09-01'), 'assigned', ${SRC}::uuid,
                ${JSON.stringify([{ p: P_FROM, pct: 50, b: 'assigned', src: SRC }])}::jsonb)`
      const out = await previewM(M_SHARED)
      expect(out.sources.map((s) => [s.project_id, Number(s.credits)])).toEqual([
        [P_FROM, 500],
        [null, 500],
      ])
      expect(out.moves_off_budget).toBe(true)
      const toFrom = await t.db.transaction((tx) => previewSessionMove(tx as unknown as Tx, ME, M_SHARED, P_FROM))
      expect(toFrom.sources.map((s) => [s.project_id, Number(s.credits)])).toEqual([[null, 500]])
      expect(toFrom.moves_off_budget).toBe(false)
    })

    it('refuses an unknown Microsoft 365 session the way the dispatcher\'s real tag does', async () => {
      await expect(previewM(M_UNKNOWN)).rejects.toMatchObject({ statusCode: 403 })
      await expect(
        t.db.transaction((tx) => tagSessionTx(tx as unknown as Tx, ME, M_UNKNOWN, AXES(P_TO), { actorSystem: 'test' })),
      ).rejects.toMatchObject({ statusCode: 403 })
      await expect(previewM(M_FREE, OTHER)).rejects.toMatchObject({ statusCode: 403 })
    })
  })
})
