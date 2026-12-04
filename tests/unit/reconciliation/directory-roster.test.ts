// @vitest-environment node
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import {
  listDirectoryRoster,
  getDirectoryUserByMailOrUpnStrict,
  getDirectoryUserByOidStrict,
  getUserManager,
  GraphHttpError,
  _resetGraphTokenCache,
  _resetOrgDataLatch,
  type DirectoryRosterEntry,
  type DirectoryUser,
} from '../../../server/azure/directory'
import { rosterFromEntries } from '../../../server/reconciliation/directory-roster'
import {
  derivePlacement,
  gatherPlacementEvidence,
  makeChainCaches,
  type OwnedUnit,
  type RegionRuleSet,
} from '../../../server/reconciliation/region-derivation'

const TOKEN_URL = 'https://login.example.test/token'
const GRAPH = 'https://graph.example.test/v1.0'

type Answer = { status: number; body?: unknown; headers?: Record<string, string> }
let answers: Answer[] = []
let calls: string[] = []

const graphUser = (id: string, upn: string, extra: Record<string, unknown> = {}) => ({
  id,
  displayName: `Name ${id}`,
  mail: upn.includes('#EXT#') ? null : upn,
  userPrincipalName: upn,
  department: null,
  jobTitle: 'Engineer',
  companyName: null,
  country: null,
  officeLocation: null,
  state: null,
  ...extra,
})

function realGraph(): void {
  vi.stubEnv('NUXT_GRAPH_DIRECTORY_MODE', 'graph')
  vi.stubEnv('NUXT_GRAPH_BASE_URL', GRAPH)
  vi.stubEnv('NUXT_OIDC_PROVIDERS_ENTRA_CLIENT_ID', 'cid')
  vi.stubEnv('NUXT_OIDC_PROVIDERS_ENTRA_CLIENT_SECRET', 'secret')
  vi.stubEnv('NUXT_OIDC_PROVIDERS_ENTRA_TOKEN_URL', TOKEN_URL)
  _resetGraphTokenCache()
  _resetOrgDataLatch()
  answers = []
  calls = []
  vi.stubGlobal('fetch', async (input: string) => {
    const url = String(input)
    if (url === TOKEN_URL) return new Response(JSON.stringify({ access_token: 'tok', expires_in: 3600 }), { status: 200 })
    calls.push(url)
    const a = answers.shift() ?? { status: 500 }
    return new Response(a.body === undefined ? null : JSON.stringify(a.body), { status: a.status, headers: a.headers })
  })
}

afterEach(() => {
  vi.unstubAllGlobals()
  vi.unstubAllEnvs()
  _resetGraphTokenCache()
  _resetOrgDataLatch()
})

