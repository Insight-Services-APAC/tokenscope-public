// @vitest-environment node
import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest'
import { sql } from 'drizzle-orm'
import { startTestDb, stopTestDb, type TestDb } from '../helpers/db'
import { resolveServerClock, type ServerClock } from '../../../shared/reports/clock'
import { AUDIENCE_KINDS, type AudienceKind, type CampaignAudience } from '../../../shared/finops/campaigns'
import {
  audienceMemberIds,
  campaignOptions,
  campaignsContaining,
  describeAudience,
  describeCampaignAudiences,
} from '../../../server/finops/campaign-audience'
import {
  fetchAudienceRateLines,
  fetchRemainingPotential,
} from '../../../server/finops/campaign-data'
import { AUDIENCE_NOT_FOUND, MONTH_PER_WINDOW } from '../../../server/finops/campaign-measures'
import {
  computeCampaignResult,
  readCampaignResult,
  refreshCampaignResults,
  storeCampaignResult,
  storeIfCurrent,
} from '../../../server/finops/campaign-result'
import { readCampaign, type CampaignRow } from '../../../server/finops/campaign-rows'
import { runFinopsLevers } from '../../../server/finops/snapshot'
import { disownedLedgerCellsForPeopleSql, disownedLedgerCellsSql } from '../../../server/usage/corroborated-otel'
import { fetchRateLines, priceFrontierMove, type RateLineLite } from '../../../server/usage/insights'

let t: TestDb

const id = (n: number) => `9a1e0000-0000-4000-8000-0000c0de${String(n).padStart(4, '0')}`
const REGION_A = id(1)
const REGION_B = id(2)
const UNIT_A = id(11)
const SQUAD_A = id(12)
const UNIT_B = id(13)
const PROJECT = id(21)
const EMPTY_PROJECT = id(22)
const A = [id(101), id(102), id(103), id(104), id(105)]
const B = [id(201), id(202), id(203), id(204), id(205), id(206)]
const PROVISIONAL = id(301)
const LEFT = id(302)
const CARD_ORG = id(401)
const CARD_A_OLD = id(402)
const CARD_A_NEW = id(403)
const C_UNIT = id(501)
const C_ARCHIVED = id(502)
const C_REGION_B = id(503)
const INSTANCE_A1 = id(601)
const INSTANCE_B1 = id(602)
const MANAGER_OID = 'oid-cc-a1'

const START = '2026-11-10'
const DAY_30_REACHED = resolveServerClock(new Date('2026-12-20T05:00:00Z'))
const OPUS = 'claude-opus-4'
const SONNET = 'claude-sonnet-4'

function row(audience: CampaignAudience, over: Partial<CampaignRow> = {}): CampaignRow {
  return {
    id: id(599),
    name: 'Route routine work to Sonnet',
    ask: 'Use Sonnet for routine work',
    ownerTeammateId: A[0]!,
    lever: 'R1',
    measure: 'frontier-share',
    targetValue: 0.4,
    targetDay: 30,
    startDay: START,
    decisionDay: '2026-12-20',
    audience,
    archivedAt: null,
    archivedBy: null,
    createdBy: A[0]!,
    createdAt: '2026-11-01T00:00:00.000Z',
    updatedAt: '2026-11-01T00:00:00.000Z',
    ...over,
  }
}

const UNIT: CampaignAudience = { kind: 'unit', unitId: UNIT_A }
const AUDIENCES: Record<AudienceKind, CampaignAudience> = {
  organisation: { kind: 'organisation' },
  region: { kind: 'region', regionId: REGION_A },
  unit: UNIT,
  project: { kind: 'project', projectId: PROJECT },
  group: { kind: 'group', managerOid: MANAGER_OID },
}

const inList = (ids: string[]) => ids.map((x) => `'${x}'::uuid`).join(', ')

