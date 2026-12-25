// @vitest-environment node
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { startTestDb, stopTestDb, type TestDb } from '../helpers/db'
import { rebuildUsageRollup } from '../helpers/usage-rollup'
import { createCapturingDb } from '../volume/harness'
import { resolveServerClock } from '../../../shared/reports/clock'
import { resolveProjectOwnGate, type ProjectOwnGate } from '../../../server/usage/rollup-gate'
import { ONE_PROJECT_PAGE, completeOneProjectSpend, completeProjectPeople, completeProjectSpendByMember } from '../../../server/usage/complete-spend'
import { loadTeamChange } from '../../../server/projects/team-change'
import { momPaceWindow, resolveReportWindow } from '../../../server/reporting/params'

const id = (n: number) => `9a1e0000-0000-4000-8000-${String(n).padStart(12, '0')}`
const REGION = id(1)
const UNIT = id(2)
const P = id(3)
const OTHER = id(4)
const ANA = id(11)
const BEN = id(12)
const LEFT = id(13)
const DEFAULTER = id(14)
const COVERED = id(15)
const STRANGER = id(16)
const PEOPLE = [ANA, BEN, LEFT, DEFAULTER, COVERED, STRANGER]

const NOW = new Date('2026-08-25T12:00:00.000Z')
const clock = resolveServerClock(NOW)
// why(invariant): August compares with July, inside the sweep horizon; July compares with June, before it.
const MONTHS = ['2026-08', '2026-07'] as const

let t: TestDb

async function use(who: string, project: string | null, at: string, usd: number, o: { unpriced?: boolean } = {}): Promise<void> {
  await t.client`
    INSERT INTO attribution_record (instance_id, claude_session_id, teammate_id, project_id, region_id, org_unit_id, cost_owning_unit_id,
                                    tool, model, token_type, tokens, cost_usd, fidelity_tier, cost_basis, ts_event, source_run_id, metadata)
    VALUES (${who}::uuid, ${`s-${who.slice(-2)}-${at}`}, ${who}::uuid, ${project}::uuid, ${REGION}::uuid, ${UNIT}::uuid, ${UNIT}::uuid,
            ${o.unpriced ? 'codex' : 'claude-code'}, 'm', 'output', 1000, ${usd}, 'tier-1', 'estimated', ${at}::timestamptz, gen_random_uuid(),
            ${o.unpriced ? '{"cost_availability":"rate-unavailable"}' : '{}'}::text::jsonb)`
}

const windowsOf = (month: string) => {
  const win = resolveReportWindow({ month }, { now: NOW })
  return { win, window: { startIso: win.startIso, endIso: win.endIso }, starts: [win.startIso, momPaceWindow(win.monthRange!, NOW).startIso] }
}
const gateFor = async (month: string): Promise<ProjectOwnGate> => {
  const g = await resolveProjectOwnGate(t.db, clock.now, P, windowsOf(month).starts)
  expect(g, 'a shut gate would compare live with live').not.toBeNull()
  return g!
}

async function figures(month: string, own: ProjectOwnGate | null) {
  const { win, window } = windowsOf(month)
  const page = { ...ONE_PROJECT_PAGE, own }
  return {
    change: await loadTeamChange(t.db, P, win, clock.settledThrough, page),
    people: await completeProjectPeople(t.db, P, window, page),
    spend: await completeOneProjectSpend(t.db, P, window, page),
  }
}
const previousOf = (f: Awaited<ReturnType<typeof figures>>) =>
  Object.fromEntries(Object.entries(f.change.change.members).map(([k, v]) => [k, v.previous_usd]))

async function sameAsLive(month: string, own: ProjectOwnGate) {
  const served = await figures(month, own)
  expect(served).toEqual(await figures(month, null))
  return served
}

async function build(): Promise<void> {
  await rebuildUsageRollup(t.db)
  await t.client`DELETE FROM usage_rollup_refresh`
  await t.client`DELETE FROM usage_rollup_rebuild`
  await t.client`INSERT INTO kv_store (mount, key, value)
    VALUES ('usage-rollup', 'backfill-complete', now()::text), ('usage-rollup', 'wide-through', ${clock.today}), ('usage-rollup', 'wide-days', '62')
    ON CONFLICT (mount, key) DO UPDATE SET value = EXCLUDED.value`
  await t.client`INSERT INTO worker_run (worker_name, status, started_at) VALUES ('usage-rollup', 'success', now())`
}

