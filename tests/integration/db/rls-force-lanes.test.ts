// @vitest-environment node
import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import { randomUUID } from 'node:crypto'
import postgres from 'postgres'
import { drizzle } from 'drizzle-orm/postgres-js'
import { sql } from 'drizzle-orm'
import { startTestDb, stopTestDb, type TestDb } from '../helpers/db'
import * as schema from '../../../drizzle/schema'
import { injectTestSession } from '../../helpers/auth'
import type { Session } from '../../../server/utils/auth'
import { recordAuditEvent } from '../../../server/db/audit'
import { withRlsContext } from '../../../server/db/rls'
import { pgErrorCode } from '../../../server/db/pg-error'

// why(rls): match SQLSTATE 42501, not the message, because Drizzle wraps the error and other codes mean a different failure.
async function expectRlsRefusal(p: Promise<unknown>): Promise<void> {
  let code: string | undefined
  let threw = false
  try {
    await p
  } catch (err) {
    threw = true
    code = pgErrorCode(err)
  }
  expect(threw, 'expected the statement to be refused, but it succeeded').toBe(true)
  expect(code, 'expected SQLSTATE 42501 (RLS policy violation)').toBe('42501')
}

const PHASE_1_FORCE = [
  'attribution_record',
  'attribution_aggregate',
  'unaccounted_usage',
  'over_emission',
  'allocation',
  'project',
  'usage_signal_record',
] as const

let t: TestDb
let appClient: ReturnType<typeof postgres>
let appDb: ReturnType<typeof drizzle<typeof schema>>

let regionId: string
let otherRegionId: string
let orgPath: string
let orgUnitId: string
let projectId: string
let adminTeammateId: string
let devTeammateId: string
let instanceId: string
let otherRlsTables: string[] = []

const UNKNOWN_PROJECT_ID = '9a1e0000-0000-4000-8000-00000000f001'

beforeAll(async () => {
  t = await startTestDb()
  process.env.NUXT_SESSION_SECRET = 'rls-force-lanes-secret-padded-to-32-chars!!'
  process.env.NUXT_HMAC_SESSION_KEY = 'rls-force-lanes-hmac-key-padded-well-beyond-32'

  const [r] = await t.db.insert(schema.region).values({ code: 'rf1', displayName: 'RF One' }).returning()
  regionId = r!.id
  const [r2] = await t.db.insert(schema.region).values({ code: 'rf2', displayName: 'RF Two' }).returning()
  otherRegionId = r2!.id

  const [root] = await t.db
    .insert(schema.orgUnit)
    .values({ regionId, path: 'rf1', code: 'default', displayName: 'RF One (default)', unitType: 'bu', isCostOwningUnit: true })
    .returning()
  const [ou] = await t.db
    .insert(schema.orgUnit)
    .values({ regionId, parentId: root!.id, path: 'rf1.alpha', code: 'rf-alpha', displayName: 'Alpha', unitType: 'practice', isCostOwningUnit: true })
    .returning()
  orgUnitId = ou!.id
  orgPath = ou!.path

  const [proj] = await t.db
    .insert(schema.project)
    .values({ code: 'RF-A', codeHash: 'h-rf-a', displayName: 'RF A', type: 'billable', regionId, costOwningUnitId: orgUnitId })
    .returning({ id: schema.project.id })
  projectId = proj!.id

  const [admin] = await t.db
    .insert(schema.teammate)
    .values({ entraOid: 'rf-oid-admin', email: 'rf-admin@example.com', displayName: 'RF Admin', role: 'admin', regionId, orgUnitId })
    .returning()
  adminTeammateId = admin!.id
  const [dev] = await t.db
    .insert(schema.teammate)
    .values({ entraOid: 'rf-oid-dev', email: 'rf-dev@example.com', displayName: 'RF Dev', role: 'developer', regionId, orgUnitId })
    .returning()
  devTeammateId = dev!.id

  instanceId = randomUUID()
  await t.db.insert(schema.instanceAttestation).values({
    instanceId, principalOid: 'rf-oid-att', principalEmail: 'rf-dev@example.com', teammateId: devTeammateId,
    tool: 'claude-code', sessionTokenHash: 'tok-' + instanceId, tsStart: new Date(),
    regionId, orgUnitId, costOwningUnitId: orgUnitId,
    attestationState: 'unassigned',
  })

  const [rc] = await t.db.select({ id: schema.rateCard.id, version: schema.rateCard.version }).from(schema.rateCard).limit(1)
  await t.db.insert(schema.attributionRecord).values({
    instanceId, teammateId: devTeammateId, projectId, regionId, orgUnitId, costOwningUnitId: orgUnitId,
    tool: 'claude-code', model: 'claude-opus-4-1', tokenType: 'output', tokens: BigInt(1000), costUsd: '42.000000',
    rateCardId: rc!.id, rateCardVersion: rc!.version, fidelityTier: 'tier-1', costBasis: 'estimated', tsEvent: new Date(),
  })

  const [oc] = await t.db
    .insert(schema.oauthClient)
    .values({ clientSecretHash: 'csh-rf', clientName: 'RF Client', redirectUris: ['http://127.0.0.1:7777/callback'] })
    .returning()
  const tokenNow = Date.now()
  await t.db.insert(schema.oauthToken).values({
    accessTokenHash: `rf-acc-${randomUUID()}`, refreshTokenHash: `rf-ref-${randomUUID()}`,
    clientId: oc!.clientId, teammateId: devTeammateId, scope: 'tokenscope.read',
    accessIssuedAt: new Date(tokenNow), accessExpiresAt: new Date(tokenNow + 3_600_000),
    refreshIssuedAt: new Date(tokenNow), refreshExpiresAt: new Date(tokenNow + 86_400_000),
  })

  await t.client.unsafe(`
    CREATE ROLE rls_force_app NOLOGIN;
    GRANT USAGE ON SCHEMA public TO rls_force_app;
    GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public TO rls_force_app;
    GRANT USAGE ON ALL SEQUENCES IN SCHEMA public TO rls_force_app;
    CREATE USER rls_force_login WITH LOGIN PASSWORD 'app';
    GRANT rls_force_app TO rls_force_login;
  `)

  // why(rls): a non-owner is bound by ENABLE alone, so tables outside phase 1 are disabled; otherwise this runs phases 1 to 3 at once.
  const enabled = await t.client<{ relname: string }[]>`
    SELECT c.relname FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
     WHERE n.nspname = 'public' AND c.relrowsecurity AND c.relkind = 'r'
  `
  otherRlsTables = enabled
    .map((r) => r.relname)
    .filter((name) => !(PHASE_1_FORCE as readonly string[]).includes(name))
  for (const table of otherRlsTables) {
    await t.client.unsafe(`ALTER TABLE ${table} DISABLE ROW LEVEL SECURITY`)
  }
  for (const table of PHASE_1_FORCE) {
    await t.client.unsafe(`ALTER TABLE ${table} FORCE ROW LEVEL SECURITY`)
  }

  const scopedUrl = new URL(t.url)
  scopedUrl.username = 'rls_force_login'
  scopedUrl.password = 'app'
  appClient = postgres(scopedUrl.toString(), { max: 4, idle_timeout: 5, connection: { TimeZone: 'UTC' } })
  appDb = drizzle(appClient, { schema })

  process.env.DATABASE_URL = scopedUrl.toString()
}, 120_000)

