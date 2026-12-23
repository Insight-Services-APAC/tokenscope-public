// @vitest-environment node
import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest'
import { startTestDb, stopTestDb, type TestDb } from '../helpers/db'
import { injectTestSession } from '../../helpers/auth'
import { grantReportAccess } from '../helpers/report-access'
import { seedKnownOutcomeCompany, type KnownOutcomeIds } from '../helpers/known-outcome-fixture'
import { resetReportCache, reportCacheStats } from '../../../server/reporting/report-cache'
import type { Session } from '../../../server/utils/auth'

import projectReport from '../../../server/api/v1/reports/project/[code].get'
import toolModels from '../../../server/api/v1/reports/project/[code]/tool-models.get'
import meProject from '../../../server/api/v1/me/projects/[code]/index.get'
import teammateReport from '../../../server/api/v1/reports/teammate/[id]/index.get'

const drillFault = vi.hoisted(() => ({ err: null as unknown }))
vi.mock('../../../server/reporting/teammate', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../server/reporting/teammate')>()
  return {
    ...actual,
    resolveDrillScope: async (...args: Parameters<typeof actual.resolveDrillScope>) => {
      if (drillFault.err) throw drillFault.err
      return actual.resolveDrillScope(...args)
    },
  }
})

let t: TestDb
let ids: KnownOutcomeIds
let ccOwner = ''
let plainDev = ''
let shadow = ''
// why(rbac): grants are keyed on teammate id, not role; reusing ccOwner here would widen ownerSess()'s scope too.
let orgWideAdminId = ''

interface NamedRow {
  teammate_id: string
  display_name: string
  cost_usd: string
  is_active: boolean
  can_drill: boolean
}
interface ProjectBody {
  budget: { window_cost_usd: string; allocation_usd: string }
  contribution: {
    named: NamedRow[]
    remainder: { members: number; label: string; cost_usd: string }
    rows_total_usd: string
  }
  admitted_by: string
  scope: { src: string | null }
}

const read = (session: Session, query: string, code = 'PROJ-DELIVERYX') =>
  projectReport(ev(session, query, { code })) as unknown as Promise<ProjectBody>
const namesOf = (b: ProjectBody) => b.contribution.named.map((r) => r.display_name).sort()
const rowFor = (b: ProjectBody, name: string) =>
  b.contribution.named.find((r) => r.display_name === name)

const MONTH = 'month=2026-05'

function ev(session: Session, query: string, params: Record<string, string>) {
  const url = '/x' + (query ? `?${query}` : '')
  const headers: Record<string, unknown> = {}
  const e = {
    method: 'GET',
    path: url,
    context: { params },
    node: {
      req: {
        method: 'GET',
        url,
        socket: { remoteAddress: '127.0.0.1' },
        get headers() {
          return { host: 'localhost:3450', origin: 'http://localhost:3450' }
        },
      },
      res: {
        statusCode: 200,
        getHeader(k: string) {
          return headers[k.toLowerCase()]
        },
        setHeader(k: string, v: unknown) {
          headers[k.toLowerCase()] = v
        },
        removeHeader(k: string) {
          headers[k.toLowerCase()] = undefined
        },
        appendHeader() {},
        get headersSent() {
          return false
        },
      },
    },
  }
  injectTestSession(e as unknown as Parameters<typeof injectTestSession>[0], session)
  return e as unknown as Parameters<typeof projectReport>[0]
}

const sess = (teammateId: string, role: string, orgPath: string): Session =>
  ({
    teammateId,
    email: 'v@ko.test',
    displayName: 'V',
    role,
    regionId: ids.regionApac,
    orgPath,
    issuedAt: new Date().toISOString(),
  }) as unknown as Session

const ownerSess = () => sess(ccOwner, 'developer', 'apac.delivery')
const plainSess = () => sess(plainDev, 'developer', 'apac.cto')
const adminSess = () => sess(orgWideAdminId, 'platform-admin', 'apac.delivery')

