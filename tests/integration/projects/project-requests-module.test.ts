// @vitest-environment node
import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import { startTestDb, stopTestDb, type TestDb } from '../helpers/db'
import * as schema from '../../../drizzle/schema'
import { withRlsContext, rlsRoleFor } from '../../../server/db/rls'
import { createProjectRequestTx } from '../../../server/projects/project-requests'
import { ProjectRequestBody } from '../../../server/projects/schemas'

let t: TestDb
let regionA: string
let regionB: string
let buA: string
let buB: string
let requesterId: string

const CTX = { ip: '127.0.0.1', ua: 'vitest' }

function body(over: Record<string, unknown> = {}) {
  return ProjectRequestBody.parse({
    display_name: 'Module test project',
    type: 'billable',
    region_id: regionA,
    cost_owning_unit_id: buA,
    budget: { amount_usd: '500.00', from: '2026-11-01T00:00:00Z', to: '2027-01-01T00:00:00Z' },
    justification: 'Client work starting in November.',
    ...over,
  })
}

function create(b: ReturnType<typeof body>) {
  return withRlsContext(
    t.db,
    { userTeammateId: requesterId, userRole: rlsRoleFor('developer'), userRegionId: regionA, userOrgPath: 'prm.a' },
    (tx) => createProjectRequestTx(tx, requesterId, b, CTX),
  )
}

beforeAll(async () => {
  t = await startTestDb()
  const [ra] = await t.db.insert(schema.region).values({ code: 'prm-a', displayName: 'PRM A' }).returning()
  const [rb] = await t.db.insert(schema.region).values({ code: 'prm-b', displayName: 'PRM B' }).returning()
  regionA = ra!.id
  regionB = rb!.id
  const unit = async (regionId: string, code: string) => {
    const [o] = await t.db.insert(schema.orgUnit).values({ regionId, path: code.replace('-', '.'), code, displayName: code, unitType: 'bu', isCostOwningUnit: true }).returning()
    return o!.id
  }
  buA = await unit(regionA, 'prma-one')
  buB = await unit(regionB, 'prmb-one')
  const [req] = await t.db.insert(schema.teammate).values({ entraOid: 'prm-req', email: 'prm-req@x.test', displayName: 'prm-req', role: 'developer', regionId: regionA, orgUnitId: buA, signedInAt: new Date() }).returning()
  requesterId = req!.id
}, 120_000)

afterAll(async () => {
  await stopTestDb(t)
}, 30_000)

describe('createProjectRequestTx', () => {
  it('refuses a Business Unit outside the requested region and writes nothing', async () => {
    await expect(create(body({ cost_owning_unit_id: buB }))).rejects.toMatchObject({ statusCode: 422 })
    const rows = await t.client`SELECT 1 FROM project_request WHERE requester_teammate_id = ${requesterId}::uuid`
    expect(rows).toHaveLength(0)
  })

  it('stores a pending request with an audit row', async () => {
    const r = await create(body())
    expect(r.status).toBe('pending')
    const audit = await t.client`SELECT 1 FROM audit_event WHERE event_type = 'project-request-created' AND subject_id = ${r.id}::uuid`
    expect(audit).toHaveLength(1)
  })

  it('replays the same idempotency key as one row, and refuses the key for different content', async () => {
    const key = '9a1e0000-0000-4000-8000-0000000000f1'
    const first = await create(body({ idempotency_key: key, display_name: 'Idempotent one' }))
    const again = await create(body({ idempotency_key: key, display_name: 'Idempotent one' }))
    expect(again.id).toBe(first.id)
    const rows = await t.client`SELECT 1 FROM project_request WHERE idempotency_key = ${key}::uuid`
    expect(rows).toHaveLength(1)
    await expect(create(body({ idempotency_key: key, display_name: 'Different' }))).rejects.toMatchObject({ statusCode: 422 })
  })
})