beforeAll(async () => {
  t = await startTestDb()
  await t.client`INSERT INTO region (id, code, display_name) VALUES (${REGION}::uuid, 'og', 'OG')`
  await t.client`INSERT INTO org_unit (id, region_id, path, code, display_name, unit_type, is_cost_owning_unit)
    VALUES (${UNIT}::uuid, ${REGION}::uuid, 'og', 'og', 'OG', 'bu', true)`
  for (const p of [P, OTHER]) {
    await t.client`INSERT INTO project (id, code, code_hash, display_name, type, region_id, cost_owning_unit_id)
      VALUES (${p}::uuid, ${p.slice(-3)}, ${'h' + p.slice(-3)}, ${p.slice(-3)}, 'billable', ${REGION}::uuid, ${UNIT}::uuid)`
  }
  for (const who of PEOPLE) {
    await t.client`INSERT INTO teammate (id, entra_oid, email, display_name, region_id, org_unit_id)
      VALUES (${who}::uuid, ${'oid' + who.slice(-2)}, ${who.slice(-2) + '@x.test'}, ${'P' + who.slice(-2)}, ${REGION}::uuid, ${UNIT}::uuid)`
    await t.client`INSERT INTO instance_attestation (instance_id, principal_oid, teammate_id, project_code_hash, raw_project_code, tool,
                                                     session_token_hash, ts_start, region_id, org_unit_id, cost_owning_unit_id)
      VALUES (${who}::uuid, ${'oid' + who.slice(-2)}, ${who}::uuid, 'h003', '003', 'claude-code', ${'tok' + who.slice(-2)},
              '2026-06-01', ${REGION}::uuid, ${UNIT}::uuid, ${UNIT}::uuid)`
  }
  for (const [who, basis] of [[DEFAULTER, 'own-default'], [COVERED, 'assigned']] as const) {
    const shares = JSON.stringify([{ p: P, pct: 100, b: basis, src: id(90) }])
    await t.client`INSERT INTO usage_effective (teammate_id, tool, period, basis, source_id, shares)
      VALUES (${who}::uuid, '*', '[2026-06-01,)'::daterange, ${basis}, ${id(90)}::uuid, ${shares}::text::jsonb)`
  }
  for (const who of [ANA, BEN]) {
    await t.client`INSERT INTO project_assignment (project_id, teammate_id, effective) VALUES (${P}::uuid, ${who}::uuid, '[2026-01-01,2099-01-01)'::tstzrange)`
  }
  await t.client`INSERT INTO project_assignment (project_id, teammate_id, effective) VALUES (${P}::uuid, ${LEFT}::uuid, '[2026-01-01,2026-07-20)'::tstzrange)`
}, 300_000)

afterAll(async () => {
  await stopTestDb(t)
}, 60_000)

beforeEach(async () => {
  await t.client`DELETE FROM attribution_record`
  await t.client`DELETE FROM unaccounted_usage`
  for (const [month, usd] of [['06', 10], ['07', 20], ['08', 40]] as const) {
    await use(ANA, P, `2026-${month}-03T09:00:00Z`, usd)
    await use(BEN, P, `2026-${month}-05T10:30:00Z`, 5)
    await use(BEN, P, `2026-${month}-06T10:30:00Z`, 0, { unpriced: true })
    await use(DEFAULTER, null, `2026-${month}-07T11:00:00Z`, 7)
    await use(COVERED, null, `2026-${month}-08T12:00:00Z`, 100)
    await use(STRANGER, OTHER, `2026-${month}-09T12:00:00Z`, 900)
  }
  await use(LEFT, P, '2026-06-10T10:00:00Z', 3)
  await use(LEFT, P, '2026-07-10T10:00:00Z', 6)
  await use(ANA, P, '2026-08-25T08:00:00Z', 11)
  await build()
}, 120_000)