afterAll(async () => {
  await appClient?.end({ timeout: 5 })
  await stopTestDb(t)
}, 30_000)

function sessionFor(role: string, opts: { regionId?: string; teammateId?: string } = {}): Session {
  return {
    teammateId: opts.teammateId ?? adminTeammateId,
    email: `${role}@example.com`,
    displayName: role,
    role,
    regionId: opts.regionId ?? regionId,
    orgPath,
  } as Session
}

function ev(params: Record<string, string>, session: Session) {
  const e = {
    method: 'GET',
    path: '/x',
    context: { params },
    node: {
      req: { method: 'GET', url: '/x', headers: { host: 'localhost:3450' } },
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
  injectTestSession(e as unknown as Parameters<typeof injectTestSession>[0], session)
  return e
}

describe('the harness itself is a real non-owner under FORCE', () => {
  it('the app role is NOT the table owner and FORCE is on for the phase-1 set', async () => {
    const rows = await t.client<{ relname: string; relforcerowsecurity: boolean; owner: string }[]>`
      SELECT c.relname, c.relforcerowsecurity, pg_get_userbyid(c.relowner) AS owner
        FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
       WHERE n.nspname = 'public' AND c.relname = ANY(${PHASE_1_FORCE as unknown as string[]})
    `
    expect(rows.length).toBe(PHASE_1_FORCE.length)
    for (const row of rows) {
      expect(row.relforcerowsecurity).toBe(true)
      expect(row.owner).not.toBe('rls_force_app')
      expect(row.owner).not.toBe('rls_force_login')
    }
  })

  it('RED: a context-less non-owner SELECT on a phase-1 table returns ZERO rows, silently', async () => {
    const rows = await appDb.execute<{ n: string }>(
      sql`SELECT COUNT(*)::text AS n FROM attribution_record WHERE instance_id = ${instanceId}::uuid`,
    )
    expect(Number([...rows][0]!.n)).toBe(0)

    const projRows = await appDb.execute<{ n: string }>(
      sql`SELECT COUNT(*)::text AS n FROM project WHERE id = ${projectId}::uuid`,
    )
    expect(Number([...projRows][0]!.n)).toBe(0)
  })

  it('a MANAGER in-region sees the project under FORCE — the region arm has no role condition', async () => {
    const seen = await withRlsContext(
      appDb as never,
      { userRegionId: regionId, userOrgPath: orgPath, userRole: 'manager', userTeammateId: devTeammateId },
      async (tx) => {
        const pr = await tx.execute<{ n: string }>(
          sql`SELECT COUNT(*)::text AS n FROM project WHERE id = ${projectId}::uuid`,
        )
        return Number([...pr][0]!.n)
      },
    )
    expect(seen, 'an in-region manager must still see the project row').toBe(1)
  })

  it('a manager in ANOTHER region does NOT see it — the region arm is the boundary that holds', async () => {
    const seen = await withRlsContext(
      appDb as never,
      { userRegionId: otherRegionId, userOrgPath: orgPath, userRole: 'manager', userTeammateId: devTeammateId },
      async (tx) => {
        const pr = await tx.execute<{ n: string }>(
          sql`SELECT COUNT(*)::text AS n FROM project WHERE id = ${projectId}::uuid`,
        )
        return Number([...pr][0]!.n)
      },
    )
    expect(seen).toBe(0)
  })

  it('GREEN: the same reads under an RLS context see the rows', async () => {
    const seen = await withRlsContext(
      appDb as never,
      { userRegionId: regionId, userOrgPath: orgPath, userRole: 'admin', userTeammateId: adminTeammateId },
      async (tx) => {
        const ar = await tx.execute<{ n: string }>(
          sql`SELECT COUNT(*)::text AS n FROM attribution_record WHERE instance_id = ${instanceId}::uuid`,
        )
        const pr = await tx.execute<{ n: string }>(
          sql`SELECT COUNT(*)::text AS n FROM project WHERE id = ${projectId}::uuid`,
        )
        return { ar: Number([...ar][0]!.n), pr: Number([...pr][0]!.n) }
      },
    )
    expect(seen.ar).toBe(1)
    expect(seen.pr).toBe(1)
  })
})

describe('the bootstrap tables are live for a non-owner, FORCE or not', () => {
  it('re-ENABLING oauth_token RLS makes the bearer lookup find nothing on the non-owner pool', async () => {
    await t.client.unsafe('ALTER TABLE oauth_token ENABLE ROW LEVEL SECURITY')
    try {
      const rows = await appDb.execute<{ n: string }>(
        sql`SELECT COUNT(*)::text AS n FROM oauth_token WHERE teammate_id = ${devTeammateId}::uuid`,
      )
      expect(Number([...rows][0]!.n)).toBe(0)

      const asOwner = await t.client<{ n: string }[]>`
        SELECT COUNT(*)::text AS n FROM oauth_token WHERE teammate_id = ${devTeammateId}::uuid
      `
      expect(Number(asOwner[0]!.n)).toBeGreaterThan(0)
    } finally {
      await t.client.unsafe('ALTER TABLE oauth_token DISABLE ROW LEVEL SECURITY')
    }
  })

  it('none of the phase-1 tables needed FORCE to be enforced here — the non-owner is what does it', async () => {
    await t.client.unsafe('ALTER TABLE project NO FORCE ROW LEVEL SECURITY')
    try {
      const rows = await appDb.execute<{ n: string }>(
        sql`SELECT COUNT(*)::text AS n FROM project WHERE id = ${projectId}::uuid`,
      )
      expect(Number([...rows][0]!.n)).toBe(0)
    } finally {
      await t.client.unsafe('ALTER TABLE project FORCE ROW LEVEL SECURITY')
    }
  })
})

describe('request lane — GET /projects/{id}/consumption under FORCE', () => {
  it('GREEN: a same-region admin reads the real number', async () => {
    const handler = (await import('../../../server/api/v1/projects/[id]/consumption.get')).default
    const out = (await handler(ev({ id: projectId }, sessionFor('admin')) as never)) as {
      project_id: string
      total_cost_usd: string
      total_tokens: number
    }
    expect(out.project_id).toBe(projectId)
    expect(out.total_cost_usd).toBe('42.00')
    expect(out.total_tokens).toBe(1000)
  })

  it('RED: the pre-conversion shape — that same lookup on the context-less pool — finds nothing', async () => {
    const rows = await appDb.execute<{ region_id: string }>(
      sql`SELECT region_id::text AS region_id FROM project WHERE id = ${projectId}::uuid LIMIT 1`,
    )
    expect([...rows].length).toBe(0)
  })

  it('a foreign-region admin is still refused — as a 404 under FORCE, where the owner connection gives 403', async () => {
    const handler = (await import('../../../server/api/v1/projects/[id]/consumption.get')).default
    await expect(
      handler(ev({ id: projectId }, sessionFor('admin', { regionId: otherRegionId })) as never),
    ).rejects.toMatchObject({ statusCode: 404 })
  })

  it('an unknown project id still 404s (the 404 has not become unreachable)', async () => {
    const handler = (await import('../../../server/api/v1/projects/[id]/consumption.get')).default
    await expect(
      handler(ev({ id: UNKNOWN_PROJECT_ID }, sessionFor('admin')) as never),
    ).rejects.toMatchObject({ statusCode: 404 })
  })
})

describe('machine lane — GET /instances/{id}/health under FORCE', () => {
  async function bearerEvent(sid: string, token: string) {
    return {
      method: 'GET',
      path: `/api/v1/instances/${sid}/health`,
      context: { params: { instanceId: sid } },
      node: {
        req: { method: 'GET', url: `/api/v1/instances/${sid}/health`, headers: { host: 'localhost:3450', authorization: `Bearer ${token}` } },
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
  }

  it('GREEN: the device sees its own landed emission', async () => {
    const { issueEmitCredential } = await import('../../../server/auth/emit-credential')
    const cred = await issueEmitCredential(t.db as never, devTeammateId)
    await t.client.unsafe(
      `UPDATE oauth_token SET instance_id = '${instanceId}' WHERE teammate_id = '${devTeammateId}' AND scope = 'tokenscope.emit'`,
    )

    const handler = (await import('../../../server/api/v1/instances/[instanceId]/health.get')).default
    const out = (await handler(
      (await bearerEvent(instanceId, cred.tokens.access_token)) as never,
    )) as { instance_id: string; last_emission: string | null; silent: boolean }

    expect(out.instance_id).toBe(instanceId)
    expect(out.last_emission).not.toBeNull()
    expect(out.silent).toBe(false)
  })

  it('RED: the pre-conversion shape — the same aggregate on the context-less pool — yields NULL', async () => {
    const rows = await appDb.execute<{ last_emission: string | null }>(sql`
      SELECT MAX(ar.ts_event)::text AS last_emission
        FROM attribution_record ar
       WHERE ar.instance_id = ${instanceId}::uuid
    `)
    expect([...rows][0]!.last_emission).toBeNull()
  })
})

describe('§audit_event is the cross-cutting one — recordAuditEvent must take the transaction, not the pool', () => {
  beforeAll(async () => {
    await t.client.unsafe('ALTER TABLE audit_event ENABLE ROW LEVEL SECURITY')
    await t.client.unsafe('ALTER TABLE audit_event FORCE ROW LEVEL SECURITY')
  })
  afterAll(async () => {
    await t.client.unsafe('ALTER TABLE audit_event NO FORCE ROW LEVEL SECURITY')
    await t.client.unsafe('ALTER TABLE audit_event DISABLE ROW LEVEL SECURITY')
  })

  it('RED: recordAuditEvent on the context-less pool is REFUSED', async () => {
    await expectRlsRefusal(
      recordAuditEvent(appDb as never, {
        eventType: 'rls-force-probe',
        actorTeammateId: adminTeammateId,
        subjectKind: 'teammate',
        subjectId: adminTeammateId,
        payload: {},
      }),
    )
  })

  it('GREEN: the same call inside an RLS transaction succeeds', async () => {
    const { id } = await withRlsContext(
      appDb as never,
      { userRegionId: regionId, userOrgPath: orgPath, userRole: 'global-finops', userTeammateId: adminTeammateId },
      (tx) =>
        recordAuditEvent(tx as never, {
          eventType: 'rls-force-probe',
          actorTeammateId: adminTeammateId,
          subjectKind: 'teammate',
          subjectId: adminTeammateId,
          payload: { ok: true },
        }),
    )
    expect(id).toBeTruthy()
  })

  it('FINDING for phase 3: `audit_event_admin_only` admits ONLY global-finops / platform-admin, so a developer or region-admin actor is refused even WITH a context', async () => {
    const attempt = (role: 'developer' | 'admin' | 'global-finops') =>
      withRlsContext(
        appDb as never,
        { userRegionId: regionId, userOrgPath: orgPath, userRole: role, userTeammateId: devTeammateId },
        (tx) =>
          recordAuditEvent(tx as never, {
            eventType: 'rls-force-selfaudit-probe',
            actorTeammateId: devTeammateId,
            subjectKind: 'teammate',
            subjectId: devTeammateId,
            payload: { role },
          }),
      )

    await expectRlsRefusal(attempt('developer'))
    await expectRlsRefusal(attempt('admin'))
    await expect(attempt('global-finops')).resolves.toMatchObject({ id: expect.any(String) })
  })
})
