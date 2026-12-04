// @vitest-environment node
import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import { startTestDb, stopTestDb, type TestDb } from '../helpers/db'
import {
  GraphHttpError,
  getDirectoryUserByMailOrUpnStrict,
  getDirectoryUserByOidStrict,
  getUserManager,
  type DirectoryRosterEntry,
  type DirectoryUser,
} from '../../../server/azure/directory'
import {
  loadDirectoryRoster,
  loadRosterState,
  refreshDirectoryRosterIfStale,
  rosterForRun,
  rosterFromEntries,
  rosterReadProgress,
  rosterRefreshError,
  shownAttemptReason,
} from '../../../server/reconciliation/directory-roster'
import { markCutByDeadline } from '../../../server/utils/resilient-fetch'
import { makePlacementStore, enqueueOwedBill } from '../../../server/reconciliation/placement-store'
import { startPlacementCycle } from '../../../server/reconciliation/placement-check-store'
import { runRegionReenrichment } from '../../../server/workers/region-reenrichment'
import { runPlacementSync } from '../../../server/workers/placement-sync'
import { runPlacementCheck } from '../../../server/workers/placement-check'

let t: TestDb
let regionA = ''
let regionB = ''
let unit1 = ''
let unit2 = ''

const OWNER_1 = 'ros-owner-1'
const OWNER_2 = 'ros-owner-2'

const entry = (
  oid: string,
  email: string,
  over: Partial<DirectoryUser> = {},
  manager: DirectoryRosterEntry['manager'] = null,
): DirectoryRosterEntry => ({
  user: {
    oid,
    email,
    mail: email,
    upn: email,
    displayName: `Person ${oid}`,
    department: null,
    jobTitle: null,
    companyName: null,
    country: null,
    officeLocation: null,
    state: null,
    costCenter: null,
    division: null,
    ...over,
  },
  guest: false,
  manager,
  skuIds: [],
})
const under = (ownerOid: string): DirectoryRosterEntry['manager'] => ({ oid: ownerOid, email: `${ownerOid}@example.com`, name: null })
const owners = [entry(OWNER_1, `${OWNER_1}@example.com`), entry(OWNER_2, `${OWNER_2}@example.com`)]

const setRoster = (entries: DirectoryRosterEntry[]) =>
  refreshDirectoryRosterIfStale(t.db, {
    list: async () => ({ entries, pages: 1 }),
    refreshAfterHours: -1,
    retryAfterMinutes: 0,
    minShareOfPrevious: 0,
  })

const rosterOids = async (): Promise<string[]> =>
  (await t.client<{ oid: string }[]>`SELECT oid FROM directory_roster ORDER BY oid`).map((r) => r.oid)

const homeOf = async (teammateId: string) => {
  const [row] = await t.client<
    { unit: string; region: string; via: string | null; owner: string | null; metadata: string | null; synced: string | null }[]
  >`
    SELECT tm.org_unit_id::text AS unit, tm.region_id::text AS region, tm.metadata->>'placedVia' AS via,
           tm.metadata->>'placedOwnerOid' AS owner,
           -- Whole, with its instants: equal before and after = neither the
           -- provenance nor the directory snapshot was written again.
           tm.metadata::text AS metadata, tm.last_sync_at::text AS synced
      FROM teammate tm WHERE tm.id = ${teammateId}::uuid`
  return row!
}

beforeAll(async () => {
  t = await startTestDb()
  const region = async (code: string): Promise<string> => {
    const [row] = await t.client<{ id: string }[]>`
      INSERT INTO region (code, display_name) VALUES (${code}, ${code}) RETURNING id::text AS id`
    return row!.id
  }
  regionA = await region('ros-a')
  regionB = await region('ros-b')
  const unit = async (code: string, costCentre: string): Promise<string> => {
    const [row] = await t.client<{ id: string }[]>`
      INSERT INTO org_unit (region_id, path, code, display_name, unit_type, is_cost_owning_unit, cost_centre_code)
      VALUES (${regionA}::uuid, ${code.replace(/-/g, '_')}::ltree, ${code}, ${code}, 'practice', true, ${costCentre})
      RETURNING id::text AS id`
    return row!.id
  }
  unit1 = await unit('ros-unit-1', 'CC-ROS-1')
  unit2 = await unit('ros-unit-2', 'CC-ROS-2')
  for (const [oid, unitId] of [
    [OWNER_1, unit1],
    [OWNER_2, unit2],
  ] as const) {
    const [owner] = await t.client<{ id: string }[]>`
      INSERT INTO teammate (entra_oid, email, display_name, region_id, org_unit_id, role, is_active, signed_in_at)
      VALUES (${oid}, ${`${oid}@example.com`}, ${oid}, ${regionA}::uuid, ${unitId}::uuid, 'developer', true, now())
      RETURNING id::text AS id`
    await t.client`INSERT INTO cou_owner (org_unit_id, teammate_id) VALUES (${unitId}::uuid, ${owner!.id}::uuid)`
  }
  await t.client`
    INSERT INTO directory_region_rule (attribute, match_mode, match_value, match_value_raw, region_id)
    VALUES ('department', 'exact', 'ros dept a', 'Ros Dept A', ${regionA}::uuid),
           ('department', 'exact', 'ros dept b', 'Ros Dept B', ${regionB}::uuid)`
}, 180_000)

