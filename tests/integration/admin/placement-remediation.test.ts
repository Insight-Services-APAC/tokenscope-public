// @vitest-environment node
import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import { startTestDb, stopTestDb, type TestDb } from '../helpers/db'
import * as schema from '../../../drizzle/schema'
import { injectTestSession } from '../../helpers/auth'
import type { Session } from '../../../server/utils/auth'
import bulkPlace from '../../../server/api/v1/admin/users/bulk-place.post'
import teammatesGet from '../../../server/api/v1/admin/teammates.get'
import orgUnitsGet from '../../../server/api/v1/admin/org-units.get'
import orgUnitPatch from '../../../server/api/v1/admin/org-units/[id].patch'
import orgUnitsPost from '../../../server/api/v1/admin/org-units.post'
import regionGet from '../../../server/api/v1/admin/region/[regionId]/index.get'
import { unplacedOrgUnitIdForRegion } from '../../../server/auth/placement-home'
import { captureDirectorySnapshot } from '../../../server/reconciliation/directory-snapshot'

let t: TestDb
let regionAId: string
let regionBId: string
let couAId: string
let teamAId: string
let retiredAId: string
let holdingAId: string
let couBId: string
let holdingBId: string
let adminAId: string
let finopsId: string
let unplacedA: string[] = []
let unplacedB: string

beforeAll(async () => {
  t = await startTestDb()
  process.env.DATABASE_URL = t.url

  const [ra] = await t.db.insert(schema.region).values({ code: 'pr-a', displayName: 'PR A' }).returning()
  // why(rls): region B is the foil; each authorisation assertion targets a row that belongs to the other region
  const [rb] = await t.db.insert(schema.region).values({ code: 'pr-b', displayName: 'PR B' }).returning()
  regionAId = ra!.id
  regionBId = rb!.id

  const [couA] = await t.db.insert(schema.orgUnit).values({
    regionId: regionAId, path: 'pra.core', code: 'pra-core', displayName: 'A Core',
    unitType: 'practice', isCostOwningUnit: true,
  }).returning()
  couAId = couA!.id
  const [teamA] = await t.db.insert(schema.orgUnit).values({
    regionId: regionAId, path: 'pra.team', code: 'pra-team', displayName: 'A Team',
    unitType: 'team', isCostOwningUnit: false,
  }).returning()
  teamAId = teamA!.id
  const [retA] = await t.db.insert(schema.orgUnit).values({
    regionId: regionAId, path: 'pra.gone', code: 'pra-gone', displayName: 'A Gone',
    unitType: 'practice', isCostOwningUnit: true, retiredAt: new Date(),
  }).returning()
  retiredAId = retA!.id
  const [couB] = await t.db.insert(schema.orgUnit).values({
    regionId: regionBId, path: 'prb.core', code: 'prb-core', displayName: 'B Core',
    unitType: 'practice', isCostOwningUnit: true,
  }).returning()
  couBId = couB!.id

  holdingAId = await unplacedOrgUnitIdForRegion(t.db, regionAId)
  holdingBId = await unplacedOrgUnitIdForRegion(t.db, regionBId)

  const [adm] = await t.db.insert(schema.teammate).values({
    entraOid: 'oid-pr-admin-a', email: 'pr-admin-a@x.test', role: 'admin',
    regionId: regionAId, orgUnitId: couAId,
  }).returning()
  adminAId = adm!.id
  const [fin] = await t.db.insert(schema.teammate).values({
    entraOid: 'oid-pr-finops', email: 'pr-finops@x.test', role: 'platform-admin',
    regionId: regionAId, orgUnitId: couAId,
  }).returning()
  finopsId = fin!.id

  const insertedA = await t.db.insert(schema.teammate).values(
    [1, 2, 3, 4].map((n) => ({
      entraOid: `bill:pr-a-${n}`,
      email: `pr-a-${n}@x.test`,
      displayName: `A Person ${n}`,
      regionId: regionAId,
      orgUnitId: holdingAId,
      metadata: {
        directory: { department: n <= 3 ? 'Sales-Solution' : 'Delivery', companyName: 'Insight A' },
      },
    })),
  ).returning()
  unplacedA = insertedA.map((r) => r.id)

  const [b1] = await t.db.insert(schema.teammate).values({
    entraOid: 'bill:pr-b-1', email: 'pr-b-1@x.test', displayName: 'B Person',
    regionId: regionBId, orgUnitId: holdingBId,
  }).returning()
  unplacedB = b1!.id
}, 90_000)

