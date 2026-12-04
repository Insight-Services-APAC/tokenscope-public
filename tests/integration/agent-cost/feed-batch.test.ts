// @vitest-environment node
import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach } from 'vitest'
import { startTestDb, stopTestDb, type TestDb } from '../helpers/db'
import * as schema from '../../../drizzle/schema'
import { createCapturingDb } from '../volume/harness'
import { fetchFeedAgentCost } from '../../../server/agent-cost/feed-agent-cost'
import { agentFillingEstimateUsd, fetchProjectAgentCost, fetchProjectAgentCostBatch, toProjectAgentSection  } from '../../../server/agent-cost/project-agent-cost'
import { fetchAgentTotalsForProjects } from '../../../server/agent-cost/project-agent-totals'

let t: TestDb
const projects: string[] = []

const FOUNDRY = '9a1e0000-0000-4000-8000-0000000000b1'
const FOUNDRY_TWO = '9a1e0000-0000-4000-8000-0000000000b2'
const MANUAL = '9a1e0000-0000-4000-8000-0000000000b3'
const ON = 'https://acct.blob.core.windows.net/exports'

beforeAll(async () => {
  t = await startTestDb()
  const [r] = await t.db.insert(schema.region).values({ code: 'ac-b', displayName: 'AC B' }).returning()
  const [o] = await t.db.insert(schema.orgUnit).values({ regionId: r!.id, path: 'acb.svc', code: 'acb-svc', displayName: 'Svc', unitType: 'bu', isCostOwningUnit: true }).returning()
  for (let i = 0; i < 5; i++) {
    const [p] = await t.db.insert(schema.project).values({ code: `AC-B-${i}`, codeHash: `h-acb-${i}`, displayName: `AC-B-${i}`, type: 'billable', regionId: r!.id, costOwningUnitId: o!.id }).returning()
    projects.push(p!.id)
  }
}, 180_000)

afterAll(async () => {
  await stopTestDb(t)
}, 30_000)

beforeEach(async () => {
  await t.client`DELETE FROM agent_project_link`
  await t.client`DELETE FROM agent_cost_day`
  await t.client`DELETE FROM agent`
  await t.client`DELETE FROM agent_cost_read_status`
  await t.client`INSERT INTO agent (id, kind, foundry_resource, name) VALUES (${FOUNDRY}::uuid, 'foundry', 'acct-one', 'triage'), (${FOUNDRY_TWO}::uuid, 'foundry', 'acct-two', 'router')`
  await t.client`INSERT INTO agent (id, kind, name, region_id) VALUES (${MANUAL}::uuid, 'copilot-studio', 'hr-bot', (SELECT id FROM region LIMIT 1))`
  await t.client`INSERT INTO agent_cost_read_status (id, delivered_through, first_tagged_day) VALUES (1, '2026-11-20', '2026-11-01')`
})

afterEach(() => {
  delete process.env.NUXT_AGENT_COST_EXPORT_CONTAINER_URL
})

async function cost(agent: string, day: string, usd: number | null) {
  await t.client`INSERT INTO agent_cost_day (agent_id, day, cost_usd, billing_currency, cost_billing, run_id) VALUES (${agent}::uuid, ${day}::date, ${usd}, ${usd === null ? 'EUR' : 'USD'}, ${usd ?? 1}, 'r')`
}
async function link(agent: string, project: string, from: string, to: string | null = null) {
  await t.client`INSERT INTO agent_project_link (agent_id, project_id, from_day, to_day) VALUES (${agent}::uuid, ${project}::uuid, ${from}::date, ${to}::date)`
}

async function seedMixed() {
  for (const d of ['2026-11-02', '2026-11-03', '2026-11-04', '2026-11-19', '2026-11-20']) await cost(FOUNDRY, d, 10)
  await cost(FOUNDRY, '2026-11-05', null)
  await cost(FOUNDRY_TWO, '2026-11-03', 7)
  await cost(FOUNDRY_TWO, '2026-11-21', 100)
  await link(FOUNDRY, projects[0]!, '2026-11-01', '2026-11-14')
  await link(FOUNDRY_TWO, projects[1]!, '2026-11-03', '2026-11-10')
  await link(FOUNDRY, projects[1]!, '2026-11-15')
  await link(MANUAL, projects[2]!, '2026-11-01')
}