afterAll(async () => {
  if (t) await stopTestDb(t)
}, 30_000)

describe('the roster is replaced only by a read that completed', () => {
  it('a completed read fills the roster and says when; a young roster is not read again', async () => {
    expect(await loadDirectoryRoster(t.db)).toBeNull()
    expect(await setRoster([...owners, entry('ros-x', 'ros-x@example.com')])).toEqual({ status: 'read', users: 3, pages: 1, elapsedMs: expect.any(Number) })
    expect(await rosterOids()).toEqual([OWNER_1, OWNER_2, 'ros-x'])
    const state = await loadRosterState(t.db)
    expect(state.readAt).not.toBeNull()
    expect(state).toMatchObject({ users: 3, pages: 1, attemptError: null })

    let asked = 0
    const again = await refreshDirectoryRosterIfStale(t.db, {
      list: async () => {
        asked += 1
        return { entries: [], pages: 1 }
      },
    })
    expect(again).toEqual({ status: 'fresh' })
    expect(asked).toBe(0)
  })

  it('a throttle or an outage keeps yesterday\'s roster, and records the failed attempt', async () => {
    const before = await loadRosterState(t.db)
    for (const status of [429, 503]) {
      const outcome = await refreshDirectoryRosterIfStale(t.db, {
        list: async () => {
          throw new GraphHttpError(status, '/users')
        },
        refreshAfterHours: -1,
        retryAfterMinutes: 0,
      })
      expect(outcome.status).toBe('failed')
      expect(outcome).toMatchObject({ error: expect.stringContaining(String(status)) })
      expect(await rosterOids()).toEqual([OWNER_1, OWNER_2, 'ros-x'])
      const state = await loadRosterState(t.db)
      expect(state.readAt?.getTime()).toBe(before.readAt?.getTime())
      expect(state.attemptError).toContain(String(status))
      expect(state.attemptedAt!.getTime()).toBeGreaterThanOrEqual(before.readAt!.getTime())
    }
    const roster = await loadDirectoryRoster(t.db)
    expect(roster?.users).toBe(3)
    expect(roster?.byEmail('ros-x@example.com')?.oid).toBe('ros-x')
  })

  it('after a failed attempt none is made for two hours, so a failing directory costs one bounded try', async () => {
    let asked = 0
    const list = async () => {
      asked += 1
      return { entries: [...owners], pages: 1 }
    }
    const backing = await refreshDirectoryRosterIfStale(t.db, { list, refreshAfterHours: -1 })
    expect(backing).toMatchObject({ status: 'backing-off', error: expect.stringMatching(/\S/) })
    expect(rosterRefreshError(backing)).toBe((backing as { error: string }).error)
    expect(asked).toBe(0)
    const later = () => Date.now() + 121 * 60_000
    const tried = await refreshDirectoryRosterIfStale(t.db, { list, refreshAfterHours: -1, now: later, minShareOfPrevious: 0 })
    expect(tried.status).toBe('read')
    expect(asked).toBe(1)
    await setRoster([...owners, entry('ros-x', 'ros-x@example.com')])
  })

  it('a read that returns nobody is a failed read, not an empty directory', async () => {
    const outcome = await setRoster([])
    expect(outcome.status).toBe('failed')
    expect(await rosterOids()).toEqual([OWNER_1, OWNER_2, 'ros-x'])
  })

  it('a read that names a person twice, or is much smaller than the roster, does not replace it', async () => {
    const twice = await setRoster([...owners, entry('ros-x', 'ros-x@example.com'), entry('ros-x', 'ros-x@example.com')])
    expect(twice).toMatchObject({ status: 'failed', error: expect.stringContaining('more than once') })
    const ten = [...owners, ...Array.from({ length: 8 }, (_, i) => entry(`ros-ten-${i}`, `ros-ten-${i}@example.com`))]
    expect((await setRoster(ten)).status).toBe('read')
    const short = await refreshDirectoryRosterIfStale(t.db, {
      list: async () => ({ entries: ten.slice(0, 7), pages: 1 }),
      refreshAfterHours: -1,
      retryAfterMinutes: 0,
    })
    expect(short).toMatchObject({ status: 'failed', error: expect.stringContaining('7 users') })
    expect(await rosterOids()).toHaveLength(10)
    const nine = await refreshDirectoryRosterIfStale(t.db, {
      list: async () => ({ entries: ten.slice(0, 9), pages: 1 }),
      refreshAfterHours: -1,
      retryAfterMinutes: 0,
    })
    expect(nine.status).toBe('read')
    await setRoster([...owners, entry('ros-x', 'ros-x@example.com')])
    expect(await rosterOids()).toEqual([OWNER_1, OWNER_2, 'ros-x'])
  })

  it('the next completed read replaces the roster as a whole and clears the failed attempt', async () => {
    expect((await setRoster([...owners, entry('ros-y', 'ros-y@example.com')])).status).toBe('read')
    expect(await rosterOids()).toEqual([OWNER_1, OWNER_2, 'ros-y'])
    expect((await loadRosterState(t.db)).attemptError).toBeNull()
  })

  it('a roster three days old is not used: the lanes look people up one at a time', async () => {
    const later = () => Date.now() + 73 * 3_600_000
    expect(await loadDirectoryRoster(t.db, { now: later })).toBeNull()
    expect((await rosterForRun(t.db, { now: later })).source).toBe('per-person')
    expect((await rosterForRun(t.db)).source).toBe('roster')
  })
})

