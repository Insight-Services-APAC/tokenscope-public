// @vitest-environment node
import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import { sql } from 'drizzle-orm'
import type { H3Event } from 'h3'
import { startTestDb, stopTestDb, type TestDb } from '../helpers/db'
import { routeEvent } from '../helpers/route-event'
import { buildUsageRollup } from '../helpers/usage-rollup'
import * as schema from '../../../drizzle/schema'
import type { Session } from '../../../server/utils/auth'
import teamExportGet from '../../../server/api/v1/me/projects/[code]/team/export.get'

const U = (n: number) => `9a1e0000-0000-4000-8000-${n.toString(16).padStart(12, '0')}`
const [PRICED, PART, NONE, TINY, COVERED, ADMIN] = [1, 2, 3, 4, 5, 6].map(U) as [string, string, string, string, string, string]
const P = U(11)
const CLEAN = U(12)

let t: TestDb
let regionId = ''
let unitId = ''
let seq = 0
const savedOffer = process.env.NUXT_PREVIEW_FEATURES

async function record(teammateId: string, projectId: string | null, tool: string, cost: string, unpriced = false) {
  await t.client`INSERT INTO attribution_record
      (instance_id, claude_session_id, teammate_id, project_id, region_id, org_unit_id, cost_owning_unit_id, tool, model, token_type,
       tokens, cost_usd, project_basis, fidelity_tier, cost_basis, ts_event, source_run_id, metadata)
    VALUES (${U(900)}::uuid, ${`conv-tex-${++seq}`}, ${teammateId}::uuid, ${projectId}::uuid, ${regionId}::uuid, ${unitId}::uuid, ${unitId}::uuid,
            ${tool}, 'some-model', 'input', 1000, ${cost}, ${projectId === null ? null : 'person-tag'}, 'tier-1', 'estimated',
            '2026-06-03T12:00:00Z'::timestamptz, ${U(1000 + seq)}::uuid,
            ${unpriced ? JSON.stringify({ cost_availability: 'rate-unavailable' }) : null}::jsonb)`
}

beforeAll(async () => {
  t = await startTestDb()
  process.env.DATABASE_URL = t.url
  process.env.NUXT_PREVIEW_FEATURES = 'ai-budget'
  const [r] = await t.db.insert(schema.region).values({ code: 'tex', displayName: 'TEX' }).returning()
  regionId = r!.id
  const [ou] = await t.db.insert(schema.orgUnit).values({ regionId, path: 'tex', code: 'tex-bu', displayName: 'TEX', unitType: 'bu', isCostOwningUnit: true }).returning()
  unitId = ou!.id
  for (const [id, name] of [[PRICED, 'Priced'], [PART, 'Part'], [NONE, 'Nothing'], [TINY, 'Tiny'], [COVERED, 'Covered'], [ADMIN, 'Admin']] as const) {
    await t.db.insert(schema.teammate).values({ id, entraOid: `oid-tex-${name}`, email: `${name.toLowerCase()}@tex.test`, displayName: name, regionId, orgUnitId: unitId, signedInAt: new Date() })
  }
  for (const [id, code] of [[P, 'TEX-1'], [CLEAN, 'TEX-2']] as const) {
    await t.db.insert(schema.project).values({ id, code, codeHash: `h-${code}`, displayName: code, type: 'billable', regionId, costOwningUnitId: unitId })
    for (const who of [PRICED, PART, NONE, TINY]) {
      await t.db.insert(schema.projectAssignment).values({ projectId: id, teammateId: who, effective: sql`'[2026-01-01, 2099-01-01)'::tstzrange` })
    }
  }
  await t.db.insert(schema.instanceAttestation).values({
    instanceId: U(900), principalOid: 'oid-tex-Priced', teammateId: PRICED, projectCodeHash: 'h-TEX-1', rawProjectCode: 'TEX-1',
    tool: 'claude-code', sessionTokenHash: 'tok-tex', tsStart: new Date('2026-05-01T00:00:00Z'), regionId, orgUnitId: unitId, costOwningUnitId: unitId,
  })
  await t.client`INSERT INTO preview_feature_setting (key, m365_copilot, ai_budget) VALUES ('policy', false, true) ON CONFLICT (key) DO UPDATE SET ai_budget = true`
  await t.client.begin(async (tx) => {
    const [a] = await tx<{ id: string }[]>`
      INSERT INTO usage_assignment (status, created_by, from_day) VALUES ('active', ${ADMIN}::uuid, '2026-06-01') RETURNING id::text AS id`
    await tx`INSERT INTO usage_assignment_share (assignment_id, project_id, pct) VALUES (${a!.id}::uuid, ${P}::uuid, 100)`
    await tx`INSERT INTO usage_assignment_target (assignment_id, teammate_id) VALUES (${a!.id}::uuid, ${COVERED}::uuid)`
    await tx`SELECT usage_assignment_sync_claims(${a!.id}::uuid)`
    await tx`SELECT usage_assignment_sync_members(${a!.id}::uuid)`
    await tx`SELECT usage_assignment_resolve(${a!.id}::uuid, 'test')`
  })

  await record(PRICED, P, 'claude-code', '30')
  await record(PART, P, 'codex', '0.089')
  await record(PART, P, 'codex', '0', true)
  await record(NONE, P, 'codex', '0', true)
  await record(TINY, P, 'claude-code', '0.001')
  await record(COVERED, null, 'codex', '0', true)
  await record(PRICED, CLEAN, 'claude-code', '30')
  await record(PART, CLEAN, 'claude-code', '10')
  await buildUsageRollup(t.db)
}, 300_000)

