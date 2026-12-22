// @vitest-environment node
import { describe, it, expect, vi, beforeEach } from 'vitest'
import { injectTestSession } from '../../helpers/auth'
import { resolveServerClock } from '../../../shared/reports/clock'
import type { Session } from '../../../server/utils/auth'


const U = (n: number) => `9a1e0000-0000-4000-8000-${n.toString(16).padStart(12, '0')}`
const PROJECT_ID = U(1)
const ALICE = U(2)

type Win = { startIso: string; endIso: string }

const state = vi.hoisted(() => ({
  calls: [] as { read: string; window: string; pageReadsSettled: boolean }[],
  pageReadsSettled: false,
  lastEvent: null as string | null,
}))

const key = (w: Win) => `${w.startIso.slice(0, 10)}..${w.endIso.slice(0, 10)}`
const log = (read: string, w: Win) => state.calls.push({ read, window: key(w), pageReadsSettled: state.pageReadsSettled })
const member = () =>
  state.lastEvent
    ? [{ teammateId: ALICE, displayName: 'Alice', email: 'alice@x.test', costUsd: 10, tokens: 0, activeDays: 1, lastEvent: state.lastEvent }]
    : []

vi.mock('../../../server/db/request-rls', () => ({
  withRequestRls: async (_e: unknown, fn: (tx: unknown) => unknown) => fn({ execute: async () => [] }),
}))
vi.mock('../../../server/db/batched-reads', () => ({ batchedReads: (x: unknown) => x }))
vi.mock('../../../server/usage/consumption', () => ({
  requireProjectMembership: async () => ({
    id: PROJECT_ID,
    code: 'ATLAS',
    display_name: 'Atlas',
    type: 'project',
    wbs_code: null,
    end_date: null,
    ended: false,
    access: 'member',
    region_id: U(9),
  }),
  findProjectForAdmin: async () => null,
  fetchAdvisorySpend: async () => null,
  fetchProjectAllocation: async () => 0,
  fetchProjectVelocity: async () => null,
}))
vi.mock('../../../server/usage/project-detail', () => ({
  fetchUntaggedPressure: async (_tx: unknown, _id: string, w: Win) => {
    log('untagged', w)
    return { conversations: 0, cost_usd: '0.00', tokens: 0 }
  },
}))
vi.mock('../../../server/assignments/read', () => ({ projectAssignedLines: async () => ({ lines: [], other: null }) }))
vi.mock('../../../server/assignments/http', () => ({ peopleGrant: async () => null }))
vi.mock('../../../server/usage/rollup-gate', () => ({ resolveProjectOwnGate: async () => null }))
vi.mock('../../../server/usage/freshness', () => ({ aggregateFreshnessMinutes: async () => null }))
vi.mock('../../../server/utils/governance-settings', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../server/utils/governance-settings')>()),
  resolveGovernanceSetting: async () => 3,
}))
vi.mock('../../../server/reports/coverage-meta', () => ({ reportCoverageMeta: async () => null }))
vi.mock('../../../server/agent-cost/project-agent-totals', () => ({ fetchAgentTotalsForProjects: async () => new Map() }))
vi.mock('../../../server/usage/m365-project-sessions', () => ({ m365ProjectSessions: async () => [] }))

vi.mock('../../../server/usage/complete-spend', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../server/usage/complete-spend')>()),
  completeOneProjectSpend: async (_tx: unknown, _id: string, w: Win) => {
    log('spend', w)
    return { costUsd: 10, otelUsd: 0, reconciledUsd: 0, assignedUsd: 0, assignedPeople: 0 }
  },
  completeProjectSpendByMember: async (_tx: unknown, _id: string, w: Win) => {
    log('members', w)
    return member()
  },
  completeProjectPeople: async (_tx: unknown, _id: string, w: Win) => {
    log('people', w)
    await new Promise((r) => setTimeout(r, 5))
    state.pageReadsSettled = true
    return { members: member(), assigned: [] }
  },
  completeProjectMemberLaneExclusions: async () => ({ memberIngestOnlyUsd: 0, memberIngestOnlyTools: [] }),
  projectAssignedFreshness: async () => null,
}))
const floor = { archivedThrough: null, windowReachesBelow: false }
vi.mock('../../../server/usage/spend', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../server/usage/spend')>()),
  spendModelSeriesWithTaggedDays: async () => ({ series: [{ rows: [], floor }, { rows: [], floor }], taggedDays: new Set(), mix: { rows: [], floor, totalUsd: 0 } }),
  spendByActivity: async () => ({ rows: [], floor }),
  spendBySurface: async () => ({ rows: [], floor, personDays: [] }),
}))

const { default: projectHandler } = await import('../../../server/api/v1/me/projects/[code]/index.get')

const SESSION = {
  teammateId: U(5),
  email: 'dev@x.test',
  displayName: 'Dev',
  role: 'developer',
  regionId: U(9),
  orgPath: 'x',
} as unknown as Session

interface Body {
  hero: { deltas: { empty_reason: string | null; compare_days: number | null } }
}

async function load(url: string, at: string): Promise<Body> {
  const e = {
    method: 'GET',
    path: url,
    context: { params: { code: 'ATLAS' }, serverClock: resolveServerClock(new Date(at)) },
    node: {
      req: { method: 'GET', url, socket: { remoteAddress: '127.0.0.1' }, headers: { host: 'localhost:3450', cookie: '' } },
      res: { statusCode: 200, getHeader() {}, setHeader() {}, removeHeader() {}, appendHeader() {}, get headersSent() { return false } },
    },
  }
  injectTestSession(e as never, SESSION)
  return (await (projectHandler as (e: never) => Promise<Body>)(e as never)) as Body
}

describe('the project page API, which the page waits for before its first byte, reads its settled-day comparison with its own reads (one round to the database, not two)', () => {
  beforeEach(() => {
    state.calls = []
    state.pageReadsSettled = false
    state.lastEvent = '2026-08-05T10:00:00.000Z'
  })

  it('issues the comparison (current Aug 1-9, previous Jul 1-9) before the page reads settle, and reads each member-spend window once', async () => {
    const body = await load('/x', '2026-08-10T12:00:00Z')
    expect(body.hero.deltas.compare_days).toBe(9)
    const cur = '2026-08-01..2026-08-10'
    const prev = '2026-07-01..2026-07-10'
    const compare = state.calls.filter((c) => c.window === cur || c.window === prev)
    expect(compare.map((c) => `${c.read} ${c.window}`).sort()).toEqual(
      [`members ${cur}`, `members ${prev}`, `spend ${cur}`, `spend ${prev}`, `untagged ${cur}`, `untagged ${prev}`].sort(),
    )
    expect(compare.filter((c) => c.pageReadsSettled)).toEqual([])
  })

  it('reads a past month in one round too, its current side being the page read', async () => {
    const body = await load('/x?month=2026-07', '2026-08-10T12:00:00Z')
    expect(body.hero.deltas.compare_days).toBe(30)
    expect(state.calls.filter((c) => c.pageReadsSettled)).toEqual([])
    const members = state.calls.filter((c) => c.read === 'members').map((c) => c.window)
    expect(members.sort()).toEqual(['2026-06-01..2026-07-01', '2026-07-01..2026-07-31'].sort())
  })

  it('still says too early when the project has no activity, ignoring the comparison it read', async () => {
    state.lastEvent = null
    const body = await load('/x', '2026-08-10T12:00:00Z')
    expect(body.hero.deltas.empty_reason).toBe('too early to compare')
    expect(body.hero.deltas.compare_days).toBeNull()
  })
})
