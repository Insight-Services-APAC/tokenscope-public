// @vitest-environment node
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { startTestDb, stopTestDb, type TestDb } from '../helpers/db'
import { routeEvent } from '../helpers/route-event'
import { grantReportAccess } from '../helpers/report-access'
import type { Session } from '../../../server/utils/auth'
import type { PracticeBody, PracticeCell } from '../../../shared/finops/practice'
import type { OpportunitiesBody } from '../../../shared/finops/opportunities'
import { resolveServerClock, shiftUtcDay } from '../../../shared/reports/clock'
import { COPILOT_INPUT_HANDOFF_KEY } from '../../../server/usage/copilot-fresh-input'
import { runFinopsNightly } from '../../../server/finops/nightly'
import { computePracticeDay, neededDays, runPracticeDays, trendSundays } from '../../../server/finops/practice-store'
import opportunitiesHandler from '../../../server/api/v1/finops/opportunities.get'
import practiceHandler from '../../../server/api/v1/finops/practice/index.get'
import exportHandler from '../../../server/api/v1/finops/practice/export.get'

const id = (n: number) => `9a1e0000-0000-4000-8000-0000000e${String(n).padStart(4, '0')}`
const NORTH = id(1)
const SOUTH = id(2)
const UNITS = { [NORTH]: id(3), [SOUTH]: id(4) }
const READER = id(10)
const LEAVER = id(20)
const PROVISIONAL = id(21)
const DISOWNER = id(22)
const IDE_ONLY = id(23)
const NORTH_PEOPLE = [11, 12, 13, 14, 15].map(id)
const SOUTH_PEOPLE = [16, 17].map(id)

const clock = resolveServerClock(new Date())
const day = clock.settledThrough
const later = () => Date.now() + 120_000

let t: TestDb

const as = (role: string, teammateId = READER): Session =>
  ({ teammateId, email: `${role}@pr.test`, displayName: role, role, regionId: NORTH, orgPath: 'n', issuedAt: '2026-12-01T00:00:00.000Z' }) as unknown as Session
const get = async <T>(handler: unknown, session: Session, query: Record<string, string> = {}) =>
  (await (handler as (e: unknown) => Promise<unknown>)(routeEvent({ method: 'GET', session, query }))) as T
const page = (query: Record<string, string> = {}) => get<PracticeBody>(practiceHandler, as('developer'), query)
const cell = (b: PracticeBody, key: string, tool: 'claude-code' | 'copilot-interactive' | 'codex' = 'claude-code') =>
  b.rows.find((r) => r.key === key)!.cells[tool] as Extract<PracticeCell, { kind: 'share' }>

async function teammate(teammateId: string, region: string, over: { active?: boolean; provisional?: boolean } = {}) {
  await t.client`
    INSERT INTO teammate (id, entra_oid, email, display_name, region_id, org_unit_id, role, is_active, provisional)
    VALUES (${teammateId}::uuid, ${'oid-' + teammateId}, ${teammateId + '@pr.test'}, 'P', ${region}::uuid, ${UNITS[region]!}::uuid, 'developer',
            ${over.active ?? true}, ${over.provisional ?? false})`
}
async function used(teammateId: string, on: string, tool: string, tokenType: string, tokens: number, usd: number, model = 'claude-opus-4-8') {
  await t.client`
    INSERT INTO attribution_aggregate
      (scope_type, scope_id, period_start, period_end, period_kind, tool, model, token_type, query_source, total_tokens, total_cost_usd, record_count)
    VALUES ('teammate', ${teammateId}::uuid, (${on}::timestamp AT TIME ZONE 'UTC'), ((${on}::date + 1)::timestamp AT TIME ZONE 'UTC'),
            'day', ${tool}, ${model}, ${tokenType}, 'repl_main_thread', ${tokens}, ${usd}, 1)`
}
async function signals(teammateId: string, tool: string, name: string, value: number, count = 20) {
  const instance = crypto.randomUUID()
  await t.client`
    INSERT INTO instance_attestation (instance_id, principal_oid, teammate_id, tool, ts_start, region_id, org_unit_id, attestation_state)
    VALUES (${instance}::uuid, 'o', ${teammateId}::uuid, ${tool}, now(), ${NORTH}::uuid, ${UNITS[NORTH]!}::uuid, 'unassigned')`
  await t.client`
    INSERT INTO usage_signal_record (instance_id, teammate_id, tool, signal_name, value, ts_event, source_run_id)
    SELECT ${instance}::uuid, ${teammateId}::uuid, ${tool}, ${name}, ${value}, (${day}::timestamp AT TIME ZONE 'UTC') + n * interval '1 minute', 'r' || n
      FROM generate_series(1, ${count}::int) n`
}
const handoff = (value: string) =>
  t.client`INSERT INTO kv_store (mount, key, value) VALUES ('usage-rollup', ${COPILOT_INPUT_HANDOFF_KEY}, ${value})
           ON CONFLICT (mount, key) DO UPDATE SET value = EXCLUDED.value`