afterAll(async () => {
  if (savedOffer === undefined) delete process.env.NUXT_PREVIEW_FEATURES
  else process.env.NUXT_PREVIEW_FEATURES = savedOffer
  if (t) await stopTestDb(t)
}, 30_000)

async function csv(code: string): Promise<string[]> {
  const session = { teammateId: PRICED, email: 'priced@tex.test', displayName: 'Priced', role: 'developer', regionId, orgPath: 'tex', issuedAt: new Date().toISOString() } as Session
  const out = await (teamExportGet as (e: H3Event) => Promise<string>)(routeEvent({ method: 'GET', session, params: { code }, query: { month: '2026-06' } }))
  return out.trim().split('\n')
}
const cells = (lines: string[], start: string) => lines.map((l) => l.replaceAll('"', '')).find((l) => l.startsWith(start))?.split(',')

describe('the team CSV with usage that has no price', () => {
  it('states a floor rounded down, an empty cell for nothing known, and no share anywhere', async () => {
    const lines = await csv('TEX-1')
    expect(cells(lines, 'Priced,')!.slice(2, 7)).toEqual(['30.00', '1000', '1', '30.00', ''])
    expect(cells(lines, 'Part,')!.slice(2, 7)).toEqual(['0.08', '2000', '1', '', ''])
    expect(cells(lines, 'Nothing,')!.slice(2, 7)).toEqual(['', '1000', '1', '', ''])
    const assigned = cells(lines, 'Assigned')
    expect(assigned![2]).toBe('')
    expect(assigned![6]).toBe('')
    const floors = lines.find((l) => l.includes('Lower bounds'))!
    expect(floors).toContain('Part')
    expect(floors).toContain('Nothing')
    expect(floors).toContain('Assigned')
    expect(lines.some((l) => l.includes('Under one cent, shown as 0.00: Tiny'))).toBe(true)
    expect(lines.some((l) => l.includes('No shares are given'))).toBe(true)
  })

  it('keeps the shares and adds no note when everything has a price', async () => {
    const lines = await csv('TEX-2')
    expect(cells(lines, 'Priced,')!.slice(2, 7)).toEqual(['30.00', '1000', '1', '30.00', '75.0'])
    expect(cells(lines, 'Part,')![6]).toBe('25.0')
    expect(lines).toHaveLength(3)
  })
})
