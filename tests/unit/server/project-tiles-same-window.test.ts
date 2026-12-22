// @vitest-environment node
import { describe, it, expect, vi, beforeEach } from 'vitest'
import { injectTestSession } from '../../helpers/auth'
import { resolveServerClock } from '../../../shared/reports/clock'
import type { Session } from '../../../server/utils/auth'

const U = (n: number) => `9a1e0000-0000-4000-8000-${n.toString(16).padStart(12, '0')}`
const PROJECT_ID = U(1)
const ALICE = U(2)
const BOB = U(3)

interface Spend {
  who: string
  day: string
  usd: number
}

const state = vi.hoisted(() => ({
  untagged: [] as { day: string; usd: number }[],
  spend: [] as { who: string; day: string; usd: number }[],
  lastEvent: {} as Record<string, string>,
}))

const inWindow = (day: string, w: { startIso: string; endIso: string }) => `${day}T00:00:00.000Z` >= w.startIso && `${day}T00:00:00.000Z` < w.endIso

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
  fetchUntaggedPressure: async (_tx: unknown, _id: string, w: { startIso: string; endIso: string }) => {
    const usd = state.untagged.filter((u) => inWindow(u.day, w)).reduce((a, u) => a + u.usd, 0)
    return { conversations: usd > 0 ? 1 : 0, cost_usd: usd.toFixed(2), tokens: 0 }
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
vi.mock('../../../server/projects/team-change', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../server/projects/team-change')>()),
  loadTeamChange: async () => null,
}))

const membersIn = (w: { startIso: string; endIso: string }) => {
  const by = new Map<string, number>()
  for (const s of state.spend.filter((x) => inWindow(x.day, w))) by.set(s.who, (by.get(s.who) ?? 0) + s.usd)
  return [...by.entries()].map(([teammateId, costUsd]) => ({
    teammateId,
    displayName: teammateId,
    email: `${teammateId}@x.test`,
    costUsd,
    tokens: 0,
    activeDays: 1,
    lastEvent: state.lastEvent[teammateId] ?? null,
  }))
}

vi.mock('../../../server/usage/complete-spend', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../server/usage/complete-spend')>()),
  completeOneProjectSpend: async (_tx: unknown, _id: string, w: { startIso: string; endIso: string }) => ({
    costUsd: membersIn(w).reduce((a, m) => a + m.costUsd, 0),
    otelUsd: 0,
    reconciledUsd: 0,
    assignedUsd: 0,
    assignedPeople: 0,
  }),
  completeProjectSpendByMember: async (_tx: unknown, _id: string, w: { startIso: string; endIso: string }) => membersIn(w),
  completeProjectPeople: async (_tx: unknown, _id: string, w: { startIso: string; endIso: string }) => ({ members: membersIn(w), assigned: [] }),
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

interface Deltas {
  empty_reason: string | null
  compare_days: number | null
  pace_days: number | null
  active_members_abs: number | null
  untagged_pct: number | null
}

async function deltasAt(url: string, at: string): Promise<Deltas> {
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
  const body = (await (projectHandler as (e: never) => Promise<{ hero: { deltas: Deltas } }>)(e as never)) as { hero: { deltas: Deltas } }
  return body.hero.deltas
}

describe('the active people and untagged tiles share the spend tile settled-day window', () => {
  beforeEach(() => {
    state.untagged = []
    state.spend = []
    state.lastEvent = {}
  })

  it('untagged spend after the last project event reads 0% against the same days of last month, not no figure', async () => {
    state.spend = [{ who: ALICE, day: '2026-08-05', usd: 40 }, { who: ALICE, day: '2026-07-05', usd: 40 }] satisfies Spend[]
    state.lastEvent = { [ALICE]: '2026-08-05T10:00:00.000Z' }
    state.untagged = [{ day: '2026-08-07', usd: 10 }, { day: '2026-07-07', usd: 10 }]
    const d = await deltasAt('/x', '2026-08-10T12:00:00Z')
    expect(d.compare_days).toBe(9)
    expect(d.pace_days).toBeNull()
    expect(d.untagged_pct).toBe(0)
  })

  it('a shorter previous month does not let a person active only on the 31st hide one active only in February', async () => {
    state.spend = [{ who: ALICE, day: '2026-03-31', usd: 20 }, { who: BOB, day: '2026-02-10', usd: 20 }] satisfies Spend[]
    state.lastEvent = { [ALICE]: '2026-03-31T10:00:00.000Z', [BOB]: '2026-02-10T10:00:00.000Z' }
    const d = await deltasAt('/x?month=2026-03', '2026-04-10T12:00:00Z')
    expect(d.compare_days).toBe(28)
    expect(d.active_members_abs).toBe(-1)
  })
})