beforeAll(async () => {
  t = await startTestDb()
  process.env.DATABASE_URL = t.url
  ids = await seedKnownOutcomeCompany(t)
  resetReportCache()

  await t.client`INSERT INTO teammate (entra_oid, email, display_name, region_id, org_unit_id, is_active)
    VALUES ('oid-pdowner', 'pdowner@ko.test', 'PD Owner', ${ids.regionApac}::uuid, ${ids.uApacDelivery}::uuid, true)`
  const [o] = await t.client<
    { id: string }[]
  >`SELECT id::text AS id FROM teammate WHERE email='pdowner@ko.test'`
  ccOwner = o!.id
  await t.client`INSERT INTO cou_owner (org_unit_id, teammate_id)
    VALUES (${ids.uApacDelivery}::uuid, ${ccOwner}::uuid)`
  const assign = async (tm: string, project: string) => {
    await t.client`INSERT INTO project_assignment (project_id, teammate_id, role, effective)
      VALUES (${project}::uuid, ${tm}::uuid, 'member', tstzrange('2020-01-01', NULL, '[)'))`
  }
  await assign(ids.alice, ids.projDeliveryx)
  await assign(ids.bob, ids.projDeliveryx)

  await t.client`INSERT INTO teammate (entra_oid, email, display_name, region_id, org_unit_id, is_active)
    VALUES ('oid-pd2', 'pd2@ko.test', 'Plain', ${ids.regionApac}::uuid, ${ids.uApacCto}::uuid, true)`
  const [p] = await t.client<
    { id: string }[]
  >`SELECT id::text AS id FROM teammate WHERE email='pd2@ko.test'`
  plainDev = p!.id

  await t.client`INSERT INTO teammate (entra_oid, email, display_name, region_id, org_unit_id, is_active)
    VALUES ('oid-orgwideadmin', 'orgwideadmin@ko.test', 'Org Wide Admin', ${ids.regionApac}::uuid, ${ids.uApacDelivery}::uuid, true)`
  const [oa] = await t.client<
    { id: string }[]
  >`SELECT id::text AS id FROM teammate WHERE email='orgwideadmin@ko.test'`
  orgWideAdminId = oa!.id
  await grantReportAccess(t.client, orgWideAdminId)

  await t.client`INSERT INTO teammate (entra_oid, email, display_name, region_id, org_unit_id, is_active, provisional)
    VALUES ('provisional:shadow-1', 'victim@ko.test', 'Victim Claimed',
            ${ids.regionApac}::uuid, ${ids.uApacDelivery}::uuid, true, true)`
  const [s] = await t.client<
    { id: string }[]
  >`SELECT id::text AS id FROM teammate WHERE entra_oid='provisional:shadow-1'`
  shadow = s!.id
  await t.client`INSERT INTO instance_attestation
      (instance_id, principal_oid, teammate_id, tool, region_id, org_unit_id,
       project_code_hash, raw_project_code, identity_state, claimed_email)
    VALUES (gen_random_uuid(), 'p-shadow', ${shadow}::uuid, 'claude-code',
            ${ids.regionApac}::uuid, ${ids.uApacDelivery}::uuid, 'h', 'P',
            'provisional', 'victim@ko.test')`
  const [si] = await t.client<{ id: string }[]>`
    SELECT instance_id::text AS id FROM instance_attestation WHERE teammate_id=${shadow}::uuid LIMIT 1`
  await t.client`INSERT INTO attribution_record
      (instance_id, teammate_id, region_id, org_unit_id, cost_owning_unit_id, project_id,
       tool, model, token_type, tokens, cost_usd, fidelity_tier, cost_basis, ts_event,
       claude_session_id, identity_state)
    VALUES (${si!.id}::uuid, ${shadow}::uuid, ${ids.regionApac}::uuid, ${ids.uApacDelivery}::uuid,
            ${ids.uApacDelivery}::uuid, ${ids.projDeliveryx}::uuid, 'claude-code',
            'claude-sonnet-4-6', 'input', 40000, 20, 'tier-1', 'estimated',
            '2026-05-08T00:00:00Z'::timestamptz, 'conv-shadow', 'provisional')`
  await assign(shadow, ids.projDeliveryx)
}, 180_000)

afterAll(async () => {
  await stopTestDb(t)
}, 60_000)