describe('listDirectoryRoster: the directory as one paged list', () => {
  beforeEach(realGraph)

  it('asks for users with their manager, 999 a page, and follows the next-page links to the end', async () => {
    const next = `${GRAPH}/users?$skiptoken=page-2`
    answers = [
      {
        status: 200,
        body: {
          value: [
            graphUser('u1', 'One@X.com', {
              department: 'Data',
              employeeOrgData: { costCenter: 'CC-1', division: 'D' },
              manager: { id: 'm1', mail: 'Boss@X.com', userPrincipalName: 'boss@x.com', displayName: 'The Boss' },
            }),
            graphUser('u2', 'two@x.com'),
          ],
          '@odata.nextLink': next,
        },
      },
      { status: 200, body: { value: [graphUser('g1', 'partner_v.example#EXT#@x.onmicrosoft.com', { manager: { id: 'u1' } })] } },
    ]
    const read = await listDirectoryRoster()
    expect(read.pages).toBe(2)
    expect(calls).toHaveLength(2)
    const first = new URL(calls[0]!)
    expect(first.pathname).toBe('/v1.0/users')
    expect(first.searchParams.get('$top')).toBe('999')
    expect(first.searchParams.get('$expand')).toBe('manager($select=id,mail,userPrincipalName,displayName)')
    expect(first.searchParams.get('$select')).toContain('department')
    expect(calls[1]).toBe(next)

    const [one, two, guest] = read.entries
    expect(one!.user).toMatchObject({ oid: 'u1', email: 'one@x.com', mail: 'one@x.com', upn: 'one@x.com', department: 'Data', costCenter: 'CC-1' })
    expect(one!.manager).toEqual({ oid: 'm1', email: 'boss@x.com', name: 'The Boss' })
    expect(one!.guest).toBe(false)
    expect(two!.manager).toBeNull()
    expect(guest!.guest).toBe(true)
    expect(guest!.manager).toEqual({ oid: 'u1', email: null, name: null })
  })

  it('is all or nothing: a throttle on a later page throws, and no part of the directory is returned', async () => {
    answers = [
      { status: 200, body: { value: [graphUser('u1', 'one@x.com')], '@odata.nextLink': `${GRAPH}/users?$skiptoken=2` } },
      { status: 429, headers: { 'retry-after': '0' } },
    ]
    await expect(listDirectoryRoster()).rejects.toMatchObject({ status: 429 })
    answers = [{ status: 503 }]
    await expect(listDirectoryRoster()).rejects.toBeInstanceOf(GraphHttpError)
  })

  it('an answer that is not a page of users is a failed read, not a short directory', async () => {
    answers = [
      { status: 200, body: { value: [graphUser('u1', 'one@x.com')], '@odata.nextLink': `${GRAPH}/users?$skiptoken=2` } },
      { status: 200, body: { unexpected: true } },
    ]
    await expect(listDirectoryRoster()).rejects.toThrow(/no list of users/)
    answers = [{ status: 200, body: { value: [graphUser('u1', 'one@x.com'), { displayName: 'no id' }] } }]
    await expect(listDirectoryRoster()).rejects.toThrow(/no id/)
  })

  it('a worker call retries a throttled page before giving up', async () => {
    answers = [
      { status: 429, headers: { 'retry-after': '0' } },
      { status: 200, body: { value: [graphUser('u1', 'one@x.com')] } },
    ]
    const read = await listDirectoryRoster({ retries: 2 })
    expect(read.entries).toHaveLength(1)
    expect(calls).toHaveLength(2)
  })

  it('never sends its token to a next-page link outside the directory address', async () => {
    answers = [{ status: 200, body: { value: [graphUser('u1', 'one@x.com')], '@odata.nextLink': 'https://elsewhere.example.test/users?x=1' } }]
    await expect(listDirectoryRoster()).rejects.toThrow(/outside its own address/)
    expect(calls).toHaveLength(1)
  })

  it('asks for the page size it is given, within 100 to 999 (issue 705)', async () => {
    for (const [given, top] of [
      [499, '499'],
      [20, '100'],
      [5000, '999'],
    ] as const) {
      answers = [{ status: 200, body: { value: [graphUser('u1', 'one@x.com')] } }]
      calls = []
      await listDirectoryRoster({}, { pageSize: given })
      expect(new URL(calls[0]!).searchParams.get('$top')).toBe(top)
    }
  })

  it('continues a read from the link an earlier read stopped at, and only an own-address link', async () => {
    const link = `${GRAPH}/users?$skiptoken=page-7`
    answers = [{ status: 200, body: { value: [graphUser('u7', 'seven@x.com')] } }]
    const read = await listDirectoryRoster({}, { resumeFrom: link })
    expect(calls).toEqual([link])
    expect(read).toMatchObject({ pages: 1, entries: [{ user: { oid: 'u7' } }] })
    expect(read.nextLink).toBeUndefined()
    calls = []
    await expect(listDirectoryRoster({}, { resumeFrom: 'https://elsewhere.example.test/users' })).rejects.toThrow(/outside its own address/)
    expect(calls).toHaveLength(0)
  })

  it('out of time, it returns what it read and the page to continue from (issue 705)', async () => {
    const next = `${GRAPH}/users?$skiptoken=2`
    vi.stubGlobal('fetch', async (input: string, init?: RequestInit) => {
      const url = String(input)
      if (url === TOKEN_URL) return new Response(JSON.stringify({ access_token: 'tok', expires_in: 3600 }), { status: 200 })
      calls.push(url)
      if (url === next) {
        return new Promise<Response>((_, reject) => {
          const signal = init?.signal
          signal?.addEventListener('abort', () => reject(signal.reason), { once: true })
        })
      }
      return new Response(JSON.stringify({ value: [graphUser('u1', 'one@x.com')], '@odata.nextLink': next }), { status: 200 })
    })
    const read = await listDirectoryRoster({ deadline: Date.now() + 300 })
    expect(read).toMatchObject({ pages: 1, nextLink: next })
    expect(read.entries.map((e) => e.user.oid)).toEqual(['u1'])
    expect(calls).toEqual([expect.stringContaining('/users?'), next])
  })

  it('does not start a page it has no time for: less time left than its slowest page took', async () => {
    const next = `${GRAPH}/users?$skiptoken=2`
    vi.stubGlobal('fetch', async (input: string) => {
      const url = String(input)
      if (url === TOKEN_URL) return new Response(JSON.stringify({ access_token: 'tok', expires_in: 3600 }), { status: 200 })
      calls.push(url)
      await new Promise((r) => setTimeout(r, 150))
      return new Response(JSON.stringify({ value: [graphUser('u1', 'one@x.com')], '@odata.nextLink': next }), { status: 200 })
    })
    const read = await listDirectoryRoster({ deadline: Date.now() + 250 })
    expect(read).toMatchObject({ pages: 1, nextLink: next })
    expect(calls).toHaveLength(1)
  })

  it('a page that times out with time left throws, and the caller sees how far it got', async () => {
    const next = `${GRAPH}/users?$skiptoken=2`
    vi.stubGlobal('fetch', async (input: string) => {
      const url = String(input)
      if (url === TOKEN_URL) return new Response(JSON.stringify({ access_token: 'tok', expires_in: 3600 }), { status: 200 })
      calls.push(url)
      if (url === next) throw new DOMException('The operation timed out.', 'TimeoutError')
      return new Response(
        JSON.stringify({ value: [graphUser('u1', 'one@x.com'), graphUser('u2', 'two@x.com')], '@odata.nextLink': next }),
        { status: 200 },
      )
    })
    const progress = { pages: 0, users: 0 }
    await expect(listDirectoryRoster({ deadline: Date.now() + 60_000 }, { progress })).rejects.toMatchObject({ name: 'TimeoutError' })
    expect(progress).toEqual({ pages: 1, users: 2 })
  })

  it('a tenant that rejects the cost-centre property is read without it', async () => {
    answers = [{ status: 400 }, { status: 200, body: { value: [graphUser('u1', 'one@x.com')] } }]
    const read = await listDirectoryRoster()
    expect(read.entries).toHaveLength(1)
    expect(new URL(calls[0]!).searchParams.get('$select')).toContain('employeeOrgData')
    expect(new URL(calls[1]!).searchParams.get('$select')).not.toContain('employeeOrgData')
  })
})

