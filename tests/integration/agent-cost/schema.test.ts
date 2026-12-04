// @vitest-environment node
import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import { startTestDb, stopTestDb, type TestDb } from '../helpers/db'
import * as schema from '../../../drizzle/schema'

let t: TestDb
let projectA: string
let projectB: string
let foundryAgent: string
let regionId: string
let regionTwo: string

beforeAll(async () => {
  t = await startTestDb()
  const [r] = await t.db.insert(schema.region).values({ code: 'ac-s', displayName: 'AC S' }).returning()
  regionId = r!.id
  const [r2] = await t.db.insert(schema.region).values({ code: 'ac-s2', displayName: 'AC S2' }).returning()
  regionTwo = r2!.id
  const [o] = await t.db.insert(schema.orgUnit).values({ regionId: r!.id, path: 'acs.svc', code: 'acs-svc', displayName: 'Svc', unitType: 'bu', isCostOwningUnit: true }).returning()
  const mk = async (code: string) => {
    const [p] = await t.db.insert(schema.project).values({ code, codeHash: `h-${code}`, displayName: code, type: 'billable', regionId: r!.id, costOwningUnitId: o!.id }).returning()
    return p!.id
  }
  projectA = await mk('AC-S-A')
  projectB = await mk('AC-S-B')
  const [a] = await t.client`INSERT INTO agent (kind, foundry_resource, name) VALUES ('foundry', 'acct-one', 'triage') RETURNING id`
  foundryAgent = a!.id as string
}, 180_000)

afterAll(async () => {
  await stopTestDb(t)
}, 30_000)

describe('agent', () => {
  it('requires a Foundry resource exactly for Foundry agents', async () => {
    await expect(t.client`INSERT INTO agent (kind, name) VALUES ('foundry', 'no-resource')`).rejects.toMatchObject({ constraint_name: 'agent_foundry_resource_chk' })
    await expect(t.client`INSERT INTO agent (kind, foundry_resource, name, region_id) VALUES ('copilot-studio', 'acct', 'manual-with-resource', ${regionId}::uuid)`).rejects.toMatchObject({ constraint_name: 'agent_foundry_resource_chk' })
  })

  it('carries a region exactly for hand-entered agents', async () => {
    await expect(t.client`INSERT INTO agent (kind, name) VALUES ('copilot-studio', 'no-region')`).rejects.toMatchObject({ constraint_name: 'agent_region_chk' })
    await expect(t.client`INSERT INTO agent (kind, foundry_resource, name, region_id) VALUES ('foundry', 'acct-x', 'with-region', ${regionId}::uuid)`).rejects.toMatchObject({ constraint_name: 'agent_region_chk' })
  })

  it('refuses an unknown kind', async () => {
    await expect(t.client`INSERT INTO agent (kind, name) VALUES ('other', 'x')`).rejects.toMatchObject({ constraint_name: 'agent_kind_chk' })
  })

  it('is unique per kind, Foundry resource and name; the same name under another resource is another agent', async () => {
    await expect(t.client`INSERT INTO agent (kind, foundry_resource, name) VALUES ('foundry', 'acct-one', 'triage')`).rejects.toMatchObject({ code: '23505' })
    await t.client`INSERT INTO agent (kind, foundry_resource, name) VALUES ('foundry', 'acct-two', 'triage')`
    await t.client`INSERT INTO agent (kind, name, region_id) VALUES ('copilot-studio', 'hr-bot', ${regionId}::uuid)`
    await expect(t.client`INSERT INTO agent (kind, name, region_id) VALUES ('copilot-studio', 'HR-Bot', ${regionId}::uuid)`).rejects.toMatchObject({ code: '23505' })
    await t.client`INSERT INTO agent (kind, name, region_id) VALUES ('copilot-studio', 'hr-bot', ${regionTwo}::uuid)`
    await t.client`INSERT INTO agent (kind, name, region_id) VALUES ('microsoft-365', 'hr-bot', ${regionId}::uuid)`
  })
})

describe('agent_cost_day', () => {
  it('has one row per agent and day', async () => {
    await t.client`INSERT INTO agent_cost_day (agent_id, day, cost_usd, billing_currency, cost_billing, run_id) VALUES (${foundryAgent}::uuid, '2026-11-01', 1.5, 'USD', 1.5, 'r1')`
    await expect(
      t.client`INSERT INTO agent_cost_day (agent_id, day, cost_usd, billing_currency, cost_billing, run_id) VALUES (${foundryAgent}::uuid, '2026-11-01', 2, 'USD', 2, 'r2')`,
    ).rejects.toMatchObject({ code: '23505' })
  })
})

describe('agent_project_link', () => {
  it('refuses a period that ends before it starts', async () => {
    await expect(
      t.client`INSERT INTO agent_project_link (agent_id, project_id, from_day, to_day) VALUES (${foundryAgent}::uuid, ${projectA}::uuid, '2026-11-10', '2026-11-09')`,
    ).rejects.toMatchObject({ constraint_name: 'agent_project_link_period_chk' })
  })

  it('refuses overlapping links for one agent, even to different projects, and allows back-to-back ones', async () => {
    await t.client`INSERT INTO agent_project_link (agent_id, project_id, from_day, to_day) VALUES (${foundryAgent}::uuid, ${projectA}::uuid, '2026-11-01', '2026-11-09')`
    await expect(
      t.client`INSERT INTO agent_project_link (agent_id, project_id, from_day) VALUES (${foundryAgent}::uuid, ${projectB}::uuid, '2026-11-09')`,
    ).rejects.toMatchObject({ constraint_name: 'agent_project_link_no_overlap' })
    await t.client`INSERT INTO agent_project_link (agent_id, project_id, from_day) VALUES (${foundryAgent}::uuid, ${projectB}::uuid, '2026-11-10')`
    await expect(
      t.client`INSERT INTO agent_project_link (agent_id, project_id, from_day) VALUES (${foundryAgent}::uuid, ${projectA}::uuid, '2027-01-01')`,
    ).rejects.toMatchObject({ constraint_name: 'agent_project_link_no_overlap' })
  })
})

describe('agent_cost_read_status', () => {
  it('holds one row only', async () => {
    await t.client`INSERT INTO agent_cost_read_status (id) VALUES (1)`
    await expect(t.client`INSERT INTO agent_cost_read_status (id) VALUES (2)`).rejects.toMatchObject({ constraint_name: 'agent_cost_read_status_singleton_chk' })
    await expect(t.client`INSERT INTO agent_cost_read_status (id) VALUES (1)`).rejects.toMatchObject({ code: '23505' })
  })
})

describe('activity_type.part', () => {
  it('seeds the standard kinds and refuses an unknown part', async () => {
    const rows = await t.client<{ label: string; part: string | null }[]>`SELECT label, part FROM activity_type WHERE region_id IS NULL`
    const by = new Map(rows.map((r) => [r.label.toLowerCase(), r.part]))
    for (const k of ['development', 'testing', 'release', 'documentation', 'research']) expect(by.get(k), k).toBe('build')
    for (const k of ['support and operations', 'admin']) expect(by.get(k), k).toBe('support')
    await expect(t.client`UPDATE activity_type SET part = 'run' WHERE region_id IS NULL AND lower(label) = 'testing'`).rejects.toMatchObject({ constraint_name: 'activity_type_part_chk' })
  })
})
