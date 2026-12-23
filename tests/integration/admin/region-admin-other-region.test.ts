// @vitest-environment node
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { startTestDb, stopTestDb, type TestDb } from '../helpers/db'
import { buildUsageRollup } from '../helpers/usage-rollup'
import { routeEvent } from '../helpers/route-event'
import { ADMIN_ONLY, NO_REGION_CHECK, adminRouteMethod, adminWriteRoutes, loadAdminRoute } from '../../helpers/admin-write-routes'
import { reportCondition } from '../../../server/alerts/engine'
import type { Session } from '../../../server/utils/auth'
import regionReport from '../../../server/api/v1/reports/region/index.get'

const URL_ENV = 'NUXT_AGENT_COST_EXPORT_CONTAINER_URL'
const id = (n: number) => `9a1e0000-0000-4000-8000-0000000e${String(n).padStart(4, '0')}`

const REGION_A = id(1)
const REGION_B = id(2)
const UNIT_A = id(3)
const UNIT_B = id(4)
const UNIT_B2 = id(5)
const UNIT_B_SPARE = id(6)
const ADMIN_A = id(10)
const ADMIN_B = id(11)
const PERSON_B = id(12)
const PERSON_B2 = id(13)
const PROJECT_B = id(20)
const PROJECT_B_SPARE = id(21)
const REQUEST_APPROVE = id(22)
const REQUEST_REJECT = id(23)
const AGENT_B = id(30)
const AGENT_B_SPARE = id(31)
const AGENT_FREE = id(32)
const ACTIVITY_B = id(40)
const USE_CASE_B = id(41)
const RULE_B = id(42)
const CARD_B = id(43)
const ENTERPRISE = id(44)
const ORG_B = id(45)
const ORG_B_SPARE = id(46)
const CLIENT = id(47)
const TOKEN_B = id(48)
const FLAG_B = id(49)

let t: TestDb

const session = (teammateId: string, regionId: string, orgPath: string): Session =>
  ({ teammateId, email: `${teammateId}@x.test`, displayName: 'Region Admin', role: 'admin', regionId, orgPath, issuedAt: '2026-12-01T00:00:00.000Z' }) as unknown as Session
const adminA = () => session(ADMIN_A, REGION_A, 'roa')
const adminB = () => session(ADMIN_B, REGION_B, 'rob')

const rateCard = {
  scope_key: 'anthropic:claude-code',
  region_id: REGION_B,
  effective: '[2027-01-01T00:00:00.000Z,2028-01-01T00:00:00.000Z)',
  basis: 'list',
  provenance: { source: 'test' },
  lines: [{ unit: 'input', unit_qty: 1_000_000, unit_cost_usd: '3.00', model: null }],
}

interface Call {
  params?: Record<string, string>
  body?: unknown
  query?: Record<string, string>
  ownAdminAlsoRefused?: string
}