afterAll(async () => {
  await stopTestDb(t)
}, 30_000)

const adminA = (): Session => ({
  teammateId: adminAId, email: 'pr-admin-a@x.test', displayName: 'Admin A',
  role: 'admin', regionId: regionAId, orgPath: 'pra.core',
})
const finops = (): Session => ({
  teammateId: finopsId, email: 'pr-finops@x.test', displayName: 'Fin',
  role: 'platform-admin', regionId: regionAId, orgPath: 'pra.core',
})

function ev(opts: {
  method?: string
  body?: unknown
  query?: Record<string, string>
  params?: Record<string, string>
  session: Session
}) {
  const method = opts.method ?? 'POST'
  const qs = opts.query ? `?${new URLSearchParams(opts.query).toString()}` : ''
  const url = `/x${qs}`
  const headers: Record<string, string> = {
    host: 'localhost:3450',
    origin: 'http://localhost:3450',
    'content-type': 'application/json',
  }
  const e = {
    method,
    path: url,
    context: { params: opts.params ?? {} },
    node: {
      req: {
        method,
        url,
        body: opts.body,
        socket: { remoteAddress: '127.0.0.1' },
        get headers() { return headers },
      },
      res: {
        _headers: {} as Record<string, string | string[]>,
        statusCode: 200,
        getHeader(n: string) { return this._headers[n.toLowerCase()] },
        setHeader(n: string, v: string | string[]) { this._headers[n.toLowerCase()] = v },
        removeHeader(n: string) { this._headers[n.toLowerCase()] = '' },
        appendHeader(n: string, v: string | string[]) { this._headers[n.toLowerCase()] = v },
        get headersSent() { return false },
      },
    },
  }
  injectTestSession(e as unknown as Parameters<typeof injectTestSession>[0], opts.session)
  return e as unknown as Parameters<typeof bulkPlace>[0]
}

async function call<T>(handler: (e: never) => unknown, e: unknown): Promise<T> {
  return (await handler(e as never)) as T
}

async function homeOf(teammateId: string): Promise<string> {
  const [row] = await t.client<{ org_unit_id: string }[]>`
    SELECT org_unit_id::text AS org_unit_id FROM teammate WHERE id = ${teammateId}::uuid`
  return row!.org_unit_id
}

interface BulkResponse {
  batch_id: string
  placed: number
  noop: number
  failed: number
  results: Array<{ teammate_id: string; status: string; reason?: string; status_code?: number }>
}

describe('C4 — bulk place: authorisation', () => {
  it('a region admin CANNOT place another region\'s teammate (and nothing moves)', async () => {
    const res = await call<BulkResponse>(bulkPlace, ev({
      session: adminA(),
      body: { teammate_ids: [unplacedB], org_unit_id: couAId },
    }))
    expect(res.placed).toBe(0)
    expect(res.failed).toBe(1)
    expect(res.results[0]!.status_code).toBe(403)
    expect(await homeOf(unplacedB)).toBe(holdingBId)
  })

  it('a region admin CANNOT place their own teammate into another region\'s unit', async () => {
    await expect(
      call(bulkPlace, ev({
        session: adminA(),
        body: { teammate_ids: [unplacedA[0]!], org_unit_id: couBId },
      })),
    ).rejects.toMatchObject({ statusCode: 403 })
    expect(await homeOf(unplacedA[0]!)).toBe(holdingAId)
  })

  it('even platform-admin cannot place ACROSS regions — the unit must be in the teammate\'s own region', async () => {
    const res = await call<BulkResponse>(bulkPlace, ev({
      session: finops(),
      body: { teammate_ids: [unplacedB], org_unit_id: couAId },
    }))
    expect(res.placed).toBe(0)
    expect(res.results[0]!.status_code).toBe(422)
    expect(await homeOf(unplacedB)).toBe(holdingBId)
  })

  it('a developer is refused outright', async () => {
    await expect(
      call(bulkPlace, ev({
        session: { ...adminA(), role: 'developer' },
        body: { teammate_ids: [unplacedA[0]!], org_unit_id: couAId },
      })),
    ).rejects.toMatchObject({ statusCode: 403 })
  })
})