describe('T34 — named rows + ONE remainder = the whole project (C3)', () => {
  it('the headline is over ALL members, not over the ones the viewer may name', async () => {
    const body = (await projectReport(
      ev(ownerSess(), MONTH, { code: 'PROJ-DELIVERYX' }),
    )) as unknown as {
      budget: { window_cost_usd: string; allocation_usd: string }
      contribution: {
        named: { teammate_id: string; display_name: string; cost_usd: string; is_active: boolean }[]
        remainder: { members: number; label: string; cost_usd: string }
        rows_total_usd: string
      }
      admitted_by: string
    }
    expect(Number(body.budget.window_cost_usd)).toBeCloseTo(550, 6)
    expect(Number(body.budget.allocation_usd)).toBeCloseTo(1000, 6)
    expect(body.admitted_by).toBe('member-in-scope')

    const namedSum = body.contribution.named.reduce((a, r) => a + Number(r.cost_usd), 0)
    const total = namedSum + Number(body.contribution.remainder.cost_usd)
    expect(total).toBeCloseTo(550, 6)
    expect(Number(body.contribution.rows_total_usd)).toBeCloseTo(550, 6)
  })

  it('a subject OUTSIDE the viewer’s people-scope folds into the remainder, with its count', async () => {
    const body = (await projectReport(
      ev(ownerSess(), MONTH, { code: 'PROJ-DELIVERYX' }),
    )) as unknown as {
      contribution: {
        named: { display_name: string; cost_usd: string }[]
        remainder: { members: number; label: string; cost_usd: string }
      }
    }
    expect(body.contribution.named.map((r) => r.display_name)).toEqual(['bob@ko.test'])
    expect(Number(body.contribution.named[0]!.cost_usd)).toBeCloseTo(300, 6)
    expect(body.contribution.remainder.members).toBe(1)
    expect(Number(body.contribution.remainder.cost_usd)).toBeCloseTo(250, 6)
    expect(body.contribution.remainder.label).toBe('1 member outside your scope')
  })

  it('named rows carry is_active — the drill conjunct a client cannot infer', async () => {
    const body = (await projectReport(
      ev(ownerSess(), MONTH, { code: 'PROJ-DELIVERYX' }),
    )) as unknown as { contribution: { named: { is_active: boolean }[] } }
    expect(body.contribution.named.length).toBeGreaterThan(0)
    for (const r of body.contribution.named) expect(typeof r.is_active).toBe('boolean')
  })

  it('the reports depth carries NO team table, activity mix or untagged pressure', async () => {
    const body = (await projectReport(
      ev(ownerSess(), MONTH, { code: 'PROJ-DELIVERYX' }),
    )) as unknown as Record<string, unknown>
    const keys = Object.keys(body)
    expect(keys).not.toContain('team')
    expect(keys).not.toContain('untagged_pressure')
    expect(JSON.stringify(body)).not.toContain('by_activity')
  })
})

describe('r3-H2 — unconfirmed identities are never manager-facing figures', () => {
  it('the shadow’s $20 is in NEITHER the headline nor the rows — C3 still foots', async () => {
    const body = await read(ownerSess(), MONTH)
    expect(Number(body.budget.window_cost_usd)).toBeCloseTo(550, 6)
    const namedSum = body.contribution.named.reduce((a, r) => a + Number(r.cost_usd), 0)
    expect(namedSum + Number(body.contribution.remainder.cost_usd)).toBeCloseTo(550, 6)
    expect(Number(body.contribution.rows_total_usd)).toBeCloseTo(550, 6)
  })

  it('the claimed email never appears — not as a row, not in the remainder count', async () => {
    const body = await read(ownerSess(), MONTH)
    expect(JSON.stringify(body)).not.toContain('victim@ko.test')
    expect(namesOf(body)).toEqual(['bob@ko.test'])
    expect(body.contribution.remainder.members).toBe(1)
  })

  it('the models behind the tools add up to the SAME money the headline states', async () => {
    const body = await read(ownerSess(), MONTH)
    const models = (await toolModels(
      ev(ownerSess(), MONTH, { code: 'PROJ-DELIVERYX' }) as unknown as Parameters<typeof toolModels>[0],
    )) as unknown as { tools: { models: { usd: string }[] }[] }
    const mixSum = models.tools.flatMap((x) => x.models).reduce((a, m) => a + Number(m.usd), 0)
    expect(mixSum).toBeCloseTo(Number(body.budget.window_cost_usd), 6)
  })

  it('the teammate page REFUSES a provisional subject in the page’s own 403 vocabulary', async () => {
    const denied = await teammateReport(
      ev(adminSess(), `src=across&${MONTH}`, { id: shadow }) as unknown as Parameters<
        typeof teammateReport
      >[0],
    ).catch((e: { statusCode: number; data: unknown }) => e)
    expect((denied as { statusCode: number }).statusCode).toBe(403)
    const other = await teammateReport(
      ev(adminSess(), `src=across&${MONTH}`, {
        id: '00000000-0000-4000-8000-000000000000',
      }) as unknown as Parameters<typeof teammateReport>[0],
    ).catch((e: { statusCode: number; data: unknown }) => e)
    expect(JSON.stringify((denied as { data: unknown }).data)).toBe(
      JSON.stringify((other as { data: unknown }).data),
    )
  })
})