beforeAll(async () => {
  t = await startTestDb()
  const person = (pid: string, key: string, region: string, unit: string, extra = 'FALSE, TRUE') =>
    `('${pid}', 'oid-cc-${key}', '${key}@cc.test', 'Person ${key}', '${region}', '${unit}', 'developer', ${extra})`
  await t.client.unsafe(`
    INSERT INTO region (id, code, display_name) VALUES ('${REGION_A}', 'cc-a', 'Campaign A'), ('${REGION_B}', 'cc-b', 'Campaign B');
    INSERT INTO org_unit (id, region_id, path, code, display_name, unit_type, is_cost_owning_unit) VALUES
      ('${UNIT_A}', '${REGION_A}', 'plat'::ltree, 'cc-plat-a', 'Platform A', 'bu', TRUE),
      ('${SQUAD_A}', '${REGION_A}', 'plat.squad'::ltree, 'cc-squad-a', 'Squad A', 'team', FALSE),
      ('${UNIT_B}', '${REGION_B}', 'plat'::ltree, 'cc-plat-b', 'Platform B', 'bu', TRUE);
    INSERT INTO teammate (id, entra_oid, email, display_name, region_id, org_unit_id, role, provisional, is_active) VALUES
      ${[
        person(A[0]!, 'a1', REGION_A, UNIT_A),
        person(A[1]!, 'a2', REGION_A, UNIT_A),
        person(A[2]!, 'a3', REGION_A, UNIT_A),
        person(A[3]!, 'a4', REGION_A, UNIT_A),
        person(A[4]!, 'a5', REGION_A, SQUAD_A),
        ...B.map((b, i) => person(b, `b${i + 1}`, REGION_B, UNIT_B)),
        person(PROVISIONAL, 'prov', REGION_A, UNIT_A, 'TRUE, TRUE'),
        person(LEFT, 'left', REGION_A, UNIT_A, 'FALSE, FALSE'),
      ].join(',\n      ')};
    INSERT INTO project (id, code, code_hash, display_name, type, region_id, cost_owning_unit_id) VALUES
      ('${PROJECT}', 'CC-1', 'h-cc-1', 'Campaign project', 'internal', '${REGION_A}', '${UNIT_A}'),
      ('${EMPTY_PROJECT}', 'CC-2', 'h-cc-2', 'Nobody here', 'internal', '${REGION_A}', '${UNIT_A}');
    INSERT INTO project_assignment (project_id, teammate_id, effective) VALUES
      ('${PROJECT}', '${A[0]}', '[2026-01-01, 2099-01-01)'::tstzrange),
      ('${PROJECT}', '${A[1]}', '[2026-01-01, 2099-01-01)'::tstzrange),
      ('${PROJECT}', '${B[0]}', '[2026-01-01, 2099-01-01)'::tstzrange),
      ('${PROJECT}', '${A[2]}', '[2026-01-01, 2026-06-01)'::tstzrange);
    INSERT INTO reporting_line (oid, parent_oid, display_name) VALUES
      ('${MANAGER_OID}', NULL, 'Person a1'), ('oid-cc-a2', '${MANAGER_OID}', 'Person a2'), ('oid-cc-a3', '${MANAGER_OID}', 'Person a3');
    INSERT INTO reporting_line_chain (ancestor_oid, descendant_oid, depth) VALUES
      ('${MANAGER_OID}', '${MANAGER_OID}', 0), ('${MANAGER_OID}', 'oid-cc-a2', 1), ('${MANAGER_OID}', 'oid-cc-a3', 1),
      ('oid-cc-a2', 'oid-cc-a2', 0), ('oid-cc-a3', 'oid-cc-a3', 0);
  `)

  // why(invariant): the audience moves 3:1 frontier to 1:3 on the start day, the rest of the organisation stays 2:2, and the provisional and departed people spend only on the frontier model, so letting them in would move every figure.
  const usage = (ids: string[], opusBefore: number, opusAfter: number, sonnetBefore: number, sonnetAfter: number) => `
    INSERT INTO attribution_aggregate
      (scope_type, scope_id, period_start, period_end, period_kind, tool, model, token_type, query_source, total_tokens, total_cost_usd, record_count)
    SELECT 'teammate', p, d::timestamp AT TIME ZONE 'UTC', (d + 1)::timestamp AT TIME ZONE 'UTC', 'day', 'claude-code', m.model, 'output',
           'repl_main_thread', 1000, CASE WHEN d < '${START}'::date THEN m.pre ELSE m.post END, 1
      FROM unnest(ARRAY[${inList(ids)}]) p,
           generate_series('2026-08-01'::date, '2027-02-10'::date, interval '1 day') g(ts),
           LATERAL (SELECT g.ts::date AS d) dd,
           (VALUES ('${OPUS}', ${opusBefore}, ${opusAfter}), ('${SONNET}', ${sonnetBefore}, ${sonnetAfter})) m(model, pre, post)
     WHERE (CASE WHEN d < '${START}'::date THEN m.pre ELSE m.post END) > 0;`
  await t.client.unsafe(
    usage(A, 3, 1, 1, 3) + usage(B, 2, 2, 2, 2) + usage([PROVISIONAL, LEFT], 100, 100, 0, 0),
  )

  const card = (cardId: string, region: string | null, from: string, to: string, version: number) =>
    `('${cardId}', 'anthropic:claude-code', '[${from}, ${to})'::tstzrange, 'list', '{"source":"test"}'::jsonb, ${version}, ${region ? `'${region}'` : 'NULL'}, NULL)`
  const lines = (cardId: string, sonnetIn: number) =>
    [
      `('${cardId}', 'input', 1000000, 15, '${OPUS}', 'opus')`,
      `('${cardId}', 'output', 1000000, 75, '${OPUS}', 'opus')`,
      `('${cardId}', 'cache-read', 1000000, 1.5, '${OPUS}', 'opus')`,
      `('${cardId}', 'input', 1000000, ${sonnetIn}, 'claude-sonnet', 'sonnet')`,
      `('${cardId}', 'output', 1000000, ${sonnetIn * 5}, 'claude-sonnet', 'sonnet')`,
      `('${cardId}', 'cache-read', 1000000, ${sonnetIn / 10}, 'claude-sonnet', 'sonnet')`,
    ].join(', ')
  // why(invariant): migration 0004 seeds a live organisation-wide Claude card over this same range, and only one live card may cover a scope (rate_card_scope_key_effective_excl), so every seeded one is retired before it was ever in force and the test's own organisation card stands alone.
  await t.client.unsafe(`
    UPDATE rate_card SET retired_at = '2026-01-01T00:00:00Z'
     WHERE scope_key = 'anthropic:claude-code' AND region_id IS NULL AND cou_id IS NULL AND retired_at IS NULL;
    INSERT INTO rate_card (id, scope_key, effective, basis, provenance, version, region_id, cou_id) VALUES
      ${card(CARD_ORG, null, '2026-01-01', '2099-01-01', 1)},
      ${card(CARD_A_OLD, REGION_A, '2026-01-01', '2026-12-01', 1)},
      ${card(CARD_A_NEW, REGION_A, '2026-12-01', '2099-01-01', 2)};
    INSERT INTO rate_line (rate_card_id, unit, unit_qty, unit_cost_usd, model, notes) VALUES
      ('${CARD_ORG}', 'input', 1000000, 99, NULL, 'organisation'),
      ${lines(CARD_A_OLD, 4)},
      ${lines(CARD_A_NEW, 6)};
  `)

  const leverDay = (day: string, who: string, findings: string[], r1: [number, number] = [0, 0]) =>
    `('${day}', '${who}', NULL, 10, ${r1[0]}, ${r1[1]}, 0, 0, '${JSON.stringify(findings.map((f) => ({ id: f, headline: f, levers: ['R1'], range: null })))}'::jsonb)`
  await t.client.unsafe(`
    INSERT INTO finops_lever_day (day, teammate_id, project_id, spend_usd, r1_low_usd, r1_high_usd, combined_low_usd, combined_high_usd, findings) VALUES
      ${leverDay('2026-11-09', A[0]!, ['frontier-overreliance'])},
      ${leverDay('2026-11-09', A[1]!, ['frontier-overreliance'])},
      ${leverDay('2026-11-09', A[2]!, ['frontier-overreliance', 'cache-hit-starvation'])},
      ${leverDay('2026-11-09', A[3]!, [])},
      ${leverDay('2026-11-09', A[4]!, ['cache-hit-starvation'])},
      ${B.map((b) => leverDay('2026-11-09', b, [])).join(', ')},
      ${leverDay('2026-12-10', A[0]!, [])},
      ${leverDay('2026-12-10', A[1]!, ['frontier-overreliance'])},
      ${leverDay('2026-12-19', A[0]!, [], [5, 10])},
      ${leverDay('2026-12-19', A[1]!, [], [2, 4])},
      ${leverDay('2026-12-19', A[2]!, [])},
      ${leverDay('2026-12-19', A[3]!, [])},
      ${leverDay('2026-12-19', A[4]!, [])},
      ${leverDay('2026-12-19', B[0]!, [], [100, 200])};
    INSERT INTO finops_lever_run (day, completed_at, people, history) VALUES ('2026-12-19', now(), 3, '{}'::jsonb);
  `)

  await t.client.unsafe(`
    INSERT INTO finops_campaign (id, name, ask, owner_teammate_id, lever, measure, target_value, target_day, start_day, decision_day,
                                 audience_kind, audience_unit_id, audience_region_id, archived_at, archived_by, created_by) VALUES
      ('${C_UNIT}', 'Unit campaign', 'Ask', '${A[0]}', 'R1', 'frontier-share', 0.4, 30, '${START}', '2026-12-20', 'unit', '${UNIT_A}', NULL, NULL, NULL, '${A[0]}'),
      ('${C_ARCHIVED}', 'Archived campaign', 'Ask', '${A[0]}', 'R1', 'frontier-share', 0.4, 30, '${START}', '2026-12-20', 'organisation', NULL, NULL, now(), '${A[0]}', '${A[0]}');
  `)
}, 180_000)