const CALLS: Record<string, Call> = {
  'activity-types/[id]/use-cases/[useCaseId].patch.ts': { params: { id: ACTIVITY_B, useCaseId: USE_CASE_B }, body: { label: 'Renamed' } },
  'activity-types/[id]/use-cases.post.ts': { params: { id: ACTIVITY_B }, body: { region_id: REGION_B, label: 'New use case' } },
  'activity-types/[id].patch.ts': { params: { id: ACTIVITY_B }, body: { label: 'Renamed type' } },
  'activity-types/guidance.put.ts': { body: { region_id: REGION_B, body: 'Tag it this way.' } },
  'activity-types/index.post.ts': { body: { region_id: REGION_B, label: 'New type' } },
  'agents/[id]/unlink.post.ts': { params: { id: AGENT_B }, body: {} },
  'agents/[id]/link.post.ts': { params: { id: AGENT_FREE }, body: { projectId: PROJECT_B } },
  'agents/index.post.ts': { body: { name: 'New agent', kind: 'copilot-studio', projectId: PROJECT_B } },
  'alerts/send.post.ts': { body: { kind: 'sync-conflict', subjectKey: 'sync-conflict:rob', teammateId: ADMIN_B, confirm: true } },
  'governance-settings/index.put.ts': { body: { key: 'velocity.spike_threshold', scope_type: 'region', region_id: REGION_B, value: 2 } },
  'grants/[id]/revoke.post.ts': { params: { id: TOKEN_B } },
  'org-units.post.ts': { body: { region_id: REGION_B, code: 'rob-new', display_name: 'New unit', unit_type: 'bu' } },
  'org-units/[id].patch.ts': { params: { id: UNIT_B }, body: { display_name: 'Renamed unit' } },
  'org-units/[id]/move.post.ts': { params: { id: UNIT_B2 }, body: { new_parent_id: UNIT_B } },
  'org-units/[id]/owners.post.ts': { params: { id: UNIT_B }, body: { teammate_id: PERSON_B2 } },
  'project-requests/[id]/approve.post.ts': { params: { id: REQUEST_APPROVE }, body: { code: 'ROB-APPROVED' } },
  'project-requests/[id]/reject.post.ts': { params: { id: REQUEST_REJECT }, body: { note: 'Not now.' } },
  'projects.post.ts': { body: { code: 'ROB-NEW', display_name: 'New project', type: 'internal', region_id: REGION_B, cost_owning_unit_id: UNIT_B } },
  'projects/[id].patch.ts': { params: { id: PROJECT_B }, body: { display_name: 'Renamed project' } },
  'projects/[id]/migrate-preview.post.ts': { params: { id: PROJECT_B }, body: { to_cost_owning_unit_id: UNIT_B2, range: { from: '2026-11-01' } } },
  'projects/[id]/assignments.post.ts': { params: { id: PROJECT_B }, body: { teammate_id: PERSON_B2 } },
  'projects/[id]/assignments/[teammateId].patch.ts': { params: { id: PROJECT_B, teammateId: PERSON_B }, body: { role: 'manager' } },
  'rate-cards/preview.post.ts': { body: rateCard },
  'rate-cards/index.post.ts': { body: rateCard },
  'rate-cards/[id]/retire.post.ts': { params: { id: CARD_B } },
  'reconciliation/github/map.post.ts': { body: { enterpriseId: ENTERPRISE, teammateId: PERSON_B, login: 'person-b' } },
  'reconciliation/orgs.post.ts': { body: { provider: 'github', externalOrgId: 'rob-new-org', displayName: 'New org', reconciliationMode: 'indicative', regionId: REGION_B } },
  'reconciliation/orgs/[id].patch.ts': { params: { id: ORG_B }, body: { displayName: 'Renamed org' } },
  'region/[regionId]/re-resolve.post.ts': { params: { regionId: REGION_B }, body: { dry_run: true } },
  'regions/[id]/project-lifecycle.put.ts': { params: { id: REGION_B }, body: { grace_hours: 48, warn_days: 7 } },
  'teammates.post.ts': {
    body: { oid: 'oid-rob-joiner', region_id: REGION_B, org_unit_id: UNIT_B, role: 'developer' },
    ownAdminAlsoRefused: 'no directory is connected in this test, so the person is not found',
  },
  'usage-flags/[id]/resolve.post.ts': { params: { id: FLAG_B }, body: { action: 'accept' } },
  'users/[id].patch.ts': { params: { id: PERSON_B }, body: { role: 'manager' } },
  'users/[id]/org-unit.patch.ts': { params: { id: PERSON_B }, body: { org_unit_id: UNIT_B2 } },
  'users/bulk-place.post.ts': { body: { teammate_ids: [PERSON_B2], org_unit_id: UNIT_B2 } },
  'users/[id]/revoke-sessions.post.ts': { params: { id: PERSON_B }, body: {} },
  'regions/[id]/project-lifecycle.delete.ts': { params: { id: REGION_B } },
  'governance-settings/index.delete.ts': { query: { key: 'velocity.spike_threshold', region_id: REGION_B } },
  'directory-region-rules/[id].delete.ts': { params: { id: RULE_B } },
  'org-units/[id]/owners/[teammateId].delete.ts': { params: { id: UNIT_B, teammateId: PERSON_B } },
  'projects/[id]/assignments/[teammateId].delete.ts': { params: { id: PROJECT_B, teammateId: PERSON_B } },
  'agents/[id].delete.ts': { params: { id: AGENT_B_SPARE } },
  'projects/[id].delete.ts': { params: { id: PROJECT_B_SPARE } },
  'reconciliation/orgs/[id].delete.ts': { params: { id: ORG_B_SPARE } },
  'org-units/[id].delete.ts': { params: { id: UNIT_B_SPARE } },
}

async function statusOf(route: string, as: Session): Promise<number> {
  const call = CALLS[route]!
  const handler = await loadAdminRoute(route)
  const event = routeEvent({ method: adminRouteMethod(route), session: as, params: call.params, body: call.body, query: call.query })
  try {
    await handler(event)
    return 200
  } catch (e) {
    const { statusCode } = e as { statusCode?: number }
    if (statusCode === undefined) throw e
    return statusCode
  }
}

const TABLES = [
  'activity_type',
  'activity_use_case',
  'agent',
  'agent_project_link',
  'cou_owner',
  'directory_region_rule',
  'governance_setting',
  'inbox_item',
  'oauth_token',
  'org_unit',
  'over_emission',
  'project',
  'project_assignment',
  'project_lifecycle_policy',
  'project_request',
  'provider_org',
  'rate_card',
  'region',
  'tagging_guidance',
  'teammate',
  'teammate_identity_map',
]
async function everyRow(): Promise<Record<string, string[]>> {
  const out: Record<string, string[]> = {}
  for (const table of TABLES) {
    const rows = await t.client.unsafe<{ row: string }[]>(`SELECT to_jsonb(x)::text AS row FROM ${table} x ORDER BY 1`)
    out[table] = rows.map((r) => r.row)
  }
  return out
}

