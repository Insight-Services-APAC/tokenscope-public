// @vitest-environment node
import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest'
import { startTestDb, stopTestDb, type TestDb } from '../helpers/db'
import * as schema from '../../../drizzle/schema'
import { replaceCopilotSeatRoster, type RosterSeat } from '../../../server/reconciliation/copilot-seat-roster'
import { unusedSeats } from '../../../server/governance/unused-seats'
import { runCopilotBillWriter } from '../../../server/workers/copilot-bill'
import type { GithubSeat } from '../../../server/reconciliation/adapters/github-client'

let t: TestDb
const ENT = 'seat-roster-ent'
const NOW = new Date('2026-11-25T00:00:00.000Z')
const TM_ID = '9a1e0000-0000-4000-8000-000000000a01'
const iso = (daysAgo: number) => new Date(NOW.getTime() - daysAgo * 86_400_000).toISOString()

function rs(login: string, lastActivityAt: string | null, createdAt: string | null, teammateId: string | null = null): RosterSeat {
  return { login, licenseOrg: 'acme', teammateId, lastActivityAt, createdAt }
}

async function rosterLogins(): Promise<string[]> {
  const rows = await t.client<{ github_login: string }[]>`SELECT github_login FROM copilot_seat_roster ORDER BY github_login`
  return rows.map((r) => r.github_login)
}

beforeAll(async () => {
  t = await startTestDb()
  const [r] = await t.db.insert(schema.region).values({ code: 'sr', displayName: 'SR' }).returning()
  const [ou] = await t.db
    .insert(schema.orgUnit)
    .values({ regionId: r!.id, path: 'sr', code: 'sr-bu', displayName: 'BU', unitType: 'bu', isCostOwningUnit: true })
    .returning()
  await t.db.insert(schema.teammate).values({
    id: TM_ID,
    entraOid: 'oid-seat-roster',
    email: 'seat.person@example.com',
    displayName: 'Seat Person',
    regionId: r!.id,
    orgUnitId: ou!.id,
  })
  await t.client`
    INSERT INTO provider_enterprise (provider, external_id, display_name, reconciliation_mode, credential_secret_name, flat_seat_price_usd)
    VALUES ('github', ${ENT}, 'Seat Ent', 'reconciled', 'seat-secret', 39)`
}, 180_000)

afterAll(async () => {
  if (t) await stopTestDb(t)
}, 30_000)

beforeEach(async () => {
  await t.client`DELETE FROM copilot_seat_roster`
})

describe('replaceCopilotSeatRoster', () => {
  it('upserts by login and removes seats that left the roster, in one call', async () => {
    await replaceCopilotSeatRoster(t.db, {
      enterpriseSlug: ENT,
      seenAt: NOW,
      seats: [rs('alice', iso(1), iso(100)), rs('bob', null, iso(5)), rs('carol', null, null)],
    })
    expect(await rosterLogins()).toEqual(['alice', 'bob', 'carol'])

    const res = await replaceCopilotSeatRoster(t.db, {
      enterpriseSlug: ENT,
      seenAt: NOW,
      seats: [rs('Alice', iso(0), iso(100)), rs('dave', iso(2), iso(9))],
    })
    expect(res).toEqual({ upserted: 2, removed: 2 })
    expect(await rosterLogins()).toEqual(['Alice', 'dave'])
    const [a] = await t.client<{ last_activity_at: Date | string }[]>`SELECT last_activity_at FROM copilot_seat_roster WHERE lower(github_login) = 'alice'`
    expect(new Date(a!.last_activity_at).toISOString()).toBe(iso(0))
  })

  it('returns null and writes nothing for an enterprise that is not registered', async () => {
    const res = await replaceCopilotSeatRoster(t.db, { enterpriseSlug: 'no-such-ent', seenAt: NOW, seats: [rs('x', null, null)] })
    expect(res).toBeNull()
    expect(await rosterLogins()).toEqual([])
  })
})

describe('unusedSeats', () => {
  it('lists unused and age-unknown seats apart, with the person and the plan price', async () => {
    await replaceCopilotSeatRoster(t.db, {
      enterpriseSlug: ENT,
      seenAt: NOW,
      seats: [
        rs('active-now', iso(1), iso(200)),
        rs('edge-active', iso(30), iso(200)),
        rs('stale', iso(31), iso(200), TM_ID),
        rs('never-old', null, iso(60)),
        rs('never-new', null, iso(10)),
        rs('no-dates', null, null),
      ],
    })
    const res = await unusedSeats(t.db, { now: NOW, windowDays: 30 })
    expect(res.seatsTotal).toBe(6)
    expect(res.unused.map((s) => s.githubLogin).sort()).toEqual(['never-old', 'stale'])
    expect(res.unusedCount).toBe(2)
    expect(res.unusedMonthlyCostUsd).toBe(78)
    expect(res.ageUnknown.map((s) => s.githubLogin)).toEqual(['no-dates'])
    expect(res.ageUnknownCount).toBe(1)
    const stale = res.unused.find((s) => s.githubLogin === 'stale')!
    expect(stale).toMatchObject({ person: 'Seat Person', teammateId: TM_ID, monthlyCostUsd: 39, lastActivityAt: iso(31) })
    expect(res.unused.find((s) => s.githubLogin === 'never-old')!.person).toBe('never-old')
  })
})