describe('a large directory is read over several runs (issue 705)', () => {
  const people = (from: number, n: number) =>
    Array.from({ length: n }, (_, i) => entry(`ros-p-${from + i}`, `ros-p-${from + i}@example.com`))
  const guards = { refreshAfterHours: -1, retryAfterMinutes: 0, minShareOfPrevious: 0 } as const
  type ListArgs = { resumeFrom?: string; pageSize?: number }
  const pendingOids = async (): Promise<string[]> =>
    (await t.client<{ oid: string }[]>`SELECT oid FROM directory_roster_pending ORDER BY oid`).map((r) => r.oid)
  const timeout = () => new DOMException('The operation timed out.', 'TimeoutError')

  it('licences carry through the read in progress into the roster (#708)', async () => {
    const SKU = '639dec6b-bb19-468b-871c-c5c441c4b0cb'
    const held = { ...entry('ros-lic-1', 'ros-lic-1@example.com'), skuIds: [SKU] }
    const none = entry('ros-lic-2', 'ros-lic-2@example.com')
    const first = await refreshDirectoryRosterIfStale(t.db, {
      ...guards,
      list: async () => ({ entries: [...owners, held], pages: 1, nextLink: 'https://graph.example.test/v1.0/users?$skiptoken=3' }),
    })
    expect(first).toMatchObject({ status: 'paging' })
    expect(await t.client`SELECT assigned_sku_ids FROM directory_roster_pending WHERE oid = 'ros-lic-1'`).toEqual([{ assigned_sku_ids: [SKU] }])
    const second = await refreshDirectoryRosterIfStale(t.db, { ...guards, list: async () => ({ entries: [none], pages: 1 }) })
    expect(second).toMatchObject({ status: 'read' })
    const rows = await t.client<{ oid: string; assigned_sku_ids: string[] | null }[]>`
      SELECT oid, assigned_sku_ids FROM directory_roster WHERE oid LIKE 'ros-lic-%' ORDER BY oid`
    expect(rows).toEqual([
      { oid: 'ros-lic-1', assigned_sku_ids: [SKU] },
      { oid: 'ros-lic-2', assigned_sku_ids: [] },
    ])
    expect((await setRoster([...owners, entry('ros-y', 'ros-y@example.com')])).status).toBe('read')
  })

  it('a read that runs out of time keeps its place, and the next run finishes it and replaces the roster', async () => {
    const seen: ListArgs[] = []
    const first = await refreshDirectoryRosterIfStale(t.db, {
      ...guards,
      list: async (_call, read) => {
        seen.push({ resumeFrom: read.resumeFrom, pageSize: read.pageSize })
        return { entries: [...owners, ...people(0, 2)], pages: 2, nextLink: 'https://graph.example.test/v1.0/users?$skiptoken=3' }
      },
    })
    expect(first).toMatchObject({ status: 'paging', pages: 2, users: 4 })
    expect(seen).toEqual([{ resumeFrom: undefined, pageSize: 999 }])
    expect(await rosterOids()).toEqual([OWNER_1, OWNER_2, 'ros-y'])
    expect(await pendingOids()).toHaveLength(4)
    expect((await loadRosterState(t.db)).pending).toMatchObject({ pages: 2, users: 4 })
    expect(rosterReadProgress(first)).toMatch(/^Read in progress: 2 pages, 4 users, \d+ s so far\./)

    const second = await refreshDirectoryRosterIfStale(t.db, {
      ...guards,
      list: async (_call, read) => {
        seen.push({ resumeFrom: read.resumeFrom, pageSize: read.pageSize })
        return { entries: people(2, 3), pages: 1 }
      },
    })
    expect(seen[1]!.resumeFrom).toBe('https://graph.example.test/v1.0/users?$skiptoken=3')
    expect(second).toMatchObject({ status: 'read', pages: 3, users: 7 })
    expect(await rosterOids()).toEqual([OWNER_1, OWNER_2, ...people(0, 5).map((e) => e.user.oid)].sort())
    expect(await pendingOids()).toEqual([])
    const state = await loadRosterState(t.db)
    expect(state).toMatchObject({ users: 7, pages: 3, attemptError: null, pending: null })
  })

  it('the same person on two runs of one read means the pages shifted: the read starts again', async () => {
    const before = await rosterOids()
    await refreshDirectoryRosterIfStale(t.db, {
      ...guards,
      list: async () => ({ entries: [...owners], pages: 1, nextLink: 'https://graph.example.test/v1.0/users?$skiptoken=2' }),
    })
    const twice = await refreshDirectoryRosterIfStale(t.db, {
      ...guards,
      list: async () => ({ entries: [owners[0]!], pages: 1 }),
    })
    expect(twice).toMatchObject({ status: 'failed', error: expect.stringContaining('more than once') })
    expect(await rosterOids()).toEqual(before)
    expect(await pendingOids()).toEqual([])
    expect((await loadRosterState(t.db)).pending).toBeNull()
  })

  it('a throttle part-way keeps the read in progress, and the next attempt continues it', async () => {
    const link = 'https://graph.example.test/v1.0/users?$skiptoken=2'
    await refreshDirectoryRosterIfStale(t.db, { ...guards, list: async () => ({ entries: [...owners], pages: 1, nextLink: link }) })
    const throttled = await refreshDirectoryRosterIfStale(t.db, {
      ...guards,
      list: async (_call, read) => {
        read.progress!.pages = 1
        read.progress!.users = 5
        throw new GraphHttpError(429, '/users')
      },
    })
    expect(throttled).toMatchObject({ status: 'failed', progress: { pages: 2, users: 7 } })
    expect((throttled as { error: string }).error).toMatch(/\(429\).* Read so far: 2 pages, 7 users, \d+ s\.$/)
    expect((await loadRosterState(t.db)).pending).toMatchObject({ nextLink: link, pages: 1, users: 2 })
    let resumed: string | undefined
    const done = await refreshDirectoryRosterIfStale(t.db, {
      ...guards,
      list: async (_call, read) => {
        resumed = read.resumeFrom
        return { entries: [entry('ros-y', 'ros-y@example.com')], pages: 1 }
      },
    })
    expect(resumed).toBe(link)
    expect(done).toMatchObject({ status: 'read', users: 3, pages: 2 })
    expect(await rosterOids()).toEqual([OWNER_1, OWNER_2, 'ros-y'])
  })

  it('a page that times out with time left: the read starts again with pages half the size', async () => {
    await refreshDirectoryRosterIfStale(t.db, {
      ...guards,
      list: async () => ({ entries: [...owners], pages: 1, nextLink: 'https://graph.example.test/v1.0/users?$skiptoken=2' }),
    })
    const slow = await refreshDirectoryRosterIfStale(t.db, {
      ...guards,
      list: async () => {
        throw timeout()
      },
    })
    expect(slow).toMatchObject({ status: 'failed', limit: 'page-timeout' })
    const error = (slow as { error: string }).error
    expect(error).toContain('(page-timeout)')
    expect(error).toContain('499 people a page')
    expect(shownAttemptReason(error)).toBe(error)
    const state = await loadRosterState(t.db)
    expect(state.pageSize).toBe(499)
    expect(state.pending).toBeNull()
    expect(await pendingOids()).toEqual([])
    let args: ListArgs = {}
    await refreshDirectoryRosterIfStale(t.db, {
      ...guards,
      list: async (_call, read) => {
        args = { resumeFrom: read.resumeFrom, pageSize: read.pageSize }
        return { entries: [...owners, entry('ros-y', 'ros-y@example.com')], pages: 1 }
      },
    })
    expect(args).toEqual({ resumeFrom: undefined, pageSize: 499 })
    await t.client`UPDATE directory_roster_read SET page_size = 999`
  })

  it('no page within the read\'s own time is the read budget, and says so', async () => {
    const outcome = await refreshDirectoryRosterIfStale(t.db, {
      ...guards,
      readBudgetMs: 50,
      list: async (call) => {
        await new Promise((r) => setTimeout(r, Math.max(0, call.deadline! - Date.now()) + 10))
        const err = timeout()
        markCutByDeadline(err)
        throw err
      },
    })
    expect(outcome).toMatchObject({ status: 'failed', limit: 'read-budget' })
    expect((outcome as { error: string }).error).toContain('(read-budget)')
    expect((await loadRosterState(t.db)).pageSize).toBe(999)
  })

  it('a read the caller cancelled is no limit: its place is kept and the page size stays', async () => {
    const link = 'https://graph.example.test/v1.0/users?$skiptoken=2'
    await refreshDirectoryRosterIfStale(t.db, { ...guards, list: async () => ({ entries: [...owners], pages: 1, nextLink: link }) })
    const outcome = await refreshDirectoryRosterIfStale(t.db, {
      ...guards,
      call: { signal: AbortSignal.abort(timeout()) },
      list: async (call) => {
        throw call.signal!.reason
      },
    })
    expect(outcome.status).toBe('failed')
    expect(outcome).not.toHaveProperty('limit')
    const state = await loadRosterState(t.db)
    expect(state.pageSize).toBe(999)
    expect(state.pending).toMatchObject({ nextLink: link })
    await t.client`DELETE FROM directory_roster_pending`
    await t.client`UPDATE directory_roster_read SET pending_next_link = NULL, pending_started_at = NULL, pending_pages = 0, pending_users = 0, pending_ms = 0`
  })

  it('one reader at a time: a run finds another reading and leaves it alone', async () => {
    await t.client`UPDATE directory_roster_read SET reading_until = now() + interval '1 minute'`
    let asked = 0
    const outcome = await refreshDirectoryRosterIfStale(t.db, {
      ...guards,
      list: async () => {
        asked += 1
        return { entries: [...owners], pages: 1 }
      },
    })
    expect(outcome).toEqual({ status: 'busy' })
    expect(asked).toBe(0)
    await t.client`UPDATE directory_roster_read SET reading_until = now() - interval '1 second'`
    expect((await setRoster([...owners, entry('ros-y', 'ros-y@example.com')])).status).toBe('read')
    expect((await t.client<{ r: string | null }[]>`SELECT reading_until::text AS r FROM directory_roster_read`)[0]!.r).toBeNull()
  })

  it('a run whose claim was taken over writes nothing over the run that took it (review, 20 Nov)', async () => {
    const link = 'https://graph.example.test/v1.0/users?$skiptoken=2'
    await refreshDirectoryRosterIfStale(t.db, { ...guards, list: async () => ({ entries: [...owners], pages: 1, nextLink: link }) })
    const stateBefore = await loadRosterState(t.db)
    const outcome = await refreshDirectoryRosterIfStale(t.db, {
      ...guards,
      list: async () => {
        await t.client`UPDATE directory_roster_read SET reading_by = gen_random_uuid(), reading_until = now() + interval '1 minute'`
        return { entries: [entry('ros-y', 'ros-y@example.com')], pages: 1 }
      },
    })
    expect(outcome).toEqual({ status: 'busy' })
    expect(await pendingOids()).toEqual([OWNER_1, OWNER_2])
    const state = await loadRosterState(t.db)
    expect(state.pending).toEqual(stateBefore.pending)
    expect(state.readAt?.getTime()).toBe(stateBefore.readAt?.getTime())
    expect(state.attemptError).toBe(stateBefore.attemptError)
    const [held] = await t.client<{ by: string | null }[]>`SELECT reading_by::text AS by FROM directory_roster_read`
    expect(held!.by).not.toBeNull()
    await t.client`UPDATE directory_roster_read SET reading_by = NULL, reading_until = NULL`
  })

  it('a link the directory no longer serves starts the read again', async () => {
    expect((await loadRosterState(t.db)).pending).not.toBeNull()
    const refused = await refreshDirectoryRosterIfStale(t.db, {
      ...guards,
      list: async () => {
        throw new GraphHttpError(400, '/users')
      },
    })
    expect(refused.status).toBe('failed')
    expect((await loadRosterState(t.db)).pending).toBeNull()
    expect(await pendingOids()).toEqual([])
  })

  it('a read in progress too old to finish is started again', async () => {
    await refreshDirectoryRosterIfStale(t.db, {
      ...guards,
      list: async () => ({ entries: [OWNER_1].map((o) => owners.find((e) => e.user.oid === o)!), pages: 1, nextLink: 'https://graph.example.test/v1.0/users?$skiptoken=2' }),
    })
    let resumed: string | undefined = 'unset'
    const outcome = await refreshDirectoryRosterIfStale(t.db, {
      ...guards,
      pendingMaxHours: 0,
      now: () => Date.now() + 1_000,
      list: async (_call, read) => {
        resumed = read.resumeFrom
        return { entries: [...owners, entry('ros-y', 'ros-y@example.com')], pages: 1 }
      },
    })
    expect(resumed).toBeUndefined()
    expect(outcome).toMatchObject({ status: 'read', users: 3, pages: 1 })
    expect(await rosterOids()).toEqual([OWNER_1, OWNER_2, 'ros-y'])
  })
})