beforeAll(async () => {
  t = await startTestDb()
  process.env.DATABASE_URL = t.url
  vi.stubEnv(URL_ENV, 'https://exports.blob.core.windows.net/costs')
  const sql = t.client
  await sql`INSERT INTO region (id, code, display_name) VALUES (${REGION_A}::uuid, 'ro-a', 'Region A'), (${REGION_B}::uuid, 'ro-b', 'Region B')`
  await sql`INSERT INTO org_unit (id, region_id, path, code, display_name, unit_type, is_cost_owning_unit) VALUES
    (${UNIT_A}::uuid, ${REGION_A}::uuid, 'roa', 'roa', 'Unit A', 'bu', true),
    (${UNIT_B}::uuid, ${REGION_B}::uuid, 'rob', 'rob', 'Unit B', 'bu', true),
    (${UNIT_B2}::uuid, ${REGION_B}::uuid, 'rob2', 'rob2', 'Unit B2', 'bu', true),
    (${UNIT_B_SPARE}::uuid, ${REGION_B}::uuid, 'robs', 'robs', 'Unit B spare', 'bu', true)`
  await sql`INSERT INTO teammate (id, entra_oid, email, display_name, role, region_id, org_unit_id, signed_in_at) VALUES
    (${ADMIN_A}::uuid, 'ro-admin-a', 'ro-admin-a@x.test', 'Admin A', 'admin', ${REGION_A}::uuid, ${UNIT_A}::uuid, now()),
    (${ADMIN_B}::uuid, 'ro-admin-b', 'ro-admin-b@x.test', 'Admin B', 'admin', ${REGION_B}::uuid, ${UNIT_B}::uuid, now()),
    (${PERSON_B}::uuid, 'ro-person-b', 'ro-person-b@x.test', 'Person B', 'developer', ${REGION_B}::uuid, ${UNIT_B}::uuid, now()),
    (${PERSON_B2}::uuid, 'ro-person-b2', 'ro-person-b2@x.test', 'Person B2', 'developer', ${REGION_B}::uuid, ${UNIT_B}::uuid, now())`
  await sql`INSERT INTO cou_owner (org_unit_id, teammate_id) VALUES (${UNIT_B}::uuid, ${PERSON_B}::uuid)`
  await sql`INSERT INTO project (id, code, code_hash, display_name, type, region_id, cost_owning_unit_id) VALUES
    (${PROJECT_B}::uuid, 'ROB-1', 'h-rob-1', 'Project B', 'internal', ${REGION_B}::uuid, ${UNIT_B}::uuid),
    (${PROJECT_B_SPARE}::uuid, 'ROB-2', 'h-rob-2', 'Project B spare', 'internal', ${REGION_B}::uuid, ${UNIT_B}::uuid)`
  await sql`INSERT INTO project_assignment (project_id, teammate_id, effective, role)
    VALUES (${PROJECT_B}::uuid, ${PERSON_B}::uuid, tstzrange(now() - interval '1 day', NULL), 'member')`
  await sql`INSERT INTO project_request (id, requester_teammate_id, display_name, type, region_id, cost_owning_unit_id,
      proposed_pm_teammate_id, budget_usd, budget_from, budget_to, justification)
    SELECT r.id::uuid, ${PERSON_B}::uuid, 'Request', 'internal', ${REGION_B}::uuid, ${UNIT_B}::uuid, ${PERSON_B}::uuid, 10,
           now(), now() + interval '30 days', 'why'
      FROM (VALUES (${REQUEST_APPROVE}), (${REQUEST_REJECT})) r(id)`
  await sql`INSERT INTO agent (id, kind, name, region_id) VALUES
    (${AGENT_B}::uuid, 'copilot-studio', 'agent-b', ${REGION_B}::uuid),
    (${AGENT_B_SPARE}::uuid, 'copilot-studio', 'agent-b-spare', ${REGION_B}::uuid)`
  await sql`INSERT INTO agent (id, kind, foundry_resource, name) VALUES (${AGENT_FREE}::uuid, 'foundry', 'acct', 'agent-free')`
  await sql`INSERT INTO agent_project_link (agent_id, project_id, from_day) VALUES (${AGENT_B}::uuid, ${PROJECT_B}::uuid, '2026-11-01')`
  await sql`INSERT INTO activity_type (id, region_id, label) VALUES (${ACTIVITY_B}::uuid, ${REGION_B}::uuid, 'Type B')`
  await sql`INSERT INTO activity_use_case (id, activity_type_id, region_id, label) VALUES (${USE_CASE_B}::uuid, ${ACTIVITY_B}::uuid, ${REGION_B}::uuid, 'Use case B')`
  await sql`INSERT INTO directory_region_rule (id, attribute, match_mode, match_value, match_value_raw, region_id, org_unit_id)
    VALUES (${RULE_B}::uuid, 'department', 'exact', 'dept-b', 'dept-b', ${REGION_B}::uuid, ${UNIT_B}::uuid)`
  await sql`INSERT INTO rate_card (id, scope_key, effective, basis, provenance, version, region_id)
    VALUES (${CARD_B}::uuid, 'anthropic:claude-code', '[2026-01-01, 2026-02-01)'::tstzrange, 'list', '{"source":"test"}'::jsonb, 1, ${REGION_B}::uuid)`
  await sql`INSERT INTO provider_enterprise (id, provider, external_id, display_name) VALUES (${ENTERPRISE}::uuid, 'github', 'ro-ent', 'Enterprise')`
  await sql`INSERT INTO provider_org (id, provider, external_org_id, display_name, region_id) VALUES
    (${ORG_B}::uuid, 'github', 'rob-org', 'Org B', ${REGION_B}::uuid), (${ORG_B_SPARE}::uuid, 'github', 'rob-spare', 'Org B spare', ${REGION_B}::uuid)`
  await sql`INSERT INTO oauth_client (client_id, client_secret_hash, client_name, redirect_uris)
    VALUES (${CLIENT}::uuid, 'h', 'RO', ARRAY['http://127.0.0.1/cb'])`
  await sql`INSERT INTO oauth_token (id, access_token_hash, refresh_token_hash, client_id, teammate_id, scope, access_expires_at, refresh_expires_at)
    VALUES (${TOKEN_B}::uuid, 'ro-a', 'ro-r', ${CLIENT}::uuid, ${PERSON_B}::uuid, 'mcp', now() + interval '1 hour', now() + interval '1 day')`
  await sql`INSERT INTO over_emission (id, teammate_id, region_id, org_unit_id, day, tool, otel_usd, api_usd, over_usd, state, resolved_at)
    VALUES (${FLAG_B}::uuid, ${PERSON_B}::uuid, ${REGION_B}::uuid, ${UNIT_B}::uuid, '2026-11-10', 'claude-code', 10, 0, 10, 'escalated', now())`
  await reportCondition(t.db, 'sync-conflict', { key: 'sync-conflict:rob', regionId: REGION_B }, { line: 'A sync conflict in B' })
  await buildUsageRollup(t.db)
}, 180_000)