describe('unusedSeats: an unpriced seat is unknown, never $0 (issue 849)', () => {
  it('reports the monthly cost as null while any unused seat has no price, and as a number once priced', async () => {
    await replaceCopilotSeatRoster(t.db, {
      enterpriseSlug: ENT,
      seenAt: NOW,
      seats: [rs('stale-a', iso(40), iso(200)), rs('stale-b', null, iso(90)), rs('fresh', iso(1), iso(200))],
    })
    await t.client`UPDATE provider_enterprise SET flat_seat_price_usd = NULL WHERE external_id = ${ENT}`
    try {
      const res = await unusedSeats(t.db, { now: NOW, windowDays: 30 })
      expect(res.unusedCount).toBe(2)
      expect(res.unusedMonthlyCostUsd).toBeNull()
      expect(res.unused.every((s) => s.monthlyCostUsd === null)).toBe(true)
    } finally {
      await t.client`UPDATE provider_enterprise SET flat_seat_price_usd = 39 WHERE external_id = ${ENT}`
    }
    expect((await unusedSeats(t.db, { now: NOW, windowDays: 30 })).unusedMonthlyCostUsd).toBe(78)
  })

  it('is $0 only when nothing is unused: the same unpriced roster is null with one idle seat and $0 with none', async () => {
    await t.client`UPDATE provider_enterprise SET flat_seat_price_usd = NULL WHERE external_id = ${ENT}`
    try {
      await replaceCopilotSeatRoster(t.db, { enterpriseSlug: ENT, seenAt: NOW, seats: [rs('stale', iso(40), iso(200)), rs('fresh', iso(1), iso(200))] })
      expect((await unusedSeats(t.db, { now: NOW, windowDays: 30 })).unusedMonthlyCostUsd).toBeNull()
      await replaceCopilotSeatRoster(t.db, { enterpriseSlug: ENT, seenAt: NOW, seats: [rs('fresh', iso(1), iso(200))] })
      expect((await unusedSeats(t.db, { now: NOW, windowDays: 30 })).unusedMonthlyCostUsd).toBe(0)
    } finally {
      await t.client`UPDATE provider_enterprise SET flat_seat_price_usd = 39 WHERE external_id = ${ENT}`
    }
  })
})

describe('copilot-bill writes the roster snapshot', () => {
  const seat = (login: string, last: string | null, created: string | null): GithubSeat =>
    ({ assignee: { login }, organization: { login: 'acme' }, last_activity_at: last, created_at: created }) as unknown as GithubSeat
  const client = (seats: GithubSeat[], rosterIncomplete = false, reportedEmpty = false) => ({
    listSeatsWithDiagnostics: async () => ({ seats, pagesCapped: false, shortPageBreak: true, rosterIncomplete, reportedEmpty }),
  })
  const run = (c: ReturnType<typeof client>) =>
    runCopilotBillWriter(t.db, {
      enterpriseSlug: ENT,
      credential: { secretName: 's', value: 'pat', level: 'enterprise', kind: 'github-pat' },
      now: NOW,
      flatSeatPriceUsd: 39,
      clientOverride: c,
    })

  it('stores a complete roster and leaves it alone after an incomplete pull', async () => {
    await run(client([seat('one', iso(3), iso(50)), seat('two', null, iso(40))]))
    expect(await rosterLogins()).toEqual(['one', 'two'])

    await run(client([seat('one', iso(3), iso(50))], true))
    expect(await rosterLogins()).toEqual(['one', 'two'])

    await run(client([seat('one', iso(3), iso(50))]))
    expect(await rosterLogins()).toEqual(['one'])
  })

  it('clears the roster when GitHub itself reports zero seats, and keeps it for an empty page it did not vouch for', async () => {
    await run(client([seat('one', iso(3), iso(50))]))
    expect(await rosterLogins()).toEqual(['one'])

    await run(client([]))
    expect(await rosterLogins()).toEqual(['one'])

    await run(client([], false, true))
    expect(await rosterLogins()).toEqual([])
  })
})