beforeAll(async () => {
  t = await startTestDb()
  process.env.DATABASE_URL = t.url
  for (const [region, code] of [[NORTH, 'pn'], [SOUTH, 'ps']] as const) {
    await t.client`INSERT INTO region (id, code, display_name) VALUES (${region}::uuid, ${code}, ${code})`
    await t.client`INSERT INTO org_unit (id, region_id, path, code, display_name, unit_type, is_cost_owning_unit)
      VALUES (${UNITS[region]!}::uuid, ${region}::uuid, ${code}::ltree, ${code + '-bu'}, ${code}, 'bu', true)`
  }
  for (const p of [READER, ...NORTH_PEOPLE, DISOWNER, IDE_ONLY]) await teammate(p, NORTH)
  for (const p of SOUTH_PEOPLE) await teammate(p, SOUTH)
  await teammate(LEAVER, NORTH, { active: false })
  await teammate(PROVISIONAL, NORTH, { provisional: true })
  await grantReportAccess(t.client, READER, 'finops')

  for (const p of [...NORTH_PEOPLE, ...SOUTH_PEOPLE, LEAVER, PROVISIONAL]) {
    await used(p, day, 'claude-code', 'output', 1000, 60)
    await used(p, shiftUtcDay(day, -3), 'claude-code', 'input', 1000, 40, p === NORTH_PEOPLE[0] ? 'claude-haiku-4-5' : undefined)
  }
  for (const week of trendSundays(clock.today).slice(6)) for (const p of NORTH_PEOPLE) await used(p, shiftUtcDay(week, -27), 'claude-code', 'input', 1, 0.01)
  await used(NORTH_PEOPLE[0]!, day, 'copilot-cli', 'input', 500, 1, 'gpt-6.1-terra')
  await signals(NORTH_PEOPLE[0]!, 'copilot-cli', 'turn_count', 9)
  await signals(NORTH_PEOPLE[1]!, 'claude-code', 'turn_count', 30)

  const instance = crypto.randomUUID()
  await used(DISOWNER, day, 'claude-code', 'output', 777, 300)
  await t.client`
    INSERT INTO instance_attestation (instance_id, principal_oid, teammate_id, tool, ts_start, region_id, org_unit_id, attestation_state)
    VALUES (${instance}::uuid, 'o', ${DISOWNER}::uuid, 'claude-code', now(), ${NORTH}::uuid, ${UNITS[NORTH]!}::uuid, 'unassigned')`
  await t.client`
    INSERT INTO attribution_record
      (instance_id, claude_session_id, teammate_id, region_id, org_unit_id, tool, model, token_type, tokens, cost_usd, fidelity_tier, cost_basis, ts_event, query_source)
    VALUES (${instance}::uuid, 'conv-disowned', ${DISOWNER}::uuid, ${NORTH}::uuid, ${UNITS[NORTH]!}::uuid, 'claude-code', 'claude-opus-4-8', 'output', 777, 300,
            'tier-1', 'estimated', (${day}::timestamp AT TIME ZONE 'UTC') + interval '1 hour', 'repl_main_thread')`
  await t.client`
    INSERT INTO session_quarantine
      (conversation_id, instance_id, teammate_id, region_id, org_unit_id, session_ts_start, session_ts_end, instance_ts_start, cost_usd, tokens, reason)
    VALUES ('conv-disowned', ${instance}::uuid, ${DISOWNER}::uuid, ${NORTH}::uuid, ${UNITS[NORTH]!}::uuid, now(), now(), now(), 300, 777, 'api-uncorroborated')`
  await t.client`
    INSERT INTO usage_rollup_daily (day, teammate_id, region_id, org_unit_id, tool, model, usage_provenance, basis, cost_usd, tokens, record_count)
    VALUES (${day}::date, ${IDE_ONLY}::uuid, ${NORTH}::uuid, ${UNITS[NORTH]!}::uuid, 'copilot-cli', NULL, 'provider-usage', 'own-tag', 3, 0, 1),
           (${day}::date, ${NORTH_PEOPLE[0]!}::uuid, ${NORTH}::uuid, ${UNITS[NORTH]!}::uuid, 'copilot-cli', 'gpt-6.1-terra', 'otel', 'own-tag', 1, 500, 1)`
}, 180_000)

afterAll(async () => {
  if (t) await stopTestDb(t)
}, 30_000)