afterAll(async () => {
  await stopTestDb(t)
})

const inputOf = (lines: { unit: string; model: string | null; unit_cost_usd: number }[], model: string | null) =>
  lines.filter((l) => l.unit === 'input' && l.model === model).map((l) => l.unit_cost_usd)

const memberIds = async (audience: CampaignAudience, at = DAY_30_REACHED.now) =>
  [...(await t.db.execute<{ id: string }>(sql`SELECT m.id::text AS id FROM (${audienceMemberIds(audience, at)}) m ORDER BY 1`))].map((r) => r.id)

describe('audience membership', () => {
  it('a unit audience takes its subtree in its own region only, never the same path in another region', async () => {
    expect(await memberIds(UNIT)).toEqual(A)
    expect(await memberIds({ kind: 'unit', unitId: SQUAD_A })).toEqual([A[4]])
    expect(await memberIds({ kind: 'unit', unitId: UNIT_B })).toEqual(B)
  })

  it('leaves out provisional people and people who have left, in every kind', async () => {
    for (const kind of AUDIENCE_KINDS) {
      const ids = await memberIds(AUDIENCES[kind])
      expect(ids, kind).not.toContain(PROVISIONAL)
      expect(ids, kind).not.toContain(LEFT)
    }
    expect(await memberIds({ kind: 'organisation' })).toEqual([...A, ...B])
    expect(await memberIds({ kind: 'region', regionId: REGION_A })).toEqual(A)
  })

  it('a project audience is its members at the instant given, and a reporting line is the manager and everyone below', async () => {
    expect(await memberIds(AUDIENCES.project)).toEqual([A[0], A[1], B[0]].sort())
    expect(await memberIds(AUDIENCES.project, '2026-03-01T00:00:00.000Z')).toEqual([A[0], A[1], A[2], B[0]].sort())
    expect(await memberIds(AUDIENCES.group)).toEqual([A[0], A[1], A[2]])
  })

  it('describes each kind, and gives null for a target that no longer resolves', async () => {
    expect(await describeAudience(t.db, UNIT, DAY_30_REACHED.now)).toEqual({ kind: 'unit', id: UNIT_A, name: 'Platform A', members: 5 })
    expect(await describeAudience(t.db, AUDIENCES.project, DAY_30_REACHED.now)).toMatchObject({ name: 'CC-1 Campaign project', members: 3 })
    expect(await describeAudience(t.db, AUDIENCES.group, DAY_30_REACHED.now)).toMatchObject({ name: 'Person a1', members: 3 })
    expect(await describeAudience(t.db, { kind: 'organisation' }, DAY_30_REACHED.now)).toMatchObject({ id: null, members: 11 })
    expect(await describeAudience(t.db, { kind: 'unit', unitId: id(999) }, DAY_30_REACHED.now)).toBeNull()
    expect(await describeAudience(t.db, { kind: 'group', managerOid: 'oid-nobody' }, DAY_30_REACHED.now)).toBeNull()
  })

  it('names and counts many campaigns in one read exactly as one audience is described, a gone target included', async () => {
    const audiences: CampaignAudience[] = [...AUDIENCE_KINDS.map((k) => AUDIENCES[k]), { kind: 'group', managerOid: 'oid-nobody' }]
    const rows = audiences.map((audience, i) => ({ id: id(700 + i), audience }))
    for (const { id: cid, audience: a } of rows)
      await t.client`
        INSERT INTO finops_campaign (id, name, ask, owner_teammate_id, lever, measure, target_value, target_day, start_day, decision_day,
                                     audience_kind, audience_region_id, audience_unit_id, audience_project_id, audience_group_oid, created_by)
        VALUES (${cid}::uuid, 'Batch audiences', 'Ask', ${A[0]!}::uuid, 'R1', 'frontier-share', 0.4, 30, ${START}::date, '2026-12-20'::date,
                ${a.kind}, ${a.kind === 'region' ? a.regionId : null}::uuid, ${a.kind === 'unit' ? a.unitId : null}::uuid,
                ${a.kind === 'project' ? a.projectId : null}::uuid, ${a.kind === 'group' ? a.managerOid : null}, ${A[0]!}::uuid)`
    try {
      const batch = await describeCampaignAudiences(t.db, rows, DAY_30_REACHED.now)
      for (const r of rows) expect(batch.get(r.id), r.audience.kind).toEqual(await describeAudience(t.db, r.audience, DAY_30_REACHED.now))
      expect(batch.get(rows.at(-1)!.id)).toBeNull()
      expect(batch.get(rows[0]!.id)).toEqual({ kind: 'organisation', id: null, name: 'Whole organisation', members: 11 })
    } finally {
      await t.client`DELETE FROM finops_campaign WHERE name = 'Batch audiences'`
    }
  })

  it('campaignsContaining tests the person against each live campaign with the same rules', async () => {
    await t.client`INSERT INTO finops_campaign (id, name, ask, owner_teammate_id, lever, measure, target_value, target_day, start_day, decision_day,
                                                audience_kind, audience_region_id, created_by)
                   VALUES (${C_REGION_B}::uuid, 'Region B', 'Ask', ${A[0]!}::uuid, 'R1', 'frontier-share', 0.4, 30, ${START}::date, '2026-12-20'::date,
                           'region', ${REGION_B}::uuid, ${A[0]!}::uuid)`
    try {
      const of = async (who: string) =>
        [...(await t.db.execute<{ id: string }>(sql`SELECT x.id::text AS id FROM (${campaignsContaining(who, DAY_30_REACHED.now)}) x ORDER BY 1`))].map((r) => r.id)
      expect(await of(A[4]!)).toEqual([C_UNIT])
      expect(await of(B[2]!)).toEqual([C_REGION_B])
      expect(await of(PROVISIONAL)).toEqual([])
    } finally {
      await t.client`DELETE FROM finops_campaign WHERE id = ${C_REGION_B}::uuid`
    }
  })

  it('lists the pickers: levers with their measures, live units with their region', async () => {
    const o = await campaignOptions(t.db, DAY_30_REACHED.now, true)
    expect(o.units).toContainEqual({ id: UNIT_B, name: 'Platform B', regionName: 'Campaign B' })
    expect(o.levers.find((l) => l.lever === 'R1')!.measures).toEqual(['frontier-share', 'cost-per-active-day'])
    expect(o.projects.map((p) => p.code)).toContain('CC-1')
  })
})