describe('C4 — bulk place: target rules', () => {
  it('refuses a NON-cost-owning target', async () => {
    await expect(
      call(bulkPlace, ev({
        session: adminA(),
        body: { teammate_ids: [unplacedA[0]!], org_unit_id: teamAId },
      })),
    ).rejects.toMatchObject({ statusCode: 422 })
    expect(await homeOf(unplacedA[0]!)).toBe(holdingAId)
  })

  it('refuses a RETIRED target', async () => {
    await expect(
      call(bulkPlace, ev({
        session: adminA(),
        body: { teammate_ids: [unplacedA[0]!], org_unit_id: retiredAId },
      })),
    ).rejects.toMatchObject({ statusCode: 422 })
    expect(await homeOf(unplacedA[0]!)).toBe(holdingAId)
  })

  it('refuses the HOLDING node itself — the one target that would look like progress', async () => {
    await expect(
      call(bulkPlace, ev({
        session: adminA(),
        body: { teammate_ids: [unplacedA[0]!], org_unit_id: holdingAId },
      })),
    ).rejects.toMatchObject({ statusCode: 422 })
  })
})

describe('C4 — bulk place: the placement itself', () => {
  it('places the batch, drops the unplaced count by exactly that many, and audits each with ONE batch id', async () => {
    const before = await unplacedCount(regionAId)
    const ids = [unplacedA[0]!, unplacedA[1]!, unplacedA[2]!]
    const res = await call<BulkResponse>(bulkPlace, ev({
      session: adminA(),
      body: { teammate_ids: ids, org_unit_id: couAId },
    }))
    expect(res.placed).toBe(3)
    expect(res.failed).toBe(0)
    for (const id of ids) expect(await homeOf(id)).toBe(couAId)
    expect(await unplacedCount(regionAId)).toBe(before - 3)

    const audit = await t.client<{ n: string }[]>`
      SELECT COUNT(*)::text AS n FROM audit_event
      WHERE event_type = 'teammate-org-unit-changed'
        AND payload->>'batchId' = ${res.batch_id}`
    expect(Number(audit[0]!.n)).toBe(3)
  })

  it('a bad id does NOT discard the good placements in the same batch', async () => {
    const good = unplacedA[3]!
    const ghost = '11111111-1111-4111-8111-111111111111'
    const res = await call<BulkResponse>(bulkPlace, ev({
      session: adminA(),
      body: { teammate_ids: [good, ghost, unplacedB], org_unit_id: couAId },
    }))
    expect(res.placed).toBe(1)
    expect(res.failed).toBe(2)
    expect(await homeOf(good)).toBe(couAId)
    const audit = await t.client<{ n: string }[]>`
      SELECT COUNT(*)::text AS n FROM audit_event
      WHERE event_type = 'teammate-org-unit-changed'
        AND payload->>'batchId' = ${res.batch_id}`
    expect(Number(audit[0]!.n)).toBe(1)
  })

  it('clears manager-chain provenance so re-enrichment cannot undo the placement', async () => {
    const [mate] = await t.db.insert(schema.teammate).values({
      entraOid: 'bill:pr-a-prov', email: 'pr-a-prov@x.test', regionId: regionAId,
      orgUnitId: holdingAId,
      metadata: { placedVia: 'manager-chain', placedOwnerOid: 'someone', keep: 'x' },
    }).returning()
    await call<BulkResponse>(bulkPlace, ev({
      session: adminA(),
      body: { teammate_ids: [mate!.id], org_unit_id: couAId },
    }))
    const [row] = await t.client<{ via: string | null; keep: string | null }[]>`
      SELECT metadata->>'placedVia' AS via, metadata->>'keep' AS keep
      FROM teammate WHERE id = ${mate!.id}::uuid`
    expect(row!.via).toBeNull()
    expect(row!.keep).toBe('x')
  })
})

async function unplacedCount(regionId: string): Promise<number> {
  const [row] = await t.client<{ n: string }[]>`
    SELECT COUNT(*)::text AS n FROM teammate t JOIN org_unit ou ON ou.id = t.org_unit_id
    WHERE t.region_id = ${regionId}::uuid AND t.is_active = TRUE AND ou.unit_type = 'holding'`
  return Number(row!.n)
}

interface TeammatesResponse {
  teammates: Array<{
    id: string
    email: string
    display_name: string | null
    department: string | null
    company_name: string | null
    directory_captured_at: string | null
    spend_usd: string
    on_holding_node: boolean
  }>
  total: number
  unfiltered_total: number
}

let filterFixtureIds: string[] = []

