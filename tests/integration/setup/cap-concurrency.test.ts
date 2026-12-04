// @vitest-environment node
import { randomUUID } from 'node:crypto'
import { describe, it, expect, beforeAll, afterAll, afterEach } from 'vitest'
import { startTestDb, stopTestDb, type TestDb } from '../helpers/db'
import * as schema from '../../../drizzle/schema'
import { locateOrCreateInstance } from '../../../server/auth/emit-provision'
import { locateOrCreateProvisionalInstance } from '../../../server/auth/enroll-provision'

let t: TestDb
let regionId: string
let ouId: string

beforeAll(async () => {
  t = await startTestDb()
  process.env.DATABASE_URL = t.url
  process.env.NUXT_SESSION_SECRET = 'cap-conc-test-padded-to-thirty-two-chars!'
  process.env.NUXT_HMAC_SESSION_KEY = 'cap-conc-test-hmac-key-padded-well-beyond-32-chars'
  const [r] = await t.db.insert(schema.region).values({ code: 'cc', displayName: 'CC' }).returning()
  regionId = r!.id
  const [ou] = await t.db
    .insert(schema.orgUnit)
    .values({
      regionId,
      path: 'cc.svc',
      code: 'cc-svc',
      displayName: 'CC Svc',
      unitType: 'bu',
      isCostOwningUnit: true,
    })
    .returning()
  ouId = ou!.id
}, 90_000)

afterAll(async () => {
  await stopTestDb(t)
}, 30_000)

afterEach(async () => {
  delete process.env.MAX_LIVE_EMIT_INSTANCES
  delete process.env.MAX_LIVE_EMIT_INSTANCES_PER_TEAMMATE
  delete process.env.MAX_PROVISIONAL_INSTANCES
  delete process.env.MAX_PROVISIONAL_INSTANCES_PER_EMAIL
  await t.client`DELETE FROM instance_attestation`
})

async function freshTeammate() {
  const [tm] = await t.db
    .insert(schema.teammate)
    .values({
      entraOid: `cc-${randomUUID()}`,
      email: `cc-${randomUUID()}@example.com`,
      displayName: 'CC',
      role: 'developer',
      regionId,
      orgUnitId: ouId,
    })
    .returning()
  return {
    teammateId: tm!.id,
    principalOid: tm!.entraOid,
    email: tm!.email,
    regionId,
    orgUnitId: ouId,
  }
}

function liveConfirmed(): Promise<number> {
  return t.client<{ n: string }[]>`SELECT COUNT(*)::text AS n FROM instance_attestation
       WHERE identity_state = 'confirmed' AND ts_actual_end IS NULL AND ts_purged IS NULL`.then(
    (rows) => Number(rows[0]!.n),
  )
}

function liveProvisional(): Promise<number> {
  return t.client<{ n: string }[]>`SELECT COUNT(*)::text AS n FROM instance_attestation
       WHERE identity_state = 'provisional'`.then((rows) => Number(rows[0]!.n))
}