describe('rate lines on a date, for a region or the organisation', () => {
  it('takes the card in force at the instant given, so a card change between baseline and checkpoint is seen', async () => {
    expect(inputOf(await fetchRateLines(t.db, { regionId: REGION_A }, '2026-11-01T00:00:00.000Z'), 'claude-sonnet')).toEqual([4])
    expect(inputOf(await fetchRateLines(t.db, { regionId: REGION_A }, '2026-12-10T00:00:00.000Z'), 'claude-sonnet')).toEqual([6])
  })

  it('an organisation scope reads only cards that belong to no region', async () => {
    const lines = await fetchRateLines(t.db, { regionId: null }, '2026-12-10T00:00:00.000Z')
    expect(inputOf(lines, null)).toEqual([99])
    expect(inputOf(lines, 'claude-sonnet')).toEqual([])
  })

  it("gives an audience one set of lines per pricing scope, each the lines one of its people gets", async () => {
    const at = '2026-12-10'
    const byScope = await fetchAudienceRateLines(t.db, audienceMemberIds({ kind: 'organisation' }, DAY_30_REACHED.now), at)
    expect([...byScope.keys()].sort()).toEqual([`${REGION_A}|${UNIT_A}`, `${REGION_B}|${UNIT_B}`].sort())
    const sorted = (lines: RateLineLite[]) => lines.map((l) => JSON.stringify(l)).sort()
    expect(sorted(byScope.get(`${REGION_A}|${UNIT_A}`)!)).toEqual(sorted(await fetchRateLines(t.db, { teammateId: A[4]! }, `${at}T00:00:00.000Z`)))
    expect(sorted(byScope.get(`${REGION_B}|${UNIT_B}`)!)).toEqual(sorted(await fetchRateLines(t.db, { teammateId: B[0]! }, `${at}T00:00:00.000Z`)))
    expect(inputOf(byScope.get(`${REGION_A}|${UNIT_A}`)!, 'claude-sonnet')).toEqual([6])
    expect(inputOf(byScope.get(`${REGION_B}|${UNIT_B}`)!, 'claude-sonnet')).toEqual([])
  })
})

