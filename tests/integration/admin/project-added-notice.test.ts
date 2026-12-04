// @vitest-environment node
import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest'
import { startTestDb, stopTestDb, type TestDb } from '../helpers/db'
import { routeEvent } from '../helpers/route-event'
import type { Session } from '../../../server/utils/auth'
import handler from '../../../server/api/v1/admin/projects/[id]/assignments.post'

let t: TestDb
let regionId = ''
let projectId = ''
const ADMIN = '9a1e0000-0000-4000-8000-0000000c0a01'
const PERSON = '9a1e0000-0000-4000-8000-0000000c0a02'

const admin = (): Session =>
  ({ teammateId: ADMIN, email: 'an-admin@x.test', displayName: 'Ada Admin', role: 'admin', regionId, orgPath: 'an' }) as Session
const add = (teammateId: string) =>
  handler(routeEvent({ method: 'POST', session: admin(), params: { id: projectId }, body: { teammate_id: teammateId } }) as Parameters<typeof handler>[0])
const notices = (teammateId: string) =>
  t.client<{ facts: Record<string, unknown> }[]>`
    SELECT facts::jsonb AS facts FROM alert_notice WHERE kind = 'added-to-project' AND teammate_id = ${teammateId}::uuid AND gone_at IS NULL`

beforeAll(async () => {
  t = await startTestDb()
  process.env.DATABASE_URL = t.url
  const [r] = await t.client<{ id: string }[]>`INSERT INTO region (code, display_name) VALUES ('an', 'AN') RETURNING id::text AS id`
  regionId = r!.id
  const [u] = await t.client<{ id: string }[]>`INSERT INTO org_unit (region_id, parent_id, path, code, display_name, unit_type, is_cost_owning_unit)
    VALUES (${regionId}::uuid, NULL, 'an'::ltree, 'default', 'AN', 'bu', true) RETURNING id::text AS id`
  const [p] = await t.client<{ id: string }[]>`INSERT INTO project (code, code_hash, display_name, type, region_id, cost_owning_unit_id)
    VALUES ('AN-1', 'h-an-1', 'Apollo', 'billable', ${regionId}::uuid, ${u!.id}::uuid) RETURNING id::text AS id`
  projectId = p!.id
  for (const [id, key, role] of [[ADMIN, 'admin', 'admin'], [PERSON, 'person', 'developer']] as const) {
    await t.client`INSERT INTO teammate (id, entra_oid, email, display_name, region_id, org_unit_id, role)
      VALUES (${id}::uuid, ${'oid-an-' + key}, ${'an-' + key + '@x.test'}, ${key}, ${regionId}::uuid, ${u!.id}::uuid, ${role})`
  }
}, 180_000)

afterAll(async () => {
  if (t) await stopTestDb(t)
}, 30_000)

beforeEach(async () => {
  await t.client`DELETE FROM project_assignment WHERE project_id = ${projectId}::uuid`
  await t.client`DELETE FROM alert_notice WHERE kind = 'added-to-project'`
})

describe('added-to-project notice', () => {
  it('tells the person who added them and to which project', async () => {
    await add(PERSON)
    const rows = await notices(PERSON)
    expect(rows).toHaveLength(1)
    expect(rows[0]!.facts).toMatchObject({ project: 'AN-1', projectName: 'Apollo', addedByName: 'Ada Admin', role: 'member', href: '/projects/AN-1' })
  })

  it('sends nothing when a person adds themselves', async () => {
    await add(ADMIN)
    expect(await notices(ADMIN)).toHaveLength(0)
  })
})