describe('C1 — the placement filter and the "N of M" pair', () => {
  beforeAll(async () => {
    const inserted = await t.db.insert(schema.teammate).values(
      [1, 2, 3].map((n) => ({
        entraOid: `bill:pr-filter-${n}`,
        email: `pr-filter-${n}@x.test`,
        displayName: `Filter Person ${n}`,
        regionId: regionAId,
        orgUnitId: holdingAId,
        metadata: {
          directory: { department: 'Sales-Solution', companyName: 'Insight A' },
        },
      })),
    ).returning()
    filterFixtureIds = inserted.map((r) => r.id)
  })

  it('unplaced returns ONLY holding-node teammates; the unfiltered total stays whole', async () => {
    const res = await call<TeammatesResponse>(teammatesGet, ev({
      method: 'GET', session: adminA(), query: { region: regionAId, placement: 'unplaced' },
    }))
    expect(res.teammates.length).toBeGreaterThan(0)
    expect(res.teammates.every((r) => r.on_holding_node)).toBe(true)
    expect(res.total).toBe(res.teammates.length)
    expect(res.unfiltered_total).toBeGreaterThan(res.total)
  })

  it('placed is the exact complement, and all = both', async () => {
    const q = (placement: string) =>
      call<TeammatesResponse>(teammatesGet, ev({
        method: 'GET', session: adminA(), query: { region: regionAId, placement },
      }))
    const [all, unplaced, placed] = await Promise.all([q('all'), q('unplaced'), q('placed')])
    expect(placed.teammates.every((r) => !r.on_holding_node)).toBe(true)
    expect(unplaced.total + placed.total).toBe(all.total)
    expect(all.total).toBe(all.unfiltered_total)
  })

  it('a region admin cannot read another region\'s worklist', async () => {
    await expect(
      call(teammatesGet, ev({
        method: 'GET', session: adminA(), query: { region: regionBId, placement: 'unplaced' },
      })),
    ).rejects.toMatchObject({ statusCode: 403 })
  })
})

describe('C3 — what the directory knows, and what it costs', () => {
  it('surfaces the captured department + company, and null where nothing was captured', async () => {
    const res = await call<TeammatesResponse>(teammatesGet, ev({
      method: 'GET', session: adminA(), query: { region: regionAId, placement: 'all' },
    }))
    const withSnap = res.teammates.find((r) => r.email === 'pr-filter-1@x.test')
    expect(withSnap?.department).toBe('Sales-Solution')
    expect(withSnap?.company_name).toBe('Insight A')
    const noSnap = res.teammates.find((r) => r.email === 'pr-admin-a@x.test')
    expect(noSnap).toBeDefined()
    expect(noSnap?.department).toBeNull()
    expect(noSnap?.company_name).toBeNull()
  })

  it('reports the teammate\'s chargeable spend in the window', async () => {
    const target = filterFixtureIds[0]!
    const today = new Date().toISOString().slice(0, 10)
    await t.client`
      INSERT INTO actual_spend (teammate_id, date, tool, input_tokens, output_tokens, cost_usd, source)
      VALUES (${target}::uuid, ${today}::date, 'claude-code', 100, 200, 12.5, 'pr-test')`
    const res = await call<TeammatesResponse>(teammatesGet, ev({
      method: 'GET', session: adminA(), query: { region: regionAId, placement: 'all' },
    }))
    const row = res.teammates.find((r) => r.id === target)
    expect(Number(row!.spend_usd)).toBeCloseTo(12.5, 6)
    const other = res.teammates.find((r) => r.id === filterFixtureIds[1]!)
    expect(Number(other!.spend_usd)).toBe(0)
  })
})