describe('the practice figures', () => {
  it('wait until the stored Copilot counts are corrected', async () => {
    expect(await runPracticeDays(t.db, clock, later())).toEqual({ practiceDaysComputed: 0, practiceDaysDue: 0, practiceDaysFailed: 0 })
    expect((await page()).clock.day).toBeNull()
    await expect(get(exportHandler, as('developer'))).rejects.toMatchObject({ statusCode: 409 })
    await handoff('done')
  })

  it('hold back the savings snapshots too, until their own 28 days are corrected', async () => {
    const snapshots = async () => (await t.client<{ n: number }[]>`SELECT COUNT(*)::int AS n FROM finops_lever_day`)[0]!.n
    for (const step of ['armed', `convert:${shiftUtcDay(day, -26)}`]) {
      await handoff(step)
      const run = await runFinopsNightly(t.db)
      expect(run).toMatchObject({ leverDay: day, people: 0, practiceDaysComputed: 0 })
      expect(run.remaining).toBeGreaterThan(0)
      expect(await snapshots()).toBe(0)
    }
    await handoff('done')
  })

  it('go on from where a run stopped, newest day first', async () => {
    let left = 2
    const twoDays: typeof computePracticeDay = async (db, d, deadline) => (left-- > 0 ? computePracticeDay(db, d, deadline) : null)
    const all = neededDays(clock).length
    expect(await runPracticeDays(t.db, clock, later(), twoDays)).toEqual({ practiceDaysComputed: 2, practiceDaysDue: all - 2, practiceDaysFailed: 0 })
    const partial = await page()
    expect(partial.clock.day).toBe(day)
    expect(partial.weeksPending).toBeGreaterThanOrEqual(11)
    const run = await runFinopsNightly(t.db)
    expect(run).toMatchObject({ leverDay: day, practiceDaysComputed: all - 2, practiceDaysDue: 0, practiceDaysFailed: 0 })
    expect(await runPracticeDays(t.db, clock, later())).toEqual({ practiceDaysComputed: 0, practiceDaysDue: 0, practiceDaysFailed: 0 })
    expect((await page()).weeksPending).toBe(0)
  })

  it('leave out disowned sessions and provisional people, and keep people who have left', async () => {
    const body = await page()
    expect(body.activeDevelopers).toBe(NORTH_PEOPLE.length + SOUTH_PEOPLE.length + 1)
    expect(cell(body, 'model-routing')).toMatchObject({ state: 'ok', judged: 8, showing: 7, active: 8 })
  })

  it('keep a region to its own people, and the regions add up to the organisation', async () => {
    const [north, south] = [await page({ region: NORTH }), await page({ region: SOUTH })]
    expect(north.activeDevelopers + south.activeDevelopers).toBe((await page()).activeDevelopers)
    expect(cell(north, 'model-routing')).toMatchObject({ judged: 6, showing: 5 })
    expect(cell(south, 'model-routing')).toMatchObject({ state: 'too-few', value: null, judged: 2 })
  })

  it("count a tool's own signals only, and say how many people the detail leaves out", async () => {
    const body = await page()
    expect(cell(body, 'long-tasks')).toMatchObject({ kind: 'missing' })
    expect(cell(body, 'long-tasks', 'copilot-interactive')).toMatchObject({ judged: 1, showing: null, state: 'too-few' })
    expect(body.tools.find((c) => c.tool === 'copilot-interactive')).toMatchObject({ active: 1, anyUse: 2 })
  })

  it('agree with Opportunities for the same day', async () => {
    const practice = await page()
    const o = await get<OpportunitiesBody>(opportunitiesHandler, as('developer'))
    expect(o.clock.leverDay).toBe(practice.clock.day)
    expect(practice.costPerDevDay.value).toBeCloseTo(o.kpis.costPerDevDay.mean!, 4)
    expect(practice.frontierShare.value).toBeCloseTo(o.kpis.modelFit.value!, 6)
  })

  it('draw a week only once the tool was in use for its whole 28 days', async () => {
    const points = (await page()).frontierShare.points
    expect(points.slice(0, 6)).toEqual([null, null, null, null, null, null])
    expect(points[6]).not.toBeNull()
  })

  it('drop the days the page no longer needs, and keep the last one while the new day is not in', async () => {
    const old = shiftUtcDay(day, -200)
    await t.client`INSERT INTO finops_practice_day (day, body) VALUES (${old}::date, '{}'::jsonb)`
    await t.client`
      INSERT INTO finops_practice_day (day, body) SELECT day - 1, body FROM finops_practice_day WHERE day = ${day}::date ON CONFLICT DO NOTHING`
    await t.client`DELETE FROM finops_practice_day WHERE day = ${day}::date`
    const failing: typeof computePracticeDay = async () => null
    await runPracticeDays(t.db, clock, later(), failing)
    expect((await page()).clock.day).toBe(shiftUtcDay(day, -1))
    await runPracticeDays(t.db, clock, later())
    const days = (await t.client<{ day: string }[]>`SELECT day::text AS day FROM finops_practice_day ORDER BY 1`).map((r) => r.day)
    expect(days).toEqual(neededDays(clock))
  })
})