describe('the roster answers as the per-person lookups do', () => {
  const person = (oid: string, mail: string | null, upn: string, over: Partial<DirectoryUser> = {}): DirectoryUser => ({
    oid,
    email: mail ?? upn,
    mail,
    upn,
    displayName: oid,
    department: null,
    jobTitle: 'a field the read carries',
    companyName: null,
    country: null,
    officeLocation: null,
    state: null,
    costCenter: null,
    division: 'a field the read carries',
    ...over,
  })
  const entries: DirectoryRosterEntry[] = [
    { user: person('a', 'a@x.com', 'a@x.com', { department: 'Data', costCenter: 'CC-9' }), guest: false, manager: { oid: 'b', email: 'b@x.com', name: 'B' }, skuIds: [] },
    { user: person('b', 'b@x.com', 'b.login@x.com'), guest: false, manager: null, skuIds: [] },
    { user: person('c', null, 'shared@x.com'), guest: false, manager: { oid: 'gone', email: null, name: null }, skuIds: [] },
    { user: person('d', 'shared@x.com', 'd@x.com'), guest: false, manager: null, skuIds: [] },
    { user: person('g', 'guest@v.example', 'guest_v.example#ext#@x.onmicrosoft.com'), guest: true, manager: { oid: 'a', email: 'a@x.com', name: null }, skuIds: [] },
  ]
  const roster = rosterFromEntries(entries, new Date('2026-11-17T00:00:00Z'))

  it('by object id: the person; nothing for a guest or an unknown id', () => {
    expect(roster.byOid('a')).toMatchObject({ oid: 'a', email: 'a@x.com', department: 'Data', costCenter: 'CC-9' })
    expect(roster.byOid('g')).toBeNull()
    expect(roster.byOid('nobody')).toBeNull()
    expect(roster.users).toBe(5)
  })

  it('by email: mail or sign-in name, any case; nothing when two people carry it, for a guest, or for no match', () => {
    expect(roster.byEmail('A@X.com')?.oid).toBe('a')
    expect(roster.byEmail('b.login@x.com')?.oid).toBe('b')
    expect(roster.byEmail('b@x.com')?.oid).toBe('b')
    expect(roster.byEmail('shared@x.com')).toBeNull()
    expect(roster.byEmail('guest@v.example')).toBeNull()
    expect(roster.byEmail('nobody@x.com')).toBeNull()
    expect(roster.byEmail('not-an-email')).toBeNull()
  })

  it('tells "nobody by that address" from "nothing known about that address"', () => {
    expect(roster.has('a')).toBe(true)
    expect(roster.has('g')).toBe(true)
    expect(roster.has('nobody')).toBe(false)
    expect(roster.hasEmail('Shared@X.com')).toBe(true)
    expect(roster.hasEmail('guest@v.example')).toBe(true)
    expect(roster.hasEmail('nobody@x.com')).toBe(false)
  })

  it('the job title and division are kept (issue 710) and come back as read', () => {
    expect(roster.byOid('a')).toMatchObject({
      jobTitle: 'a field the read carries',
      division: 'a field the read carries',
    })
  })

  it('manager: the direct manager as the directory names them; nothing at the top or for an unknown id', async () => {
    expect(await roster.getManager('a')).toEqual({ oid: 'b', email: 'b@x.com', name: 'B' })
    expect(await roster.getManager('b')).toBeNull()
    expect(await roster.getManager('nobody')).toBeNull()
    expect(await roster.getManager('g')).toEqual({ oid: 'a', email: 'a@x.com', name: null })
    expect(await roster.getManager('c')).toEqual({ oid: 'gone', email: null, name: null })
    expect(await roster.getManager('gone')).toBeNull()
  })
})