describe('C2 — the holding node can never be made cost-owning', () => {
  it('PATCH is_cost_owning_unit on the holding node → 422, flag unchanged', async () => {
    await expect(
      call(orgUnitPatch, ev({
        method: 'PATCH', session: adminA(), params: { id: holdingAId },
        body: { is_cost_owning_unit: true },
      })),
    ).rejects.toMatchObject({ statusCode: 422 })
    const [row] = await t.client<{ cou: boolean }[]>`
      SELECT is_cost_owning_unit AS cou FROM org_unit WHERE id = ${holdingAId}::uuid`
    expect(row!.cou).toBe(false)
  })

  it('PATCH that only sets the flag is still caught — the type comes from the EXISTING row', async () => {
    await expect(
      call(orgUnitPatch, ev({
        method: 'PATCH', session: adminA(), params: { id: holdingAId },
        body: { display_name: 'Unplaced', is_cost_owning_unit: true },
      })),
    ).rejects.toMatchObject({ statusCode: 422 })
  })

  it('retyping the holding node AND enabling cost-owning in one PATCH is refused', async () => {
    await expect(
      call(orgUnitPatch, ev({
        method: 'PATCH', session: adminA(), params: { id: holdingAId },
        body: { unit_type: 'team', is_cost_owning_unit: true },
      })),
    ).rejects.toMatchObject({ statusCode: 422 })
    const [row] = await t.client<{ ut: string; cou: boolean }[]>`
      SELECT unit_type AS ut, is_cost_owning_unit AS cou FROM org_unit WHERE id = ${holdingAId}::uuid`
    expect(row!.ut).toBe('holding')
    expect(row!.cou).toBe(false)
  })

  it('the TWO-STEP is refused at step one — the retype alone', async () => {
    await expect(
      call(orgUnitPatch, ev({
        method: 'PATCH', session: adminA(), params: { id: holdingAId },
        body: { unit_type: 'team' },
      })),
    ).rejects.toMatchObject({ statusCode: 422 })
    const [row] = await t.client<{ ut: string }[]>`
      SELECT unit_type AS ut FROM org_unit WHERE id = ${holdingAId}::uuid`
    expect(row!.ut).toBe('holding')
    await expect(
      call(orgUnitPatch, ev({
        method: 'PATCH', session: adminA(), params: { id: holdingAId },
        body: { is_cost_owning_unit: true },
      })),
    ).rejects.toMatchObject({ statusCode: 422 })
  })

  it('the invariant is STRUCTURAL — raw SQL cannot make a holding node cost-owning either', async () => {
    await expect(
      t.client`UPDATE org_unit SET is_cost_owning_unit = TRUE WHERE id = ${holdingAId}::uuid`,
    ).rejects.toThrow(/org_unit_holding_never_cost_owning/)

    await expect(
      t.client`
        INSERT INTO org_unit (region_id, path, code, display_name, unit_type, is_cost_owning_unit)
        VALUES (${regionAId}::uuid, 'pra.holding3'::ltree, 'pra-holding-3', 'Third holding', 'holding', TRUE)`,
    ).rejects.toThrow(/org_unit_holding_never_cost_owning/)
  })

  it('renaming the holding node still works — the guard is about the flag, not the node', async () => {
    const out = await call<{ display_name: string }>(orgUnitPatch, ev({
      method: 'PATCH', session: adminA(), params: { id: holdingAId },
      body: { display_name: 'Unplaced' },
    }))
    expect(out.display_name).toBe('Unplaced')
  })

  it('CREATE of a cost-owning holding node is refused on the sibling door too', async () => {
    await expect(
      call(orgUnitsPost, ev({
        session: adminA(),
        body: {
          region_id: regionAId, code: 'pra-holding-2', display_name: 'Second holding',
          unit_type: 'holding', is_cost_owning_unit: true,
        },
      })),
    ).rejects.toMatchObject({ statusCode: 422 })
  })
})

interface TreeResponse {
  nodes: Array<{
    id: string
    code: string
    owners: Array<{
      teammate_id: string
      placement_status: 'resolves' | 'ambiguous' | 'inert'
      owns_unit_count: number
      places_count: number
    }>
  }>
}