describe('r3-H1 — partial scope revocation re-keys the cached response', () => {
  it('revoking ONE owned cost centre stops the warm body naming its people', async () => {
    process.env.TOKENSCOPE_REPORT_CACHE_TTL_MS = '60000'
    resetReportCache()
    await t.client`INSERT INTO cou_owner (org_unit_id, teammate_id)
      VALUES (${ids.uApacCto}::uuid, ${ccOwner}::uuid)`
    try {
      const warm = await read(ownerSess(), MONTH)
      expect(namesOf(warm)).toEqual(['alice@ko.test', 'bob@ko.test'])
      const missesAfterWarm = reportCacheStats().responseMisses

      await t.client`UPDATE cou_owner SET revoked_at = now()
        WHERE org_unit_id = ${ids.uApacCto}::uuid AND teammate_id = ${ccOwner}::uuid`

      const next = await read(ownerSess(), MONTH)
      expect(reportCacheStats().responseMisses).toBe(missesAfterWarm + 1)
      expect(namesOf(next)).toEqual(['bob@ko.test'])
      expect(JSON.stringify(next)).not.toContain('alice@ko.test')
      expect(Number(next.contribution.remainder.cost_usd)).toBeCloseTo(250, 6)
    } finally {
      delete process.env.TOKENSCOPE_REPORT_CACHE_TTL_MS
      resetReportCache()
      await t.client`DELETE FROM cou_owner
        WHERE org_unit_id = ${ids.uApacCto}::uuid AND teammate_id = ${ccOwner}::uuid`
    }
  })

  it('the same caller with the same query still shares ONE entry across requests', async () => {
    process.env.TOKENSCOPE_REPORT_CACHE_TTL_MS = '60000'
    resetReportCache()
    try {
      await read(ownerSess(), MONTH)
      const before = reportCacheStats()
      await read(ownerSess(), MONTH)
      const after = reportCacheStats()
      expect(after.responseHits).toBe(before.responseHits + 1)
      expect(after.responseMisses).toBe(before.responseMisses)
    } finally {
      delete process.env.TOKENSCOPE_REPORT_CACHE_TTL_MS
      resetReportCache()
    }
  })
})

describe('r3-M4 — per-row drill admission is server-resolved for the carried frame', () => {
  it('a contributor named through a DIFFERENT owned scope than ?src= is not drillable', async () => {
    await t.client`INSERT INTO cou_owner (org_unit_id, teammate_id)
      VALUES (${ids.uApacCto}::uuid, ${ccOwner}::uuid)`
    try {
      const body = await read(ownerSess(), `${MONTH}&src=cc:${ids.uApacCto}`)
      expect(namesOf(body)).toEqual(['alice@ko.test', 'bob@ko.test'])
      expect(rowFor(body, 'alice@ko.test')!.can_drill).toBe(true)
      expect(rowFor(body, 'bob@ko.test')!.can_drill).toBe(false)

      const denied = await teammateReport(
        ev(ownerSess(), `src=cc:${ids.uApacCto}&${MONTH}`, { id: ids.bob }) as unknown as Parameters<
          typeof teammateReport
        >[0],
      ).catch((e: { statusCode: number }) => e)
      expect((denied as { statusCode: number }).statusCode).toBe(403)

      const ok = (await teammateReport(
        ev(ownerSess(), `src=cc:${ids.uApacCto}&${MONTH}`, {
          id: ids.alice,
        }) as unknown as Parameters<typeof teammateReport>[0],
      )) as unknown as { headlineUsd: number }
      expect(ok.headlineUsd).toBeCloseTo(100, 6)
    } finally {
      await t.client`DELETE FROM cou_owner
        WHERE org_unit_id = ${ids.uApacCto}::uuid AND teammate_id = ${ccOwner}::uuid`
    }
  })

  it('NO carried frame ⇒ no row is a door — a link with no `src` is a bare teammate id', async () => {
    const body = await read(ownerSess(), MONTH)
    expect(body.contribution.named.length).toBeGreaterThan(0)
    for (const r of body.contribution.named) expect(r.can_drill).toBe(false)
  })

  it('a frame the caller does NOT hold is not a 403 here — it is simply no drill', async () => {
    const body = await read(ownerSess(), `${MONTH}&src=cc:${ids.uEmeaDelivery}`)
    expect(Number(body.budget.window_cost_usd)).toBeCloseTo(550, 6)
    for (const r of body.contribution.named) expect(r.can_drill).toBe(false)
  })

  it('a WELL-FORMED but UNKNOWN region frame is no drill, not a dead page (404)', async () => {
    const ghostRegion = '00000000-0000-0000-0000-0000000000fe'
    const body = await read(adminSess(), `${MONTH}&src=region:${ghostRegion}`)
    expect(Number(body.budget.window_cost_usd)).toBeCloseTo(550, 6)
    expect(body.contribution.named.length).toBeGreaterThan(0)
    expect(body.scope.src).toBe(`region:${ghostRegion}`)
    for (const r of body.contribution.named) expect(r.can_drill).toBe(false)
  })

  it('a MALFORMED frame id degrades too — and never reaches the ::uuid cast', async () => {
    const malformed = [
      'cc:------------------------------------',
      'region:------------------------------------',
      'cc:notauuid',
      'nonsense',
    ]
    for (const bad of malformed) {
      const body = await read(adminSess(), `${MONTH}&src=${encodeURIComponent(bad)}`)
      expect(Number(body.budget.window_cost_usd), `src=${bad}`).toBeCloseTo(550, 6)
      for (const r of body.contribution.named) expect(r.can_drill).toBe(false)
    }
  })
})