afterAll(async () => {
  vi.unstubAllEnvs()
  if (t) await stopTestDb(t)
}, 30_000)

describe('a region admin and another region', () => {
  it('names every admin write route a region admin may call, no more and no fewer', () => {
    expect(Object.keys(CALLS).sort()).toEqual(adminWriteRoutes().filter((r) => NO_REGION_CHECK[r] !== ADMIN_ONLY))
  })

  it.each([
    ['their own region', REGION_A],
    ['another region', REGION_B],
  ])("reads %s's report", async (_what, region) => {
    const out = (await regionReport(
      routeEvent({ method: 'GET', session: adminA(), query: { month: '2026-11', region } }) as never,
    )) as unknown as { region: { id: string } | null; regionOptions: { id: string }[] }
    expect(out.region?.id).toBe(region)
    expect(out.regionOptions.map((r) => r.id)).toEqual(expect.arrayContaining([REGION_A, REGION_B]))
  })

  it('is refused every admin write there, and not a row changes', async () => {
    const before = await everyRow()
    const answers: Record<string, number> = {}
    for (const route of Object.keys(CALLS)) answers[route] = await statusOf(route, adminA())
    expect(Object.fromEntries(Object.entries(answers).filter(([, s]) => s !== 403 && s !== 404))).toEqual({})
    // why(rbac): these calls have no own-region control below, so only a 403 shows that the region check refused them.
    for (const [route, call] of Object.entries(CALLS)) if (call.ownAdminAlsoRefused) expect(answers[route], route).toBe(403)
    expect(await everyRow()).toEqual(before)
  })

  // why(rbac): without this a 404 above could come from a wrong id in the call instead of the region check.
  it("the same calls get past the region check for that region's own admin", async () => {
    const answers: Record<string, number> = {}
    for (const [route, call] of Object.entries(CALLS)) {
      if (!call.ownAdminAlsoRefused) answers[route] = await statusOf(route, adminB())
    }
    expect(Object.fromEntries(Object.entries(answers).filter(([, s]) => s === 403 || s === 404))).toEqual({})
  })
})
