// @vitest-environment node
import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest'
import { startTestDb, stopTestDb, type TestDb } from '../helpers/db'
import * as schema from '../../../drizzle/schema'
import { fetchProjectAgentCost, toProjectAgentSection } from '../../../server/agent-cost/project-agent-cost'

let t: TestDb
let proj: string
let other: string

const FOUNDRY = '9a1e0000-0000-4000-8000-0000000000a1'
const FOUNDRY_TWO = '9a1e0000-0000-4000-8000-0000000000a2'
const MANUAL = '9a1e0000-0000-4000-8000-0000000000a3'

beforeAll(async () => {
  t = await startTestDb()
  const [r] = await t.db.insert(schema.region).values({ code: 'ac-p', displayName: 'AC P' }).returning()
  const [o] = await t.db.insert(schema.orgUnit).values({ regionId: r!.id, path: 'acp.svc', code: 'acp-svc', displayName: 'Svc', unitType: 'bu', isCostOwningUnit: true }).returning()
  const mk = async (code: string) => {
    const [p] = await t.db.insert(schema.project).values({ code, codeHash: `h-${code}`, displayName: code, type: 'billable', regionId: r!.id, costOwningUnitId: o!.id }).returning()
    return p!.id
  }
  proj = await mk('AC-P-1')
  other = await mk('AC-P-2')
}, 180_000)

afterAll(async () => {
  await stopTestDb(t)
}, 30_000)

beforeEach(async () => {
  await t.client`DELETE FROM agent_project_link`
  await t.client`DELETE FROM agent_cost_day`
  await t.client`DELETE FROM agent`
  await t.client`DELETE FROM agent_cost_read_status`
  await t.client`INSERT INTO agent (id, kind, foundry_resource, name) VALUES (${FOUNDRY}::uuid, 'foundry', 'acct-one', 'triage')`
})

async function cost(agent: string, day: string, usd: number | null) {
  await t.client`INSERT INTO agent_cost_day (agent_id, day, cost_usd, billing_currency, cost_billing, run_id) VALUES (${agent}::uuid, ${day}::date, ${usd}, ${usd === null ? 'EUR' : 'USD'}, ${usd ?? 1}, 'r')`
}
async function link(agent: string, project: string, from: string, to: string | null = null) {
  await t.client`INSERT INTO agent_project_link (agent_id, project_id, from_day, to_day) VALUES (${agent}::uuid, ${project}::uuid, ${from}::date, ${to}::date)`
}
async function status(deliveredThrough: string | null, firstTagged: string | null) {
  await t.client`INSERT INTO agent_cost_read_status (id, delivered_through, first_tagged_day) VALUES (1, ${deliveredThrough}::date, ${firstTagged}::date)`
}