describe('r4-M3 — only an unheld/malformed frame degrades to "no drill"', () => {
  it('a resolver failure surfaces, and no response is cached from it', async () => {
    process.env.TOKENSCOPE_REPORT_CACHE_TTL_MS = '60000'
    resetReportCache()
    await t.client`INSERT INTO cou_owner (org_unit_id, teammate_id)
      VALUES (${ids.uApacCto}::uuid, ${ccOwner}::uuid)`
    const query = `${MONTH}&src=cc:${ids.uApacCto}`
    try {
      drillFault.err = new Error('connection terminated unexpectedly')
      const before = reportCacheStats()
      await expect(read(ownerSess(), query)).rejects.toThrow(
        'connection terminated unexpectedly',
      )
      expect(reportCacheStats().responseMisses).toBe(before.responseMisses)

      drillFault.err = null
      const recovered = await read(ownerSess(), query)
      expect(reportCacheStats().responseMisses).toBe(before.responseMisses + 1)
      expect(rowFor(recovered, 'alice@ko.test')!.can_drill).toBe(true)
    } finally {
      drillFault.err = null
      delete process.env.TOKENSCOPE_REPORT_CACHE_TTL_MS
      resetReportCache()
      await t.client`DELETE FROM cou_owner
        WHERE org_unit_id = ${ids.uApacCto}::uuid AND teammate_id = ${ccOwner}::uuid`
    }
  })
})

describe('T35 — the two depths tell an outsider nothing', () => {
  it('me/* keeps its 404 posture: a non-member 404 is byte-identical to a missing code', async () => {
    const nonMember = await meProject(ev(plainSess(), MONTH, { code: 'PROJ-DELIVERYX' })).catch(
      (e: { statusCode: number; data: unknown }) => e,
    )
    const missing = await meProject(ev(plainSess(), MONTH, { code: 'NO-SUCH-PROJECT' })).catch(
      (e: { statusCode: number; data: unknown }) => e,
    )
    expect((nonMember as { statusCode: number }).statusCode).toBe(404)
    expect((missing as { statusCode: number }).statusCode).toBe(404)
    expect(JSON.stringify((nonMember as { data: unknown }).data)).toBe(
      JSON.stringify((missing as { data: unknown }).data),
    )
  })

  it('the reports endpoint 403s an out-of-scope project identically to a nonexistent one', async () => {
    const outOfScope = await projectReport(ev(ownerSess(), MONTH, { code: 'PROJ-EMEA' })).catch(
      (e: { statusCode: number; data: unknown }) => e,
    )
    const missing = await projectReport(ev(ownerSess(), MONTH, { code: 'NO-SUCH-PROJECT' })).catch(
      (e: { statusCode: number; data: unknown }) => e,
    )
    expect((outOfScope as { statusCode: number }).statusCode).toBe(403)
    expect((missing as { statusCode: number }).statusCode).toBe(403)
    expect(JSON.stringify((outOfScope as { data: unknown }).data)).toBe(
      JSON.stringify((missing as { data: unknown }).data),
    )
  })

  it('a viewer with NO project grant is 403 even on a project their region contains', async () => {
    const denied = await projectReport(ev(plainSess(), MONTH, { code: 'PROJ-DELIVERYX' })).catch(
      (e: { statusCode: number }) => e,
    )
    expect((denied as { statusCode: number }).statusCode).toBe(403)
  })

  it('a MEMBER still reaches the member depth — the two arms do not fight', async () => {
    const aliceSess = sess(ids.alice, 'developer', 'apac.cto')
    const body = (await meProject(ev(aliceSess, MONTH, { code: 'PROJ-DELIVERYX' }))) as unknown as {
      project: { code: string }
      team: { members: unknown[] }
    }
    expect(body.project.code).toBe('PROJ-DELIVERYX')
    expect(body.team.members.length).toBeGreaterThan(0)
  })
})
