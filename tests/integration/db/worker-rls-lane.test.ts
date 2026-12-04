// @vitest-environment node
import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import { drizzle, type PostgresJsDatabase } from 'drizzle-orm/postgres-js'
import { sql } from 'drizzle-orm'
import { randomUUID } from 'node:crypto'
import { startTestDb, stopTestDb, type TestDb } from '../helpers/db'
import * as schema from '../../../drizzle/schema'
import { createDbClient } from '../../../drizzle/connect'
import { createWorkerDb, WORKER_RLS_ROLE, workerConnectionOptions } from '../../../server/db/worker-db'
import { runAggregateRollup } from '../../../server/workers/aggregate-rollup'

let t: TestDb

let laneClient: Awaited<ReturnType<typeof createWorkerDb>>['client']
let laneDb: PostgresJsDatabase<typeof schema>

let bareClient: ReturnType<typeof createDbClient>
let bareDb: PostgresJsDatabase<typeof schema>

const TEAMMATE_ID = '9a1e0000-0000-4000-8000-000000000a01'
const REGION_ID = '9a1e0000-0000-4000-8000-000000000b01'
const ORG_UNIT_ID = '9a1e0000-0000-4000-8000-000000000c01'
const INSTANCE_ID = randomUUID()
const SESSION_ID = 'sess-worker-rls-lane'

const ROLE = 'wrl_app'
const LOGIN = 'wrl_login'

function scopedUrl(): string {
  const u = new URL(t.url)
  u.username = LOGIN
  u.password = 'app'
  return u.toString()
}

beforeAll(async () => {
  t = await startTestDb()

  await t.db.insert(schema.region).values({ id: REGION_ID, code: 'wrl', displayName: 'WRL' })
  await t.db.insert(schema.orgUnit).values({
    id: ORG_UNIT_ID,
    regionId: REGION_ID,
    path: 'wrl.svc',
    code: 'wrl-svc',
    displayName: 'WRL Services',
    unitType: 'bu',
  })
  await t.db.insert(schema.teammate).values({
    id: TEAMMATE_ID,
    entraOid: 'oid-wrl',
    email: 'wrl@example.com',
    regionId: REGION_ID,
    orgUnitId: ORG_UNIT_ID,
  })
  await t.db.insert(schema.instanceAttestation).values({
    instanceId: INSTANCE_ID,
    principalOid: 'oid-wrl',
    teammateId: TEAMMATE_ID,
    projectCodeHash: 'h-wrl',
    rawProjectCode: 'WRL-1',
    tool: 'claude-code',
    sessionTokenHash: `tok-${INSTANCE_ID}`,
    tsStart: new Date(),
    regionId: REGION_ID,
    orgUnitId: ORG_UNIT_ID,
  })

  const [rc] = await t.db
    .select({ id: schema.rateCard.id, version: schema.rateCard.version })
    .from(schema.rateCard)
    .limit(1)
  const now = Date.now()
  const todayStartUtc = new Date(now)
  todayStartUtc.setUTCHours(0, 0, 0, 0)
  const tsEvent = new Date(Math.max(todayStartUtc.getTime(), now - 2 * 3_600_000))
  await t.db.insert(schema.attributionRecord).values({
    instanceId: INSTANCE_ID,
    claudeSessionId: SESSION_ID,
    teammateId: TEAMMATE_ID,
    regionId: REGION_ID,
    orgUnitId: ORG_UNIT_ID,
    tool: 'claude-code',
    model: 'claude-fable-5',
    tokenType: 'input',
    tokens: 100_000n,
    costUsd: '0.300000',
    rateCardId: rc!.id,
    rateCardVersion: rc!.version,
    fidelityTier: 'tier-1',
    costBasis: 'estimated',
    tsEvent,
    sourceRunId: 'wrl-1',
  })

  await t.client.unsafe(`
    CREATE ROLE ${ROLE} NOLOGIN;
    GRANT USAGE ON SCHEMA public TO ${ROLE};
    GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public TO ${ROLE};
    GRANT USAGE ON ALL SEQUENCES IN SCHEMA public TO ${ROLE};
    CREATE USER ${LOGIN} WITH LOGIN PASSWORD 'app';
    GRANT ${ROLE} TO ${LOGIN};
  `)

  await t.client.unsafe(`
    ALTER TABLE attribution_record    FORCE ROW LEVEL SECURITY;
    ALTER TABLE attribution_aggregate FORCE ROW LEVEL SECURITY;
  `)

  const lane = await createWorkerDb(scopedUrl(), { max: 2, idle_timeout: 5 })
  laneClient = lane.client
  laneDb = lane.db

  bareClient = createDbClient(scopedUrl(), { max: 2, idle_timeout: 5, connection: { TimeZone: 'UTC' } })
  bareDb = drizzle(bareClient, { schema })
}, 180_000)

afterAll(async () => {
  await laneClient?.end({ timeout: 5 })
  await bareClient?.end({ timeout: 5 })
  await t?.client
    .unsafe(
      `DROP OWNED BY ${ROLE} CASCADE;
       DROP USER IF EXISTS ${LOGIN};
       DROP ROLE IF EXISTS ${ROLE};`,
    )
    .catch(() => undefined)
  if (t) await stopTestDb(t)
}, 30_000)