describe('computeCampaignResult', () => {
  it('measures the unit against its own baseline, with the rest of the organisation for reference', async () => {
    const r = await computeCampaignResult(t.db, row(UNIT), DAY_30_REACHED)
    expect(r.computedThrough).toBe('2026-12-19')
    expect(r.audience).toEqual({ kind: 'unit', id: UNIT_A, name: 'Platform A', members: 5 })
    expect(r.reference).toEqual({ name: 'Rest of the organisation', members: 6 })
    expect(r.baseline.primary.audience).toBeCloseTo(0.75, 9)
    expect(r.baseline.primary.rest).toBeCloseTo(0.5, 9)
    expect(r.baseline.second!.audience).toBeCloseTo(4, 9)
    const [d30, d60] = r.checkpoints
    expect(d30!.reached).toBe(true)
    expect(d30!.primary!.audience.after).toBeCloseTo(0.25, 9)
    expect(d30!.primary!.rest!.after).toBeCloseTo(0.5, 9)
    expect(d30!.targetMet).toBe(true)
    expect(d60).toMatchObject({ reached: false, primary: null, avoidedUsdPerMonth: null })
    expect(r.series.primary.points.at(-1)!.day).toBe('2026-12-19')
    expect(r.series.primary.points.find((p) => p.day === '2026-11-09')!.audience).toBeCloseTo(0.75, 9)
    expect(r.remainingPotential).toEqual({ range: { low: 7, high: 14 }, leverDay: '2026-12-19' })
    expect(r.guardrail.activeDevelopersPerWeek).toEqual({ before: 5, after: 5 })
    expect(r.guardrail.baselineDevelopers).toBe(5)
  })

  const gapOn = (lines: RateLineLite[]) => {
    const move = priceFrontierMove([{ tool: 'claude-code', model: OPUS, cost_usd: 1 }], lines)
    return move.saving / move.pricedUsd
  }

  it('prices dollars avoided on the card in force on the checkpoint day', async () => {
    const r = await computeCampaignResult(t.db, row(UNIT), DAY_30_REACHED)
    const onCheckpoint = await fetchRateLines(t.db, { regionId: REGION_A }, '2026-12-10T00:00:00.000Z')
    const onBaseline = await fetchRateLines(t.db, { regionId: REGION_A }, '2026-11-01T00:00:00.000Z')
    expect(gapOn(onCheckpoint)).not.toBeCloseTo(gapOn(onBaseline), 3)
    const classified = 14 * 5 * 4
    expect(r.checkpoints[0]!.avoidedUsdPerMonth!).toBeCloseTo(0.5 * classified * gapOn(onCheckpoint) * MONTH_PER_WINDOW, 6)
  })

  it('keeps pricing a checkpoint on the card in force that day after that card is retired', async () => {
    const day30 = '2026-12-10T00:00:00.000Z'
    const classified = 14 * 5 * 4
    const gap = gapOn(await fetchRateLines(t.db, { regionId: REGION_A }, day30))
    await t.client`UPDATE rate_card SET retired_at = '2026-12-15T00:00:00Z' WHERE id = ${CARD_A_NEW}::uuid`
    try {
      expect(inputOf(await fetchRateLines(t.db, { regionId: REGION_A }, day30), 'claude-sonnet')).toEqual([6])
      expect(inputOf(await fetchRateLines(t.db, { regionId: REGION_A }, '2026-12-16T00:00:00.000Z'), 'claude-sonnet')).toEqual([])
      const r = await computeCampaignResult(t.db, row(UNIT), DAY_30_REACHED)
      expect(r.checkpoints[0]!.avoidedUsdPerMonth!).toBeCloseTo(0.5 * classified * gap * MONTH_PER_WINDOW, 6)
    } finally {
      await t.client`UPDATE rate_card SET retired_at = NULL WHERE id = ${CARD_A_NEW}::uuid`
    }
  })

  // why(invariant): savings are priced per pricing scope, so region A's own share change (0.75 to 0.25) prices A's classified spend, while the organisation-wide change (27/44 to 17/44) would understate it; region B moved nothing and its card prices no Opus output, so it adds nothing.
  it("prices an audience across regions on each person's own cards: a region whose card has no line for the model adds nothing", async () => {
    const r = await computeCampaignResult(t.db, row({ kind: 'organisation' }), DAY_30_REACHED)
    const onCheckpoint = await fetchRateLines(t.db, { regionId: REGION_A }, '2026-12-10T00:00:00.000Z')
    const c = r.checkpoints[0]!
    expect(c.primary!.audience.before! - c.primary!.audience.after!).toBeCloseTo(10 / 44, 9)
    const shareChangeA = 0.75 - 0.25
    const classifiedA = 14 * 5 * 4
    expect(c.avoidedUsdPerMonth!).toBeCloseTo(shareChangeA * classifiedA * gapOn(onCheckpoint) * MONTH_PER_WINDOW, 6)
  })

  const unitMembers = () => audienceMemberIds(UNIT, DAY_30_REACHED.now)
  const LEVER_DAY = '2026-12-19'

  it('has no remaining potential, never zero, when the audience has no row on the lever day', async () => {
    expect(await fetchRemainingPotential(t.db, unitMembers(), 'R1', '2026-07-01')).toBeNull()
    expect(await fetchRemainingPotential(t.db, unitMembers(), 'R1', LEVER_DAY)).toEqual({ range: { low: 7, high: 14 }, leverDay: LEVER_DAY })
  })

  it("has no remaining potential while anyone in the audience is still due a row, as when their snapshot failed", async () => {
    await t.client`DELETE FROM finops_lever_day WHERE day = ${LEVER_DAY}::date AND teammate_id = ${A[4]!}::uuid`
    try {
      expect(await fetchRemainingPotential(t.db, unitMembers(), 'R1', LEVER_DAY)).toBeNull()
      expect((await computeCampaignResult(t.db, row(UNIT), DAY_30_REACHED)).remainingPotential).toBeNull()
    } finally {
      await t.client.unsafe(`INSERT INTO finops_lever_day (day, teammate_id, project_id, spend_usd, findings)
                             VALUES ('${LEVER_DAY}', '${A[4]}', NULL, 10, '[]'::jsonb)`)
    }
    expect(await fetchRemainingPotential(t.db, unitMembers(), 'R1', LEVER_DAY)).not.toBeNull()
  })

  describe('a frontier lever whose findings are unpriced', () => {
    const finding = (id: string, pricedUsd: number) => ({
      id,
      headline: id,
      levers: [id === 'frontier-overreliance' ? 'R1' : 'R9'],
      range: null,
      pricing: { pricedUsd, unpricedUsd: 40, noLineModels: [OPUS], noWorkhorseModels: [] },
    })
    const setFindings = async (who: string, findings: unknown[], r1: [number, number]) => {
      await t.client`UPDATE finops_lever_day SET findings = ${JSON.stringify(findings)}::jsonb, r1_low_usd = ${r1[0]}, r1_high_usd = ${r1[1]}
                      WHERE day = ${LEVER_DAY}::date AND teammate_id = ${who}::uuid AND project_id IS NULL`
    }
    const restore = async () => {
      await setFindings(A[0]!, [], [5, 10])
      await setFindings(A[1]!, [], [2, 4])
    }

    it('reads as not priced, never $0, when none of the audience is priced, as Opportunities reads it', async () => {
      try {
        await setFindings(A[0]!, [finding('frontier-overreliance', 0)], [0, 0])
        await setFindings(A[1]!, [finding('frontier-overreliance', 0), finding('subagents-on-frontier', 25)], [0, 0])
        expect(await fetchRemainingPotential(t.db, unitMembers(), 'R1', LEVER_DAY)).toEqual({
          notPriced: `Not priced: no rate line for ${OPUS}`,
          leverDay: LEVER_DAY,
        })
        expect((await computeCampaignResult(t.db, row(UNIT), DAY_30_REACHED)).remainingPotential).toMatchObject({ notPriced: expect.any(String) })
        expect(await fetchRemainingPotential(t.db, unitMembers(), 'R9', LEVER_DAY)).toEqual({ range: { low: 0, high: 0 }, leverDay: LEVER_DAY })
        expect(await fetchRemainingPotential(t.db, unitMembers(), 'R4', LEVER_DAY)).toEqual({ range: { low: 0, high: 0 }, leverDay: LEVER_DAY })
      } finally {
        await restore()
      }
    })

    it('sums the priced people where some are priced and some not', async () => {
      try {
        await setFindings(A[0]!, [finding('frontier-overreliance', 30)], [5, 10])
        await setFindings(A[1]!, [finding('frontier-overreliance', 0)], [0, 0])
        expect(await fetchRemainingPotential(t.db, unitMembers(), 'R1', LEVER_DAY)).toEqual({ range: { low: 5, high: 10 }, leverDay: LEVER_DAY })
      } finally {
        await restore()
      }
    })
  })

  it('shows people changed as pending until every audience member due a row has one', async () => {
    const r = await computeCampaignResult(t.db, row(UNIT), DAY_30_REACHED)
    expect(r.checkpoints[0]!.peopleChanged).toEqual({ available: false, pending: 3 })
  })

  it('hides the reference when the audience is the organisation', async () => {
    const r = await computeCampaignResult(t.db, row({ kind: 'organisation' }), DAY_30_REACHED)
    expect(r.reference).toBeNull()
    expect(r.checkpoints[0]!.primary!.rest).toBeNull()
    expect(r.baseline.primary.audience).toBeCloseTo((5 * 3 + 6 * 2) / (5 * 4 + 6 * 4), 9)
  })

  it('fails closed: an audience that no longer resolves, or holds nobody, gives null figures', async () => {
    const gone: CampaignAudience[] = [{ kind: 'unit', unitId: id(999) }, { kind: 'project', projectId: EMPTY_PROJECT }]
    for (const audience of gone) {
      const r = await computeCampaignResult(t.db, row(audience), DAY_30_REACHED)
      expect(r.audience.members).toBe(0)
      expect(r.audience.gone).toBe(audience.kind === 'unit' ? true : undefined)
      expect(r.guardrail.baselineDevelopers).toBeNull()
      expect(r.baseline.primary).toEqual({ audience: null, rest: null })
      expect(r.checkpoints[0]).toMatchObject({ reached: true, primary: null, avoidedUsdPerMonth: null, peopleChanged: null })
      expect(r.remainingPotential).toBeNull()
    }
    expect((await computeCampaignResult(t.db, row({ kind: 'unit', unitId: id(999) }), DAY_30_REACHED)).audience.name).toBe(AUDIENCE_NOT_FOUND)
  })

  describe('state table: audience kind x start past/today/future x checkpoints reached', () => {
    const cases: { label: string; start: string; now: string; reached: number }[] = [
      { label: 'future start', start: '2027-01-15', now: '2026-12-20T05:00:00Z', reached: 0 },
      { label: 'starts today', start: '2026-12-20', now: '2026-12-20T05:00:00Z', reached: 0 },
      { label: 'past, none reached', start: '2026-12-01', now: '2026-12-20T05:00:00Z', reached: 0 },
      { label: 'past, day 30 reached', start: START, now: '2026-12-20T05:00:00Z', reached: 1 },
      { label: 'past, day 60 reached', start: START, now: '2027-01-12T05:00:00Z', reached: 2 },
      { label: 'past, day 90 reached', start: START, now: '2027-02-10T05:00:00Z', reached: 3 },
    ]
    for (const kind of AUDIENCE_KINDS)
      for (const c of cases)
        it(`${kind}, ${c.label}`, async () => {
          const clock: ServerClock = resolveServerClock(new Date(c.now))
          const r = await computeCampaignResult(t.db, row(AUDIENCES[kind], { startDay: c.start }), clock)
          expect(r.checkpoints.filter((k) => k.reached)).toHaveLength(c.reached)
          for (const k of r.checkpoints)
            if (k.reached) {
              expect(k.primary!.audience.before).not.toBeNull()
              expect(k.primary!.audience.after).not.toBeNull()
              expect(k.avoidedUsdPerMonth).not.toBeNull()
              expect(k.peopleChanged).not.toBeNull()
            } else expect([k.primary, k.second, k.targetMet, k.avoidedUsdPerMonth, k.peopleChanged]).toEqual([null, null, null, null, null])
          expect(r.baseline.primary.audience === null).toBe(c.start > clock.today)
          expect(r.reference === null).toBe(kind === 'organisation')
          expect(r.current === null).toBe(r.windows.dayIndex === null || r.windows.dayIndex < 13)
          expect(r.series.primary.points.at(-1)!.day).toBe(r.windows.shownThrough)
        })
  })
})