describe('fetchProjectAgentCostBatch', () => {
  it('gives each project the result the single-project read gives, for projects with different links', async () => {
    await seedMixed()
    const batch = await fetchProjectAgentCostBatch(t.db, projects, '2026-11-01', '2026-11-21', '2026-11-22', '2026-11-22')
    expect([...batch.keys()].sort()).toEqual([projects[0]!, projects[1]!, projects[2]!].sort())
    for (const id of projects.slice(0, 3)) {
      expect(batch.get(id)).toEqual(await fetchProjectAgentCost(t.db, id, '2026-11-01', '2026-11-21', '2026-11-22', '2026-11-22'))
    }
    expect(batch.get(projects[0]!)!.incomplete.map((i) => i.reason)).toContain('not-usd')
    expect(batch.get(projects[2]!)!.incomplete.map((i) => i.reason)).toEqual(['manual-agent'])
    expect(toProjectAgentSection(batch.get(projects[1]!)!).days.map((d) => d.day)).toEqual(['2026-11-03', '2026-11-19', '2026-11-20'])
  })

  it('reads a constant number of statements however many projects are linked', async () => {
    await seedMixed()
    const capture = createCapturingDb(t.url)
    try {
      capture.drain()
      await fetchFeedAgentCost(capture.db, [projects[0]!], '2026-11-01', '2026-11-22', '2026-11-21')
      const one = capture.drain().length
      await fetchFeedAgentCost(capture.db, projects, '2026-11-01', '2026-11-22', '2026-11-21')
      const many = capture.drain().length
      expect(one).toBe(2)
      expect(many).toBe(one)
    } finally {
      await capture.end()
    }
  })
})

describe('a window that starts after the settled day', () => {
  it('counts no imported but unsettled row, in the feed or in the totals', async () => {
    process.env.NUXT_AGENT_COST_EXPORT_CONTAINER_URL = ON
    await cost(FOUNDRY, '2026-11-22', 55)
    await link(FOUNDRY, projects[0]!, '2026-11-01')
    const feed = await fetchFeedAgentCost(t.db, [projects[0]!], '2026-11-22', '2026-11-24', '2026-11-20')
    expect(feed.get(projects[0]!)!.agentCost).toBeNull()
    const totals = await fetchAgentTotalsForProjects(t.db, [projects[0]!], '2026-11-22', '2026-11-23', '2026-11-20')
    expect(totals.get(projects[0]!)!.costUsd).toBe(0)
    expect(totals.get(projects[0]!)!.daily.size).toBe(0)
    const inside = await fetchAgentTotalsForProjects(t.db, [projects[0]!], '2026-11-01', '2026-11-23', '2026-11-20')
    expect(inside.get(projects[0]!)!.costUsd).toBe(0)
  })
})

describe('the summary pace with still-filling agent days', () => {
  it('estimates the day that is not delivered yet at the agents pace instead of leaving it as zero', async () => {
    process.env.NUXT_AGENT_COST_EXPORT_CONTAINER_URL = ON
    for (let n = 1; n <= 20; n++) await cost(FOUNDRY, `2026-11-${String(n).padStart(2, '0')}`, 10)
    await link(FOUNDRY, projects[0]!, '2026-11-01')
    const totals = (await fetchAgentTotalsForProjects(t.db, [projects[0]!], '2026-11-01', '2026-11-22', '2026-11-21')).get(projects[0]!)!
    expect(totals.costUsd).toBe(200)
    expect(totals.stillFillingDays).toEqual(['2026-11-21'])
    expect(totals.incomplete).toEqual([])
    const est = agentFillingEstimateUsd({
      daily: totals.daily,
      stillFilling: totals.stillFillingDays,
      deliveredThrough: totals.deliveredThrough,
      firstTaggedDay: totals.firstTaggedDay,
      frameFrom: '2026-11-01',
      frameThrough: '2026-11-22',
      settledDay: '2026-11-21',
    })
    expect(est).toBeCloseTo(10)
  })
})