describe('usage without a price', () => {
  it('makes the cost a floor in its own region, and only there', async () => {
    const [who] = SOUTH_PEOPLE
    await used(who!, day, 'codex', 'input', 900, 0, 'gpt-unpriced')
    await t.client`
      INSERT INTO usage_rollup_daily (day, teammate_id, region_id, org_unit_id, tool, model, usage_provenance, basis, cost_usd, tokens, unpriced_tokens, record_count)
      VALUES (${day}::date, ${who!}::uuid, ${SOUTH}::uuid, ${UNITS[SOUTH]!}::uuid, 'codex', 'gpt-unpriced', 'otel-emitted', 'own-tag', 0, 900, 900, 1)`
    await t.client`DELETE FROM finops_practice_day WHERE day = ${day}::date`
    await runPracticeDays(t.db, clock, later())
    expect((await page({ region: SOUTH })).costPerDevDay).toMatchObject({ lowerBound: true, change: null })
    expect((await page({ region: NORTH })).costPerDevDay.lowerBound).toBe(false)
    expect((await page()).costPerDevDay.lowerBound).toBe(true)
  })
})

describe('a Codex request that raised credits and reported no tokens or price', () => {
  it('counts the person, the day once, and the missing price', async () => {
    const before = await page({ region: NORTH })
    const activeDays = async () =>
      (await t.client<{ days: number }[]>`
        SELECT (body->'regions'->${NORTH}->>'activeDays')::int AS days FROM finops_practice_day WHERE day = ${day}::date`)[0]!.days
    const daysBefore = await activeDays()
    await t.client`
      INSERT INTO usage_rollup_daily (day, teammate_id, region_id, org_unit_id, tool, model, usage_provenance, basis, cost_usd, tokens, unpriced_records, record_count)
      SELECT d::date, p::uuid, ${NORTH}::uuid, ${UNITS[NORTH]!}::uuid, 'codex', 'gpt-credits', 'otel-emitted', 'own-tag', 0, 0, 1, 1
        FROM unnest(${[IDE_ONLY, NORTH_PEOPLE[1]!]}::text[]) p, unnest(${[day]}::text[]) d`
    await t.client`DELETE FROM finops_practice_day WHERE day = ${day}::date`
    await runPracticeDays(t.db, clock, later())
    const after = await page({ region: NORTH })
    expect(after.activeDevelopers, 'only the person with nothing else is new').toBe(before.activeDevelopers + 1)
    expect(after.costPerDevDay).toMatchObject({ lowerBound: true, change: null })
    expect(after.tools.find((c) => c.tool === 'codex')!.active).toBe(2)
    expect(await activeDays(), 'a day with other use is not counted twice').toBe(daysBefore + 1)
  })
})

describe('a day that fails', () => {
  it('is counted, stays due, and does not stop the others', async () => {
    await t.client`DELETE FROM finops_practice_day`
    const all = neededDays(clock).length
    const oneFails: typeof computePracticeDay = async (db, d, deadline) => {
      if (d === day) throw new Error('boom')
      return computePracticeDay(db, d, deadline)
    }
    expect(await runPracticeDays(t.db, clock, later(), oneFails)).toEqual({ practiceDaysComputed: all - 1, practiceDaysDue: 1, practiceDaysFailed: 1 })
    expect(await runPracticeDays(t.db, clock, later())).toEqual({ practiceDaysComputed: 1, practiceDaysDue: 0, practiceDaysFailed: 0 })
  })
})

describe('who may read them', () => {
  it('Admins and holders of an active FinOps grant, nobody else', async () => {
    expect((await get<PracticeBody>(practiceHandler, as('platform-admin'))).clock.day).toBe(day)
    for (const role of ['developer', 'manager', 'admin'])
      await expect(get(practiceHandler, as(role, NORTH_PEOPLE[0])), role).rejects.toMatchObject({ statusCode: 403 })
  })

  it('the page names nobody, and the export writes its audit row', async () => {
    const audits = async () => (await t.client<{ n: number }[]>`SELECT count(*)::int AS n FROM audit_event WHERE event_type = 'finops-practice-exported'`)[0]!.n
    const names = (text: string) => [...NORTH_PEOPLE, ...SOUTH_PEOPLE, LEAVER, IDE_ONLY, '@pr.test'].filter((n) => text.includes(n))
    expect(names(JSON.stringify(await page()))).toEqual([])
    expect(await audits()).toBe(0)
    const csv = await get<string>(exportHandler, as('developer'), { region: SOUTH })
    expect(csv).toContain('Too small to judge')
    expect(names(csv)).toEqual([])
    expect(await audits()).toBe(1)
  })
})