describe('fetchProjectAgentCost', () => {
  it('returns nothing for a project with no linked agent', async () => {
    const r = await fetchProjectAgentCost(t.db, proj, '2026-11-01', '2026-11-20')
    expect(r.agents).toEqual([])
    expect(r.days).toEqual([])
    expect(r.incomplete).toEqual([])
  })

  it('counts a link only from its from day, and stops at its to day', async () => {
    for (const d of ['2026-11-01', '2026-11-02', '2026-11-03', '2026-11-04', '2026-11-05']) await cost(FOUNDRY, d, 10)
    await link(FOUNDRY, other, '2026-11-01', '2026-11-02')
    await link(FOUNDRY, proj, '2026-11-03', '2026-11-04')
    await status('2026-11-20', '2026-11-01')
    const r = await fetchProjectAgentCost(t.db, proj, '2026-11-01', '2026-11-20')
    expect(r.days.map((d) => d.day)).toEqual(['2026-11-03', '2026-11-04'])
    expect(r.incomplete).toEqual([])
    expect(toProjectAgentSection(r).agents[0]).toMatchObject({ runUsd: 20, noPerAgentFigure: false })
    const o = await fetchProjectAgentCost(t.db, other, '2026-11-01', '2026-11-20')
    expect(o.days.map((d) => d.day)).toEqual(['2026-11-01', '2026-11-02'])
  })

  it('keeps one name under two Foundry resources apart', async () => {
    await t.client`INSERT INTO agent (id, kind, foundry_resource, name) VALUES (${FOUNDRY_TWO}::uuid, 'foundry', 'acct-two', 'triage')`
    await cost(FOUNDRY, '2026-11-01', 3)
    await cost(FOUNDRY_TWO, '2026-11-01', 5)
    await link(FOUNDRY, proj, '2026-11-01')
    await link(FOUNDRY_TWO, other, '2026-11-01')
    await status('2026-11-20', '2026-11-01')
    const r = await fetchProjectAgentCost(t.db, proj, '2026-11-01', '2026-11-20')
    expect(r.agents).toEqual([{ id: FOUNDRY, kind: 'foundry', name: 'triage', foundryResource: 'acct-one' }])
    expect(r.days).toEqual([{ day: '2026-11-01', agentId: FOUNDRY, costUsd: 3 }])
  })

  it('marks an undelivered day older than the two-day allowance incomplete, and clears it when delivered_through advances', async () => {
    await link(FOUNDRY, proj, '2026-11-01')
    await status('2026-11-17', '2026-11-01')
    let r = await fetchProjectAgentCost(t.db, proj, '2026-11-01', '2026-11-20')
    expect(r.incomplete).toEqual([{ reason: 'not-delivered', detail: { days: 1, fromDay: '2026-11-18', toDay: '2026-11-18' } }])
    expect(r.stillFillingDays).toEqual(['2026-11-19', '2026-11-20'])
    await t.client`UPDATE agent_cost_read_status SET delivered_through = '2026-11-18'`
    r = await fetchProjectAgentCost(t.db, proj, '2026-11-01', '2026-11-20')
    expect(r.incomplete).toEqual([])
    expect(r.stillFillingDays).toEqual(['2026-11-19', '2026-11-20'])
  })

  it('flags a day with no US dollar figure', async () => {
    await cost(FOUNDRY, '2026-11-02', null)
    await cost(FOUNDRY, '2026-11-03', 4)
    await link(FOUNDRY, proj, '2026-11-01')
    await status('2026-11-20', '2026-11-01')
    const r = await fetchProjectAgentCost(t.db, proj, '2026-11-01', '2026-11-20')
    expect(r.incomplete).toEqual([{ reason: 'not-usd', detail: { days: 1 } }])
    expect(r.days.find((d) => d.day === '2026-11-02')?.costUsd).toBeNull()
    expect(toProjectAgentSection(r).days).toEqual([{ day: '2026-11-03', costUsd: 4 }])
  })

  it('flags a linked manual agent with its name and kind, and gives it no figure', async () => {
    await t.client`INSERT INTO agent (id, kind, name, region_id) VALUES (${MANUAL}::uuid, 'copilot-studio', 'hr-bot', (SELECT id FROM region LIMIT 1))`
    await link(MANUAL, proj, '2026-11-01')
    await status('2026-11-20', '2026-11-01')
    const r = await fetchProjectAgentCost(t.db, proj, '2026-11-01', '2026-11-20')
    expect(r.incomplete).toEqual([{ reason: 'manual-agent', detail: { agents: [{ name: 'hr-bot', kind: 'copilot-studio' }] } }])
    expect(toProjectAgentSection(r).agents[0]).toMatchObject({ runUsd: null, noPerAgentFigure: true })
  })

  it('does not call days before the first tagged day incomplete', async () => {
    await link(FOUNDRY, proj, '2026-11-01')
    await status('2026-11-10', '2026-11-05')
    const r = await fetchProjectAgentCost(t.db, proj, '2026-11-01', '2026-11-15')
    expect(r.incomplete).toEqual([{ reason: 'not-delivered', detail: { days: 3, fromDay: '2026-11-11', toDay: '2026-11-13' } }])
    await t.client`UPDATE agent_cost_read_status SET delivered_through = '2026-11-13'`
    expect((await fetchProjectAgentCost(t.db, proj, '2026-11-01', '2026-11-15')).incomplete).toEqual([])
    await t.client`UPDATE agent_cost_read_status SET delivered_through = '2026-11-02', first_tagged_day = '2026-11-12'`
    const late = await fetchProjectAgentCost(t.db, proj, '2026-11-01', '2026-11-15')
    expect(late.incomplete).toEqual([{ reason: 'not-delivered', detail: { days: 2, fromDay: '2026-11-12', toDay: '2026-11-13' } }])
  })
})