describe('the disowned-session read for many people gives each person the verdict of their own read', () => {
  const window = { startIso: '2026-06-01T00:00:00.000Z', endIso: '2026-07-01T00:00:00.000Z' }

  beforeAll(async () => {
    await t.client.unsafe(`
      INSERT INTO instance_attestation (instance_id, principal_oid, teammate_id, tool, region_id, org_unit_id, project_code_hash, raw_project_code) VALUES
        ('${INSTANCE_A1}', 'p-cc-a1', '${A[0]}', 'claude-code', '${REGION_A}', '${UNIT_A}', 'h', 'P'),
        ('${INSTANCE_B1}', 'p-cc-b1', '${B[0]}', 'claude-code', '${REGION_B}', '${UNIT_B}', 'h', 'P');
      INSERT INTO attribution_record (instance_id, claude_session_id, teammate_id, region_id, org_unit_id, tool, model, token_type,
                                      tokens, cost_usd, fidelity_tier, cost_basis, ts_event, query_source) VALUES
        ('${INSTANCE_A1}', 'sess-cc-q', '${A[0]}', '${REGION_A}', '${UNIT_A}', 'claude-code', '${OPUS}', 'output', 100, 5, 'tier-1', 'estimated', '2026-06-10T03:00:00Z', 'repl_main_thread'),
        ('${INSTANCE_A1}', 'sess-cc-q', '${A[0]}', '${REGION_A}', '${UNIT_A}', 'claude-code', '${OPUS}', 'output', 100, 7, 'tier-1', 'estimated', '2026-06-11T03:00:00Z', 'repl_main_thread'),
        ('${INSTANCE_A1}', 'sess-cc-ok', '${A[0]}', '${REGION_A}', '${UNIT_A}', 'claude-code', '${OPUS}', 'output', 100, 11, 'tier-1', 'estimated', '2026-06-10T04:00:00Z', 'repl_main_thread'),
        ('${INSTANCE_B1}', NULL, '${B[0]}', '${REGION_B}', '${UNIT_B}', 'claude-code', '${SONNET}', 'input', 300, 3, 'tier-1', 'estimated', '2026-06-12T03:00:00Z', NULL);
      INSERT INTO session_quarantine (conversation_id, instance_id, teammate_id, region_id, org_unit_id, session_ts_start, session_ts_end, instance_ts_start, reason, resolved_at) VALUES
        ('sess-cc-q', '${INSTANCE_A1}', '${A[0]}', '${REGION_A}', '${UNIT_A}', now(), now(), now(), 'api-uncorroborated', NULL),
        ('sess-cc-ok', '${INSTANCE_A1}', '${A[0]}', '${REGION_A}', '${UNIT_A}', now(), now(), now(), 'api-uncorroborated', now()),
        ('${INSTANCE_B1}', '${INSTANCE_B1}', '${B[0]}', '${REGION_B}', '${UNIT_B}', now(), now(), now(), 'api-uncorroborated', NULL);
    `)
  })

  interface Cell extends Record<string, unknown> {
    teammate_id?: string
    day: string
    tool: string
    model: string
    token_type: string
    query_source: string | null
    tokens: string
    cost_usd: string
  }
  const norm = (rows: Cell[]) =>
    rows
      .map((r) => `${r.day}|${r.tool}|${r.model}|${r.token_type}|${r.query_source}|${Number(r.tokens)}|${Number(r.cost_usd)}`)
      .sort()

  it('matches the one-person read for each person, through both conversation arms', async () => {
    const many = [
      ...(await t.db.execute<Cell>(
        sql`SELECT d.teammate_id::text AS teammate_id, d.* FROM (${disownedLedgerCellsForPeopleSql(sql`SELECT unnest(ARRAY[${A[0]!}::uuid, ${B[0]!}::uuid])`, window)}) d`,
      )),
    ]
    for (const who of [A[0]!, B[0]!]) {
      const one = [...(await t.db.execute<Cell>(sql`SELECT * FROM (${disownedLedgerCellsSql(who, window)}) d`))]
      expect(norm(many.filter((r) => r.teammate_id === who)), who).toEqual(norm(one))
      expect(one.length, who).toBeGreaterThan(0)
    }
    const a1 = many.filter((r) => r.teammate_id === A[0]!).reduce((s, r) => s + Number(r.cost_usd), 0)
    expect(a1).toBe(12)
  })
})