describe('C8b/C8c — owner diagnostics come from the walk\'s own rule', () => {
  let ownerId: string
  let secondCouA: string

  beforeAll(async () => {
    const [owner] = await t.db.insert(schema.teammate).values({
      entraOid: 'oid-pr-owner', email: 'pr-owner@x.test', displayName: 'Owner One',
      regionId: regionAId, orgUnitId: couAId,
    }).returning()
    ownerId = owner!.id
    const [second] = await t.db.insert(schema.orgUnit).values({
      regionId: regionAId, path: 'pra.second', code: 'pra-second', displayName: 'A Second',
      unitType: 'practice', isCostOwningUnit: true,
    }).returning()
    secondCouA = second!.id
    await t.db.insert(schema.couOwner).values({ orgUnitId: couAId, teammateId: ownerId })
    await t.db.insert(schema.teammate).values([1, 2].map((n) => ({
      entraOid: `bill:pr-placed-${n}`, email: `pr-placed-${n}@x.test`,
      regionId: regionAId, orgUnitId: couAId,
      metadata: { placedVia: 'manager-chain', placedOwnerOid: 'oid-pr-owner' },
    })))
  })

  const treeA = () =>
    call<TreeResponse>(orgUnitsGet, ev({ method: 'GET', session: adminA(), query: { region: regionAId } }))

  it('the response shape survives the single-transaction read (admin-nav D5): same keys, same types', async () => {
    const tree = (await treeA()) as unknown as Record<string, unknown>
    expect(Object.keys(tree).sort()).toEqual(['default_unit_warn_threshold', 'nodes'])
    expect(typeof tree.default_unit_warn_threshold).toBe('number')
    const nodes = tree.nodes as Array<Record<string, unknown>>
    const node = nodes.find((n) => n.code === 'pra-core')!
    expect(Object.keys(node).sort()).toEqual([
      'code', 'default_occupancy', 'depth', 'display_name', 'finance_code', 'id', 'is_cost_owning_unit', 'is_default',
      'owners', 'parent_id', 'path', 'project_count', 'teammate_count', 'unit_type',
    ])
    expect(typeof node.depth).toBe('number')
    expect(typeof node.teammate_count).toBe('number')
    const owner = (node.owners as Array<Record<string, unknown>>)[0]!
    expect(Object.keys(owner).sort()).toEqual([
      'display_name', 'email', 'owns_unit_count', 'placement_status', 'places_count', 'teammate_id',
    ])
  })

  it('one active cost-owning unit → resolves, with the count THIS owner actually places', async () => {
    const [owner2] = await t.db.insert(schema.teammate).values({
      entraOid: 'oid-pr-owner-2', email: 'pr-owner-2@x.test', displayName: 'Owner Two',
      regionId: regionAId, orgUnitId: couAId,
    }).returning()
    await t.db.insert(schema.couOwner).values({ orgUnitId: couAId, teammateId: owner2!.id })
    await t.db.insert(schema.teammate).values({
      entraOid: 'bill:pr-placed-by-2', email: 'pr-placed-by-2@x.test',
      regionId: regionAId, orgUnitId: couAId,
      metadata: { placedVia: 'manager-chain', placedOwnerOid: 'oid-pr-owner-2' },
    })

    const tree = await treeA()
    const owners = tree.nodes.find((n) => n.code === 'pra-core')!.owners
    const byId = new Map(owners.map((o) => [o.teammate_id, o]))
    expect(byId.get(ownerId)!.placement_status).toBe('resolves')
    expect(byId.get(ownerId)!.owns_unit_count).toBe(1)
    expect(byId.get(ownerId)!.places_count).toBe(2)
    expect(byId.get(owner2!.id)!.places_count).toBe(1)
  })

  it('a SECOND owned unit flips them to ambiguous — on BOTH units', async () => {
    await t.db.insert(schema.couOwner).values({ orgUnitId: secondCouA, teammateId: ownerId })
    const tree = await treeA()
    for (const code of ['pra-core', 'pra-second']) {
      const owner = tree.nodes.find((n) => n.code === code)!.owners[0]!
      expect(owner.placement_status).toBe('ambiguous')
      expect(owner.owns_unit_count).toBe(2)
    }
    await t.client`DELETE FROM cou_owner WHERE org_unit_id = ${secondCouA}::uuid`
  })

  it('an owner made ambiguous by a unit in ANOTHER region is still flagged here', async () => {
    await t.db.insert(schema.couOwner).values({ orgUnitId: couBId, teammateId: ownerId })
    const tree = await treeA()
    const owner = tree.nodes.find((n) => n.code === 'pra-core')!.owners[0]!
    expect(owner.placement_status).toBe('ambiguous')
    expect(owner.owns_unit_count).toBe(2)
    await t.client`DELETE FROM cou_owner WHERE org_unit_id = ${couBId}::uuid`
  })

  it('a placeholder-identity owner is inert, not ambiguous — it places nobody for a different reason', async () => {
    const [ghost] = await t.db.insert(schema.teammate).values({
      entraOid: 'bill:pr-ghost-owner', email: 'pr-ghost-owner@x.test',
      regionId: regionAId, orgUnitId: couAId,
    }).returning()
    await t.db.insert(schema.couOwner).values({ orgUnitId: secondCouA, teammateId: ghost!.id })
    const tree = await treeA()
    const owner = tree.nodes.find((n) => n.code === 'pra-second')!.owners[0]!
    expect(owner.placement_status).toBe('inert')
    expect(owner.owns_unit_count).toBe(0)
  })
})

interface RegionResponse {
  counts: Record<string, number>
  checklist: { items: Array<{ key: string; label: string; status: string; sub: string }> }
}