describe('region-reenrichment from the roster', () => {
  it('re-homes a person when their manager changes, and rewrites nothing of theirs when nothing changed', async () => {
    const store = makePlacementStore(t.db)
    const who = await store.createBillTeammate({
      email: 'ros-moves@example.com',
      displayName: null,
      orgUnitId: await store.unplacedOrgUnitId(),
    })
    const person = (managerOid: string) => entry('ros-moves', 'ros-moves@example.com', { department: 'Somewhere' }, under(managerOid))

    await setRoster([...owners, person(OWNER_1)])
    const first = await runRegionReenrichment(t.db)
    expect(first).toMatchObject({ directory: 'roster', rosterRefresh: 'fresh', errors: 0 })
    expect(first.rehomed).toBe(1)
    expect(await homeOf(who)).toMatchObject({ unit: unit1, via: 'manager-chain', owner: OWNER_1 })

    const settled = await homeOf(who)
    const second = await runRegionReenrichment(t.db)
    expect(second).toMatchObject({ rehomed: 0, errors: 0, casRefused: 0 })
    expect(second.unchanged).toBeGreaterThanOrEqual(1)
    const after = await homeOf(who)
    expect(after).toMatchObject({ unit: settled.unit, metadata: settled.metadata })
    expect(Date.parse(after.synced!)).toBeGreaterThan(Date.parse(settled.synced!))

    await setRoster([...owners, person(OWNER_2)])
    const third = await runRegionReenrichment(t.db)
    expect(third.rehomed).toBe(1)
    expect(await homeOf(who)).toMatchObject({ unit: unit2, via: 'manager-chain', owner: OWNER_2 })

    const left = await homeOf(who)
    await setRoster([...owners])
    const fourth = await runRegionReenrichment(t.db)
    expect(fourth).toMatchObject({ rehomed: 0, errors: 0 })
    expect(fourth.unresolved).toBeGreaterThanOrEqual(1)
    expect(await homeOf(who)).toMatchObject({ unit: unit2, metadata: left.metadata })
  })

  it('re-homes a person when their department changes', async () => {
    const store = makePlacementStore(t.db)
    const who = await store.createBillTeammate({
      email: 'ros-dept@example.com',
      displayName: null,
      orgUnitId: await store.unplacedOrgUnitId(),
    })
    await setRoster([...owners, entry('ros-dept', 'ros-dept@example.com', { department: 'Ros Dept A' })])
    await runRegionReenrichment(t.db)
    expect((await homeOf(who)).region).toBe(regionA)

    await setRoster([...owners, entry('ros-dept', 'ros-dept@example.com', { department: 'Ros Dept B' })])
    const moved = await runRegionReenrichment(t.db)
    expect(moved.rehomed).toBeGreaterThanOrEqual(1)
    expect((await homeOf(who)).region).toBe(regionB)
    const [snap] = await t.client<{ department: string }[]>`
      SELECT metadata->'directory'->>'department' AS department FROM teammate WHERE id = ${who}::uuid`
    expect(snap!.department).toBe('Ros Dept B')
  })
})