describe('the worker lane carries an RLS identity', () => {
  it('GUARDS THE GUARD — the role is genuinely non-owner and FORCE is genuinely on', async () => {
    const [forced] = await t.client<{ n: string }[]>`
      SELECT count(*)::text AS n FROM pg_class
      WHERE relname IN ('attribution_record', 'attribution_aggregate')
        AND relrowsecurity AND relforcerowsecurity
    `
    expect(Number(forced!.n)).toBe(2)

    const [owner] = await t.client<{ owner: string }[]>`
      SELECT tableowner AS owner FROM pg_tables WHERE tablename = 'attribution_aggregate'
    `
    expect(owner!.owner).not.toBe(ROLE)
    expect(owner!.owner).not.toBe(LOGIN)

    const [ownerRows] = await t.client<{ n: string }[]>`
      SELECT count(*)::text AS n FROM attribution_record WHERE teammate_id = ${TEAMMATE_ID}::uuid
    `
    expect(Number(ownerRows!.n)).toBe(1)
  })

  it('the lane pool really carries app.user_role, on every backend it opens', async () => {
    const seen = await Promise.all(
      [0, 1].map(
        () => laneClient<{ pid: string; role: string | null; tz: string }[]>`
          SELECT pg_backend_pid()::text AS pid,
                 current_setting('app.user_role', true) AS role,
                 current_setting('TimeZone') AS tz,
                 pg_sleep(0.15)
        `,
      ),
    )
    const pids = new Set(seen.map((r) => r[0]!.pid))
    expect(pids.size).toBe(2)
    for (const r of seen) {
      expect(r[0]!.role).toBe(WORKER_RLS_ROLE)
      expect(r[0]!.tz).toBe('UTC')
    }

    const [bare] = await bareClient<{ role: string | null }[]>`
      SELECT current_setting('app.user_role', true) AS role
    `
    expect(bare!.role).toBeNull()
  })

  it('RED (silent) — the same worker on a context-less pool sees NOTHING and reports success', async () => {
    const result = await runAggregateRollup(bareDb)
    expect(result.daysRecomputed).toBe(0)
    expect(result.teammateCells).toBe(0)
    expect(result.backfillComplete).toBe(true)

    const [cells] = await t.client<{ n: string }[]>`
      SELECT count(*)::text AS n FROM attribution_aggregate
       WHERE scope_type = 'teammate' AND scope_id = ${TEAMMATE_ID}::uuid
    `
    expect(Number(cells!.n)).toBe(0)
  })

  it('RED (loud) — when it CAN see the ledger, the context-less pool cannot write the rollup', async () => {
    await t.client.unsafe(`ALTER TABLE attribution_record DISABLE ROW LEVEL SECURITY`)
    try {
      const [visible] = await bareClient<{ n: string }[]>`
        SELECT count(*)::text AS n FROM attribution_record`
      expect(Number(visible!.n)).toBe(1)

      const err = await runAggregateRollup(bareDb).then(
        () => null,
        (e: unknown) => e,
      )
      expect(err).toBeInstanceOf(Error)
      const cause = (err as { cause?: { code?: string; message?: string } }).cause
      expect(cause?.code).toBe('42501')
      expect(cause?.message).toMatch(
        /new row violates row-level security policy for table "attribution_aggregate"/,
      )
    } finally {
      await t.client.unsafe(`
        ALTER TABLE attribution_record ENABLE ROW LEVEL SECURITY;
        ALTER TABLE attribution_record FORCE ROW LEVEL SECURITY;
      `)
    }
  })

  it('GREEN — on the worker pool the same worker sees the estate and materialises it', async () => {
    const result = await runAggregateRollup(laneDb)
    expect(result.daysRecomputed).toBeGreaterThan(0)
    expect(result.teammateCells).toBeGreaterThan(0)

    const [cells] = await t.client<{ n: string; cost: string }[]>`
      SELECT count(*)::text AS n, COALESCE(SUM(total_cost_usd), 0)::text AS cost
        FROM attribution_aggregate
       WHERE scope_type = 'teammate' AND scope_id = ${TEAMMATE_ID}::uuid
    `
    expect(Number(cells!.n)).toBeGreaterThan(0)
    expect(Number(cells!.cost)).toBeCloseTo(0.3, 6)

    const laneSees = await laneDb.execute<{ n: string }>(sql`
      SELECT count(*)::text AS n FROM attribution_aggregate
       WHERE scope_type = 'teammate' AND scope_id = ${TEAMMATE_ID}::uuid
    `)
    expect(Number([...laneSees][0]!.n)).toBe(Number(cells!.n))
  })

  it('SET LOCAL still narrows a lane connection, and the default restores after', async () => {
    await laneDb.transaction(async (tx) => {
      await tx.execute(sql`SELECT set_config('app.user_role', 'developer', true)`)
      const inner = await tx.execute<{ role: string }>(
        sql`SELECT current_setting('app.user_role', true) AS role`,
      )
      expect([...inner][0]!.role).toBe('developer')
    })
    const after = await laneDb.execute<{ role: string }>(
      sql`SELECT current_setting('app.user_role', true) AS role`,
    )
    expect([...after][0]!.role).toBe(WORKER_RLS_ROLE)
  })

  it('a mistyped GUC name fails CLOSED — the readback catches what Postgres will not', async () => {
    await expect(
      createWorkerDb(scopedUrl(), {
        max: 1,
        idle_timeout: 5,
        connection: { options: `-c app.user_rolle=${WORKER_RLS_ROLE}` },
      }),
    ).rejects.toThrow(/worker pool has no RLS identity/)

    const typo = createDbClient(
      scopedUrl(),
      workerConnectionOptions({
        max: 1,
        idle_timeout: 5,
        connection: { options: `-c app.user_rolle=${WORKER_RLS_ROLE}` },
      }),
    )
    try {
      const [row] = await typo<{ role: string | null }[]>`
        SELECT current_setting('app.user_role', true) AS role`
      expect(row!.role).toBeNull()
    } finally {
      await typo.end({ timeout: 5 })
    }
  })
})