describe('on the fixture directory, the roster and the per-person lookups agree', () => {
  beforeEach(() => {
    vi.stubEnv('NUXT_GRAPH_DIRECTORY_MODE', 'mock')
  })

  const kept = (u: DirectoryUser | null) =>
    u && {
      oid: u.oid,
      email: u.email,
      mail: u.mail ?? null,
      upn: u.upn ?? null,
      displayName: u.displayName,
      department: u.department ?? null,
      companyName: u.companyName ?? null,
      country: u.country ?? null,
      officeLocation: u.officeLocation ?? null,
      state: u.state ?? null,
      costCenter: u.costCenter ?? null,
    }

  it('every lookup gives the same answer', async () => {
    const read = await listDirectoryRoster()
    const roster = rosterFromEntries(read.entries, new Date())
    expect(read.entries.length).toBeGreaterThanOrEqual(8)
    const unfair = read.entries.filter((e) => e.user.email !== (e.user.mail ?? e.user.upn)).map((e) => e.user.oid)
    expect(unfair).toEqual(['dir-oid-0008'])
    for (const entry of read.entries) {
      const { oid, mail, upn } = entry.user
      if (unfair.includes(oid)) continue
      expect(kept(roster.byOid(oid)), `by id ${oid}`).toEqual(kept(await getDirectoryUserByOidStrict(oid)))
      for (const email of [mail, upn]) {
        if (!email) continue
        expect(kept(roster.byEmail(email)), `by email ${email}`).toEqual(kept(await getDirectoryUserByMailOrUpnStrict(email)))
      }
      expect(await roster.getManager(oid), `manager of ${oid}`).toEqual(await getUserManager(oid))
    }
  })

  it('every person is placed the same way, with the same evidence', async () => {
    const read = await listDirectoryRoster()
    const roster = rosterFromEntries(read.entries, new Date())
    const unitOwnerMap = new Map<string, OwnedUnit[]>([['dir-oid-0003', [{ orgUnitId: 'unit-mei', regionId: 'region-1' }]]])
    const leaderMap = new Map<string, string>([['dir-oid-0005', 'region-2']])
    const noRules: RegionRuleSet = { exact: new Map(), prefix: [] }
    const config = { rules: noRules, unitOwnerMap, leaderMap }
    const placed = new Map<string, string | null>()
    for (const entry of read.entries) {
      if (entry.guest) continue
      const dir = roster.byOid(entry.user.oid)!
      const perPerson = await derivePlacement(dir, { ...config, getManager: (oid) => getUserManager(oid), caches: makeChainCaches() })
      const fromRoster = await derivePlacement(dir, { ...config, getManager: roster.getManager, caches: makeChainCaches() })
      expect(fromRoster, `placement of ${dir.email}`).toEqual(perPerson)
      placed.set(dir.oid, fromRoster.via)
      expect(
        await gatherPlacementEvidence(dir, { getManager: roster.getManager, managerCache: new Map() }),
        `evidence of ${dir.email}`,
      ).toEqual(await gatherPlacementEvidence(dir, { getManager: (oid) => getUserManager(oid), managerCache: new Map() }))
    }
    expect(placed.get('dir-oid-0001')).toBe('unit')
    expect(placed.get('dir-oid-0005')).toBe('manager')
    expect(placed.get('dir-oid-0002')).toBeNull()
  })
})