describe.each(MONTHS)('the project page of %s', (month) => {
  const before = month === '2026-08' ? '2026-07' : '2026-06'
  const spent = month === '2026-08' ? { ana: '20.00', left: '6.00' } : { ana: '10.00', left: '3.00' }
  const usual = { [ANA]: spent.ana, [BEN]: '5.00', [DEFAULTER]: '7.00', [LEFT]: spent.left }

  it('equals the live read with a member who left, usage with no price, a default and an assignment', async () => {
    const g = await gateFor(month)
    expect([...g.members].sort()).toEqual([ANA, BEN, LEFT, DEFAULTER])
    expect(g.unproven).toEqual([])
    const f = await sameAsLive(month, g)
    expect(previousOf(f)).toEqual(usual)
    expect(f.change.change.members[BEN]).toMatchObject({ incomplete: true, change_usd: null })
    expect(f.spend.assignedUsd).toBe(100)
    const { window } = windowsOf(month)
    const strip = (rows: Awaited<ReturnType<typeof completeProjectSpendByMember>>) => rows.map((r) => ({ ...r, lastEvent: r.lastEvent && Date.parse(r.lastEvent) }))
    expect(strip(await completeProjectSpendByMember(t.db, P, window, { ...ONE_PROJECT_PAGE, own: g }))).toEqual(
      strip(await completeProjectSpendByMember(t.db, P, window, { assigned: 'live' })),
    )
  })

  it('takes the month before from the rollup, and asks for no raw row of it', async () => {
    const g = await gateFor(month)
    await t.client`UPDATE usage_rollup_daily SET cost_usd = cost_usd + 1000 WHERE teammate_id = ${ANA}::uuid AND day = ${`${before}-03`}::date`
    expect(previousOf(await figures(month, g))[ANA]).toBe((Number(spent.ana) + 1000).toFixed(2))
    const capture = createCapturingDb(t.url)
    try {
      const { win } = windowsOf(month)
      await loadTeamChange(capture.db, P, win, clock.settledThrough, { ...ONE_PROJECT_PAGE, own: g })
      const sent = capture.drain()
      expect(sent).toHaveLength(2)
      expect(sent.filter((s) => s.text.includes('v_resolved_usage'))).toEqual([])
    } finally {
      await capture.end()
    }
  })

  it('shows a late write to an old day, by a member', async () => {
    await use(ANA, P, `${before}-04T09:00:00Z`, 2)
    const g = await gateFor(month)
    expect(g.members).not.toContain(ANA)
    expect(g.members).toContain(BEN)
    expect(previousOf(await sameAsLive(month, g))).toEqual({ ...usual, [ANA]: (Number(spent.ana) + 2).toFixed(2) })
  })

  it('shows a late write to an old day, by someone the rollup has never seen on the project', async () => {
    await use(STRANGER, P, `${before}-04T09:00:00Z`, 13)
    const g = await gateFor(month)
    expect(g.unproven).toEqual([STRANGER])
    expect(previousOf(await sameAsLive(month, g))).toEqual({ ...usual, [STRANGER]: '13.00' })
  })

  it('shows usage moved onto the project after the rebuild', async () => {
    await t.client`UPDATE attribution_record SET project_id = ${P}::uuid, ts_recorded = now() WHERE teammate_id = ${STRANGER}::uuid`
    expect(previousOf(await sameAsLive(month, await gateFor(month)))).toEqual({ ...usual, [STRANGER]: '900.00' })
  })

  it('shows a late rest-of-day row put on the project, by someone the rollup has never seen on it', async () => {
    await t.client`INSERT INTO unaccounted_usage (teammate_id, region_id, org_unit_id, day, tool, cost_usd, tokens, project_id, project_basis)
      VALUES (${STRANGER}::uuid, ${REGION}::uuid, ${UNIT}::uuid, ${`${before}-04`}::date, 'claude-code', 17, 1000, ${P}::uuid, 'person-tag')`
    expect(previousOf(await sameAsLive(month, await gateFor(month)))).toEqual({ ...usual, [STRANGER]: '17.00' })
  })

  it('leaves a late write on another project out of it', async () => {
    await use(STRANGER, OTHER, `${before}-04T09:00:00Z`, 13)
    expect((await gateFor(month)).unproven).toEqual([])
  })

  // why(invariant): the write itself is aged past every write signal, so only the queue can say the rollup lacks it.
  describe.each([
    ['a rebuild of that person', () => t.client`INSERT INTO usage_rollup_rebuild (dedupe_key, people, first_day, last_day, reason) VALUES ('k', ARRAY[${STRANGER}::uuid], ${`${before}-01`}::date, ${`${before}-28`}::date, 'test')`],
    ['a rebuild of everyone', () => t.client`INSERT INTO usage_rollup_rebuild (dedupe_key, people, first_day, last_day, reason) VALUES ('k', NULL, ${`${before}-01`}::date, ${`${before}-28`}::date, 'test')`],
    ['a refresh of that person', () => t.client`INSERT INTO usage_rollup_refresh (teammate_id) VALUES (${STRANGER}::uuid)`],
  ])('with %s waiting', (_what, queue) => {
    it('reads what the rollup lacks live', async () => {
      await use(STRANGER, P, `${before}-04T09:00:00Z`, 13)
      await t.client`UPDATE attribution_record SET ts_recorded = '2026-06-01' WHERE teammate_id = ${STRANGER}::uuid`
      expect((await gateFor(month)).unproven, 'without the queue nothing says so').toEqual([])
      await queue()
      expect(previousOf(await sameAsLive(month, await gateFor(month)))).toEqual({ ...usual, [STRANGER]: '13.00' })
    })
  })
})

it('gives no gate when every window starts before the sweep horizon', async () => {
  expect(await resolveProjectOwnGate(t.db, clock.now, P, ['2026-06-01T00:00:00.000Z', '2026-05-01T00:00:00.000Z'])).toBeNull()
})

it('a gate with no word on who is unproven reads every person live but the proven', async () => {
  await use(STRANGER, P, '2026-07-04T09:00:00Z', 13)
  const bare = { ...(await gateFor('2026-08')), unproven: undefined }
  expect(previousOf(await sameAsLive('2026-08', bare))[STRANGER]).toBe('13.00')
})