describe('C6 — the teammates-placed checklist item', () => {
  const item = (r: RegionResponse) => r.checklist.items.find((i) => i.key === 'teammates-placed')!

  it('reads in-progress with the real counts while some are unplaced', async () => {
    const res = await call<RegionResponse>(regionGet, ev({
      method: 'GET', session: adminA(), params: { regionId: regionAId },
    }))
    const unplaced = res.counts.teammates_unplaced!
    expect(unplaced).toBeGreaterThan(0)
    expect(unplaced).toBeLessThan(res.counts.teammates!)
    expect(item(res).status).toBe('in_progress')
    expect(item(res).sub).toContain(`${unplaced} of ${res.counts.teammates}`)
  })

  it('goes done once nobody is on the holding node', async () => {
    await t.client`
      UPDATE teammate SET org_unit_id = ${couAId}::uuid
      WHERE region_id = ${regionAId}::uuid AND org_unit_id = ${holdingAId}::uuid`
    const res = await call<RegionResponse>(regionGet, ev({
      method: 'GET', session: adminA(), params: { regionId: regionAId },
    }))
    expect(res.counts.teammates_unplaced).toBe(0)
    expect(item(res).status).toBe('done')
  })

  it('reads todo when EVERY teammate in the region is unplaced', async () => {
    const res = await call<RegionResponse>(regionGet, ev({
      method: 'GET', session: finops(), params: { regionId: regionBId },
    }))
    expect(res.counts.teammates_unplaced).toBe(res.counts.teammates)
    expect(item(res).status).toBe('todo')
  })
})

describe('844 - the region page states one count of its units', () => {
  it('the Org units card counts the units the Business Unit tab lists, and never a retired one', async () => {
    const tree = await call<TreeResponse>(orgUnitsGet, ev({ method: 'GET', session: adminA(), query: { region: regionAId } }))
    const res = await call<RegionResponse>(regionGet, ev({
      method: 'GET', session: adminA(), params: { regionId: regionAId },
    }))
    expect(tree.nodes.some((n) => n.id === retiredAId)).toBe(false)
    expect(res.counts.org_units).toBe(tree.nodes.length)
  })
})

let seq = 0
async function freshUnplacedInA(opts?: { metadata?: Record<string, unknown> }): Promise<string> {
  seq += 1
  const [row] = await t.db.insert(schema.teammate).values({
    entraOid: `bill:pr-late-${seq}`,
    email: `pr-late-${seq}@x.test`,
    displayName: `Late Person ${seq}`,
    regionId: regionAId,
    orgUnitId: holdingAId,
    ...(opts?.metadata ? { metadata: opts.metadata } : {}),
  }).returning()
  return row!.id
}

async function auditCountFor(teammateId: string): Promise<number> {
  const [row] = await t.client<{ n: string }[]>`
    SELECT COUNT(*)::text AS n FROM audit_event
    WHERE event_type = 'teammate-org-unit-changed' AND subject_id = ${teammateId}::uuid`
  return Number(row!.n)
}

describe('C4 — the authorisation holds against a CONCURRENT change, not just a sequential one', () => {
  const settle = () => new Promise((r) => setTimeout(r, 250))

  it('a target retired MID-PLACEMENT does not receive the teammate', async () => {
    const mate = await freshUnplacedInA()
    const [doomed] = await t.db.insert(schema.orgUnit).values({
      regionId: regionAId, path: 'pra.doomed', code: 'pra-doomed', displayName: 'A Doomed',
      unitType: 'practice', isCostOwningUnit: true,
    }).returning()

    let release!: () => void
    const released = new Promise<void>((r) => { release = r })
    let held!: () => void
    const holding = new Promise<void>((r) => { held = r })

    const holder = t.client.begin(async (tx) => {
      await tx`UPDATE org_unit SET retired_at = now() WHERE id = ${doomed!.id}::uuid`
      held()
      await released
    })
    await holding

    const placing = call<BulkResponse>(bulkPlace, ev({
      session: adminA(),
      body: { teammate_ids: [mate], org_unit_id: doomed!.id },
    }))
    await settle()
    release()
    await holder
    const res = await placing

    expect(res.placed).toBe(0)
    expect(res.results[0]!.status).toBe('failed')
    expect(res.results[0]!.status_code).toBe(422)
    expect(await homeOf(mate)).toBe(holdingAId)
  })

  it('a teammate reassigned to another region MID-PLACEMENT is not placed by their old region\'s admin', async () => {
    const mate = await freshUnplacedInA()

    let release!: () => void
    const released = new Promise<void>((r) => { release = r })
    let held!: () => void
    const holding = new Promise<void>((r) => { held = r })

    const holder = t.client.begin(async (tx) => {
      await tx`UPDATE teammate SET org_unit_id = ${holdingBId}::uuid WHERE id = ${mate}::uuid`
      held()
      await released
    })
    await holding

    const placing = call<BulkResponse>(bulkPlace, ev({
      session: adminA(),
      body: { teammate_ids: [mate], org_unit_id: couAId },
    }))
    await settle()
    release()
    await holder
    const res = await placing

    expect(res.placed).toBe(0)
    expect(res.results[0]!.status_code).toBe(403)
    expect(await homeOf(mate)).toBe(holdingBId)
  })
})