describe('placement-sync from the roster: everyone new, in bulk', () => {
  const kinds = (prefix: string): DirectoryRosterEntry[] => [
    entry(`${prefix}-chain`, `${prefix}-chain@example.com`, { displayName: 'Twin chain', department: 'Elsewhere', companyName: 'Co' }, under(OWNER_1)),
    entry(`${prefix}-cc`, `${prefix}-cc@example.com`, { displayName: 'Twin cost centre', costCenter: 'CC-ROS-2' }),
    entry(`${prefix}-rule`, `${prefix}-rule@example.com`, { displayName: 'Twin rule', department: 'Ros Dept B' }),
  ]
  const emailsOf = (prefix: string) => ['chain', 'cc', 'rule', 'miss'].map((k) => `${prefix}-${k}@example.com`)
  const owe = async (prefix: string): Promise<void> => {
    for (const email of emailsOf(prefix)) {
      for (const [date, costUsd] of [
        ['2026-06-01', 3],
        ['2026-06-02', 4.5],
      ] as const) {
        await enqueueOwedBill(t.db, {
          provider: 'anthropic',
          actualSource: 'anthropic-analytics-api:ros',
          email,
          tool: 'claude-code',
          date,
          costUsd,
        })
      }
    }
  }
  const written = async (email: string) => {
    const [tm] = await t.client<Record<string, unknown>[]>`
      SELECT tm.org_unit_id::text AS unit, tm.region_id::text AS region, tm.source, tm.provisional, tm.is_active,
             tm.display_name, (tm.signed_in_at IS NULL) AS never_signed_in, (tm.entra_oid LIKE 'bill:%') AS placeholder,
             tm.metadata #- '{placedAt}' #- '{directory,capturedAt}' AS metadata,
             (tm.metadata ? 'placedAt') AS has_placed_at
        FROM teammate tm WHERE lower(tm.email) = ${email}`
    const spend = await t.client<Record<string, unknown>[]>`
      SELECT a.date::text AS date, a.tool, a.cost_usd::text AS cost_usd, a.input_tokens::text AS input_tokens,
             a.output_tokens::text AS output_tokens, a.source, a.region_id::text AS region, a.org_unit_id::text AS unit,
             a.cost_owning_unit_id::text AS cost_unit, a.dimension_source, a.governance_key_status,
             a.chargeback_exempt, a.governance_verdict_source, a.raw_payload,
             (a.raw_payload IS NULL) AS payload_is_sql_null, jsonb_typeof(a.raw_payload) AS payload_type
        FROM actual_spend a JOIN teammate tm ON tm.id = a.teammate_id
       WHERE lower(tm.email) = ${email} ORDER BY a.date`
    const [queue] = await t.client<{ unplaced: number }[]>`
      SELECT COUNT(*)::int AS unplaced FROM pending_placement WHERE lower(identity_email) = ${email} AND placed_at IS NULL`
    return { teammate: tm, spend: [...spend], unplaced: queue!.unplaced }
  }

  it('creates and bills new people in bulk, with the rows the one-at-a-time path writes', async () => {
    const entries = [...owners, ...kinds('ros-p'), ...kinds('ros-b')]
    await setRoster(entries)
    const roster = rosterFromEntries(entries, new Date())

    await owe('ros-p')
    const one = await runPlacementSync(t.db, {
      lookupDirectory: (email) => Promise.resolve(roster.byEmail(email)),
      getManager: roster.getManager,
    })
    expect(one).toMatchObject({ directory: 'injected', provisioned: 4, bulkCreated: 0, errors: 0 })

    await owe('ros-b')
    const bulk = await runPlacementSync(t.db)
    expect(bulk).toMatchObject({
      directory: 'roster',
      rosterRefresh: 'fresh',
      emailsConsidered: 4,
      provisioned: 4,
      bulkCreated: 3,
      placed: 2,
      errors: 0,
      viaUnit: 1,
      viaCostCentre: 1,
      viaAttribute: 1,
      fellToGlobal: 1,
      deadlineHit: false,
    })
    for (const key of ['placed', 'viaUnit', 'viaCostCentre', 'viaAttribute', 'fellToGlobal', 'viaManager', 'conflicts'] as const) {
      expect(bulk[key], key).toBe(one[key])
    }

    for (const kind of ['chain', 'cc', 'rule', 'miss']) {
      const single = await written(`ros-p-${kind}@example.com`)
      const together = await written(`ros-b-${kind}@example.com`)
      expect(together, kind).toEqual(single)
      expect(together.spend, kind).toHaveLength(2)
      expect(together.unplaced, kind).toBe(0)
    }
    expect((await written('ros-b-chain@example.com')).teammate).toMatchObject({
      unit: unit1,
      never_signed_in: true,
      placeholder: true,
      has_placed_at: true,
      metadata: {
        placedVia: 'manager-chain',
        placedOwnerOid: OWNER_1,
        directory: { department: 'Elsewhere', companyName: 'Co', managerOid: OWNER_1 },
      },
    })
    expect((await written('ros-b-cc@example.com')).teammate).toMatchObject({ unit: unit2 })
    expect((await written('ros-b-rule@example.com')).teammate).toMatchObject({ region: regionB })
    expect((await written('ros-b-miss@example.com')).teammate).toMatchObject({ metadata: null })
  })

  it('a person who joined since the roster was read is asked of the directory, not placed as absent', async () => {
    await setRoster([...owners, entry('dir-oid-0003', 'mei.lin@example.com', {}, under(OWNER_1))])
    await enqueueOwedBill(t.db, {
      provider: 'anthropic',
      actualSource: 'anthropic-analytics-api:ros',
      email: 'sasha.kumar@example.com',
      tool: 'claude-code',
      date: '2026-06-01',
      costUsd: 2,
    })
    const run = await runPlacementSync(t.db)
    expect(run).toMatchObject({ directory: 'roster', provisioned: 1, bulkCreated: 0, placed: 1, viaUnit: 1, fellToGlobal: 0, errors: 0 })
    const sasha = await written('sasha.kumar@example.com')
    expect(sasha.teammate).toMatchObject({ unit: unit1, metadata: { placedVia: 'manager-chain', placedOwnerOid: OWNER_1 } })
    expect(sasha.spend).toHaveLength(1)
    expect(sasha.spend[0]).toMatchObject({ unit: unit1, cost_unit: unit1 })
  })

  it('a second run finds nothing owed and writes nothing', async () => {
    const again = await runPlacementSync(t.db)
    expect(again).toMatchObject({ emailsConsidered: 0, provisioned: 0, bulkCreated: 0, errors: 0 })
  })

  it('a person who already has a teammate is billed one at a time, never created twice', async () => {
    await enqueueOwedBill(t.db, {
      provider: 'anthropic',
      actualSource: 'anthropic-analytics-api:ros',
      email: 'ros-b-chain@example.com',
      tool: 'claude-code',
      date: '2026-06-03',
      costUsd: 7,
    })
    const run = await runPlacementSync(t.db)
    expect(run).toMatchObject({ directory: 'roster', emailsConsidered: 1, provisioned: 0, bulkCreated: 0, errors: 0 })
    const after = await written('ros-b-chain@example.com')
    expect(after.spend).toHaveLength(3)
    expect(after.unplaced).toBe(0)
    const [{ n }] = await t.client<{ n: number }[]>`
      SELECT COUNT(*)::int AS n FROM teammate WHERE lower(email) = 'ros-b-chain@example.com'`
    expect(n).toBe(1)
  })
})