describe('refreshCampaignResults and the finops-levers worker', () => {
  it('writes the missing F1 rows for people changed, then stores the result; an archived campaign is never refreshed', async () => {
    const first = await refreshCampaignResults(t.db, DAY_30_REACHED, Date.now() + 120_000)
    expect(first).toEqual({ refreshed: 1, peopleSnapshotted: 3, campaignsFailed: 0 })
    const stored = await readCampaignResult(t.db, C_UNIT)
    expect(stored!.computedThrough).toBe('2026-12-19')
    expect(stored!.checkpoints[0]!.peopleChanged).toEqual({ available: true, changed: 2, had: 3, audience: 5 })
    expect(await readCampaignResult(t.db, C_ARCHIVED)).toBeNull()
  })

  it('leaves a result that is current and complete alone, and refreshes one that is behind', async () => {
    expect(await refreshCampaignResults(t.db, DAY_30_REACHED, Date.now() + 120_000)).toEqual({ refreshed: 0, peopleSnapshotted: 0, campaignsFailed: 0 })
    const stale = await computeCampaignResult(t.db, (await readCampaign(t.db, C_UNIT))!, resolveServerClock(new Date('2026-12-02T05:00:00Z')))
    await storeCampaignResult(t.db, C_UNIT, stale)
    expect((await readCampaignResult(t.db, C_UNIT))!.computedThrough).toBe('2026-12-01')
    expect(await refreshCampaignResults(t.db, DAY_30_REACHED, Date.now() + 120_000)).toEqual({ refreshed: 1, peopleSnapshotted: 0, campaignsFailed: 0 })
    expect((await readCampaignResult(t.db, C_UNIT))!.computedThrough).toBe('2026-12-19')
  })

  it('stops before starting work once the deadline has passed', async () => {
    await storeCampaignResult(t.db, C_UNIT, await computeCampaignResult(t.db, (await readCampaign(t.db, C_UNIT))!, resolveServerClock(new Date('2026-12-02T05:00:00Z'))))
    expect(await refreshCampaignResults(t.db, DAY_30_REACHED, Date.now() - 1)).toEqual({ refreshed: 0, peopleSnapshotted: 0, campaignsFailed: 0 })
    expect((await readCampaignResult(t.db, C_UNIT))!.computedThrough).toBe('2026-12-01')
  })

  it('does not store a result whose computation ended after the deadline', async () => {
    const deadline = Date.now() + 120_000
    let calls = 0
    const clockSpy = vi.spyOn(Date, 'now').mockImplementation(() => (++calls <= 2 ? deadline - 1 : deadline))
    try {
      expect(await refreshCampaignResults(t.db, DAY_30_REACHED, deadline)).toEqual({ refreshed: 0, peopleSnapshotted: 0, campaignsFailed: 0 })
    } finally {
      clockSpy.mockRestore()
    }
    expect(calls).toBeGreaterThanOrEqual(3)
    expect((await readCampaignResult(t.db, C_UNIT))!.computedThrough).toBe('2026-12-01')
  })

  it('the worker refreshes campaigns after it completes the day and reports the counts', async () => {
    const out = await runFinopsLevers(t.db, { now: new Date('2026-12-20T05:00:00Z') })
    expect(out).toMatchObject({ leverDay: '2026-12-19', remaining: 0, campaignsRefreshed: 1, campaignPeopleSnapshotted: 0 })
    expect((await readCampaignResult(t.db, C_UNIT))!.computedThrough).toBe('2026-12-19')
    expect(await readCampaignResult(t.db, C_ARCHIVED)).toBeNull()
  })

  it('takes a stored body that breaks the contract as due, never a throw, and replaces it', async () => {
    await t.client`UPDATE finops_campaign_result SET body = '{"computedThrough": "2026-12-19", "checkpoints": null}'::jsonb
                    WHERE campaign_id = ${C_UNIT}::uuid`
    expect(await readCampaignResult(t.db, C_UNIT)).toBeNull()
    expect(await refreshCampaignResults(t.db, DAY_30_REACHED, Date.now() + 120_000)).toEqual({ refreshed: 1, peopleSnapshotted: 0, campaignsFailed: 0 })
    expect((await readCampaignResult(t.db, C_UNIT))!.computedThrough).toBe('2026-12-19')
  })

  it('stores a refreshed result only while the campaign is live and unchanged since it was read', async () => {
    const before = (await readCampaign(t.db, C_UNIT))!
    const result = await computeCampaignResult(t.db, before, resolveServerClock(new Date('2026-12-02T05:00:00Z')))
    const storedThrough = async () => (await readCampaignResult(t.db, C_UNIT))!.computedThrough
    try {
      await t.client`UPDATE finops_campaign SET target_value = 0.3 WHERE id = ${C_UNIT}::uuid`
      expect(await storeIfCurrent(t.db, before, result)).toBe(false)
      await t.client`UPDATE finops_campaign SET target_value = 0.4, archived_at = now(), archived_by = ${A[0]!}::uuid WHERE id = ${C_UNIT}::uuid`
      expect(await storeIfCurrent(t.db, before, result)).toBe(false)
      expect(await storedThrough()).toBe('2026-12-19')
    } finally {
      await t.client`UPDATE finops_campaign SET target_value = 0.4, archived_at = NULL, archived_by = NULL WHERE id = ${C_UNIT}::uuid`
    }
    expect(await storeIfCurrent(t.db, before, result)).toBe(true)
    expect(await storedThrough()).toBe('2026-12-01')
  })

  it('a campaign that fails is counted once and named, also when its people fail before its result does', async () => {
    const refuse = (table: string) =>
      t.client.unsafe(`CREATE TRIGGER refuse_for_test BEFORE INSERT OR UPDATE ON ${table} FOR EACH ROW EXECUTE FUNCTION refuse_for_test()`)
    await t.client.unsafe(`CREATE FUNCTION refuse_for_test() RETURNS trigger LANGUAGE plpgsql AS $f$ BEGIN RAISE EXCEPTION 'refused for nobody@example.com'; END $f$`)
    try {
      await refuse('finops_campaign_result')
      const one = await refreshCampaignResults(t.db, DAY_30_REACHED, Date.now() + 120_000)
      expect(one).toMatchObject({ refreshed: 0, campaignsFailed: 1 })
      expect(one.firstFailure).toBe('Campaign Unit campaign: code P0001')

      await t.client`DELETE FROM finops_lever_day`
      await refuse('finops_lever_day')
      const both = await refreshCampaignResults(t.db, DAY_30_REACHED, Date.now() + 120_000)
      expect(both).toMatchObject({ refreshed: 0, peopleSnapshotted: 0, campaignsFailed: 1 })
      expect(both.firstFailure).toMatch(/^Campaign Unit campaign: \d+ person-days could not be written$/)
    } finally {
      await t.client.unsafe('DROP FUNCTION refuse_for_test() CASCADE')
    }
  })
})