describe('C4 — a no-op re-place writes nothing', () => {
  it('re-placing someone into the unit they are ALREADY in returns noop and keeps their provenance', async () => {
    const mate = await freshUnplacedInA({
      metadata: { placedVia: 'manager-chain', placedOwnerOid: 'oid-pr-owner' },
    })
    await t.client`UPDATE teammate SET org_unit_id = ${couAId}::uuid WHERE id = ${mate}::uuid`

    const res = await call<BulkResponse>(bulkPlace, ev({
      session: adminA(),
      body: { teammate_ids: [mate], org_unit_id: couAId },
    }))

    expect(res.noop).toBe(1)
    expect(res.placed).toBe(0)
    expect(res.failed).toBe(0)
    expect(res.results[0]!.status).toBe('noop')

    const [row] = await t.client<{ via: string | null; owner: string | null }[]>`
      SELECT metadata->>'placedVia' AS via, metadata->>'placedOwnerOid' AS owner
      FROM teammate WHERE id = ${mate}::uuid`
    expect(row!.via).toBe('manager-chain')
    expect(row!.owner).toBe('oid-pr-owner')
    expect(await auditCountFor(mate)).toBe(0)
  })

  it('a no-op into an ILLEGAL target is still a refusal — "nothing to do" is not a reason to stop checking', async () => {
    const mate = await freshUnplacedInA()
    await expect(
      call(bulkPlace, ev({
        session: adminA(),
        body: { teammate_ids: [mate], org_unit_id: holdingAId },
      })),
    ).rejects.toMatchObject({ statusCode: 422 })
  })
})

describe('C4 — a database failure is not a per-user refusal', () => {
  it('fails the request loudly and commits nothing, rather than reporting a 200 with the driver\'s message', async () => {
    const good = await freshUnplacedInA()
    const poison = await freshUnplacedInA()
    await t.client`UPDATE teammate SET email = 'pr-poison@x.test' WHERE id = ${poison}::uuid`

    await t.client.unsafe(`
      CREATE FUNCTION pr_poison_placement() RETURNS trigger AS $fn$
      BEGIN
        IF NEW.email = 'pr-poison@x.test' THEN RAISE EXCEPTION 'poisoned placement'; END IF;
        RETURN NEW;
      END $fn$ LANGUAGE plpgsql;
      CREATE TRIGGER pr_poison_placement_trg BEFORE UPDATE ON teammate
        FOR EACH ROW EXECUTE FUNCTION pr_poison_placement();`)
    try {
      await expect(
        call(bulkPlace, ev({
          session: adminA(),
          body: { teammate_ids: [good, poison], org_unit_id: couAId },
        })),
      ).rejects.toThrow()

      expect(await homeOf(good)).toBe(holdingAId)
      expect(await homeOf(poison)).toBe(holdingAId)
      expect(await auditCountFor(good)).toBe(0)
      expect(await auditCountFor(poison)).toBe(0)
    } finally {
      await t.client.unsafe(`
        DROP TRIGGER IF EXISTS pr_poison_placement_trg ON teammate;
        DROP FUNCTION IF EXISTS pr_poison_placement();`)
    }
  })
})

describe('C3 — the directory snapshot is dated, so it can be judged stale', () => {
  it('returns capturedAt, and null for a teammate no placement lane has looked up', async () => {
    const dated = await freshUnplacedInA()
    await captureDirectorySnapshot(
      t.db as unknown as Parameters<typeof captureDirectorySnapshot>[0],
      dated,
      { department: 'Sales-Solution', companyName: 'Insight A' },
    )

    const res = await call<TeammatesResponse>(teammatesGet, ev({
      method: 'GET', session: adminA(), query: { region: regionAId, placement: 'all', limit: '200' },
    }))
    const row = res.teammates.find((r) => r.id === dated)
    expect(row?.department).toBe('Sales-Solution')
    expect(row?.directory_captured_at).toBeTruthy()
    expect(Number.isNaN(Date.parse(String(row!.directory_captured_at)))).toBe(false)

    const never = res.teammates.find((r) => r.email === 'pr-admin-a@x.test')
    expect(never?.directory_captured_at).toBeNull()
  })
})