describe('the placement check from the roster', () => {
  it('gathers everyone in one pass, with the evidence the one-at-a-time lookups give', async () => {
    await t.client`
      INSERT INTO teammate (entra_oid, email, display_name, region_id, org_unit_id, role, is_active, signed_in_at)
      SELECT 'ros-many-' || n, 'ros-many-' || n || '@example.com', 'Many ' || n, ${regionA}::uuid, ${unit1}::uuid,
             'developer', true, now()
        FROM generate_series(1, 170) AS n`
    const entries = [...owners, ...['ros-b-chain', 'ros-b-rule'].map((who) => entry(who, `${who}@example.com`, {}, under(OWNER_1)))]
    await setRoster(entries)
    const roster = rosterFromEntries(entries, new Date())
    const evidence = async () =>
      new Map(
        (
          await t.client<{ id: string; lookup: string; attributes: unknown; chain: unknown; walk_end: string }[]>`
            SELECT teammate_id::text AS id, lookup, attributes, chain, walk_end FROM placement_evidence`
        ).map((r) => [r.id, { lookup: r.lookup, attributes: r.attributes, chain: r.chain, walkEnd: r.walk_end }]),
      )

    await startPlacementCycle(t.db, null)
    const pass = await runPlacementCheck(t.db)
    expect(pass.directory).toBe('roster')
    expect(pass.remaining).toBe(0)
    expect(pass.checked).toBeGreaterThan(170)
    expect(pass.deadlineHit).toBe(false)
    const fromRoster = await evidence()
    expect(fromRoster.size).toBe(pass.checked)

    await startPlacementCycle(t.db, null)
    let remaining = 1
    while (remaining > 0) {
      const one = await runPlacementCheck(t.db, {
        lookupByOid: async (oid) => (roster.has(oid) ? roster.byOid(oid) : await getDirectoryUserByOidStrict(oid)),
        lookupByEmail: async (email) =>
          roster.byEmail(email) ?? (roster.hasEmail(email) ? null : await getDirectoryUserByMailOrUpnStrict(email)),
        getManager: (oid) => (roster.has(oid) ? roster.getManager(oid) : getUserManager(oid)),
      })
      expect(one.directory).toBe('injected')
      remaining = one.remaining
    }
    const onePerPerson = await evidence()
    expect(fromRoster).toEqual(onePerPerson)
    const [sasha] = await t.client<{ id: string }[]>`SELECT id::text AS id FROM teammate WHERE lower(email) = 'sasha.kumar@example.com'`
    expect(fromRoster.get(sasha!.id)).toMatchObject({ lookup: 'email', walkEnd: 'top-of-chart' })
    expect((fromRoster.get(sasha!.id)!.chain as { oid: string }[]).map((link) => link.oid)).toEqual([
      'dir-oid-0001',
      'dir-oid-0003',
      'dir-oid-0005',
    ])
    const [chained] = await t.client<{ id: string }[]>`SELECT id::text AS id FROM teammate WHERE lower(email) = 'ros-b-chain@example.com'`
    expect(fromRoster.get(chained!.id)).toMatchObject({ lookup: 'email', walkEnd: 'top-of-chart' })
    expect((fromRoster.get(chained!.id)!.chain as { oid: string }[]).map((link) => link.oid)).toEqual(['ros-b-chain', OWNER_1])
    expect([...fromRoster.values()].filter((e) => e.walkEnd === 'not-in-directory').length).toBeGreaterThanOrEqual(170)
  })
})