describe('global instance caps under concurrency', () => {
  it('the confirmed global cap holds when DISTINCT teammates race past it', async () => {
    process.env.MAX_LIVE_EMIT_INSTANCES = '3'
    process.env.MAX_LIVE_EMIT_INSTANCES_PER_TEAMMATE = '100'
    const teammates = await Promise.all([1, 2, 3, 4, 5, 6, 7, 8].map(() => freshTeammate()))

    const results = await Promise.all(
      teammates.map((tm) =>
        t.db.transaction((tx) => locateOrCreateInstance(tx, tm, undefined, 'claude-code')),
      ),
    )

    const created = results.filter((r) => !('capExceeded' in r)).length
    expect(created).toBe(3)
    expect(await liveConfirmed()).toBe(3)
  })

  it('the provisional global cap holds when DISTINCT emails race past it', async () => {
    process.env.MAX_PROVISIONAL_INSTANCES = '3'
    process.env.MAX_PROVISIONAL_INSTANCES_PER_EMAIL = '100'
    const emails = [1, 2, 3, 4, 5, 6, 7, 8].map(() => `race-${randomUUID()}@example.com`)

    const results = await Promise.all(
      emails.map((email) =>
        t.db.transaction((tx) => locateOrCreateProvisionalInstance(tx, email, `dev-${email}`)),
      ),
    )

    const created = results.filter((r) => !('capExceeded' in r)).length
    expect(created).toBe(3)
    expect(await liveProvisional()).toBe(3)
  })

  it('provisional enrolments do NOT consume the confirmed global cap', async () => {
    process.env.MAX_LIVE_EMIT_INSTANCES = '2'
    process.env.MAX_PROVISIONAL_INSTANCES = '100'
    process.env.MAX_PROVISIONAL_INSTANCES_PER_EMAIL = '100'

    for (let i = 0; i < 5; i++) {
      const res = await t.db.transaction((tx) =>
        locateOrCreateProvisionalInstance(tx, `flood-${i}@example.com`, `dev-flood-${i}`),
      )
      expect('capExceeded' in res).toBe(false)
    }
    expect(await liveProvisional()).toBe(5)

    const tm = await freshTeammate()
    process.env.MAX_LIVE_EMIT_INSTANCES_PER_TEAMMATE = '100'
    for (let i = 0; i < 2; i++) {
      const res = await t.db.transaction((tx) =>
        locateOrCreateInstance(tx, tm, undefined, 'claude-code'),
      )
      expect('capExceeded' in res).toBe(false)
    }
    expect(await liveConfirmed()).toBe(2)

    const overflow = await t.db.transaction((tx) =>
      locateOrCreateInstance(tx, tm, undefined, 'claude-code'),
    )
    expect('capExceeded' in overflow).toBe(true)
  })

  it('the two cap domains do not block each other', async () => {
    //
    process.env.MAX_LIVE_EMIT_INSTANCES = '50'
    process.env.MAX_LIVE_EMIT_INSTANCES_PER_TEAMMATE = '50'
    process.env.MAX_PROVISIONAL_INSTANCES = '50'
    process.env.MAX_PROVISIONAL_INSTANCES_PER_EMAIL = '50'
    const tm = await freshTeammate()

    let release!: () => void
    const released = new Promise<void>((resolve) => {
      release = resolve
    })
    const holder = t.client.begin(async (tx) => {
      await tx`SELECT pg_advisory_xact_lock(3::int, 1::int)`
      await released
    })
    await new Promise((r) => setTimeout(r, 100))

    try {
      const contender = t.db.transaction((tx) =>
        locateOrCreateInstance(tx, tm, undefined, 'claude-code'),
      )
      const outcome = await Promise.race([
        contender.then(() => 'completed' as const),
        new Promise<'blocked'>((r) => setTimeout(() => r('blocked'), 3000)),
      ])
      expect(
        outcome,
        'the confirmed domain blocked behind the provisional lock: the two domains are sharing one key',
      ).toBe('completed')
      expect(await liveConfirmed()).toBe(1)
    } finally {
      release()
      await holder
    }

    let release2!: () => void
    const released2 = new Promise<void>((resolve) => {
      release2 = resolve
    })
    const holder2 = t.client.begin(async (tx) => {
      await tx`SELECT pg_advisory_xact_lock(3::int, 0::int)`
      await released2
    })
    await new Promise((r) => setTimeout(r, 100))
    const contender2 = t.db.transaction((tx) =>
      locateOrCreateInstance(tx, tm, undefined, 'claude-code'),
    )
    try {
      const blocked = await Promise.race([
        contender2.then(() => 'completed' as const),
        new Promise<'blocked'>((r) => setTimeout(() => r('blocked'), 1500)),
      ])
      expect(
        blocked,
        'the confirmed domain did NOT wait for its own lock: the create path is not taking it',
      ).toBe('blocked')
    } finally {
      release2()
      await holder2
      await contender2.catch(() => undefined)
    }
  })
})
