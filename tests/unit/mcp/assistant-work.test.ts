// @vitest-environment node
import { describe, it, expect } from 'vitest'
import { groupApproval, summarizeUntagged } from '../../../server/mcp/assistant-work'
import { groupSuggested, suggestionLookup } from '../../../shared/usage/suggestion-groups'
import { WORKLIST_LIST_LIMIT, type SuggestionsResponse, type WorklistDay, type WorklistResponse, type WorklistSession } from '../../../shared/schemas/worklist'

const HARBOUR = '9a1e0000-0000-4000-8000-000000000001'
const ATLAS = '9a1e0000-0000-4000-8000-000000000002'
const DEVICE_A = '9a1e0000-0000-4000-8000-0000000000a1'
const DEVICE_B = '9a1e0000-0000-4000-8000-0000000000b1'
const DEVICE_C = '9a1e0000-0000-4000-8000-0000000000c1'

const session = (id: string, instance: string | null, cost: string): WorklistSession => ({
  session_id: id,
  instance_id: instance,
  device_name: null,
  session_first: '2026-12-01T10:00:00.000Z',
  session_last: '2026-12-01T11:00:00.000Z',
  first_event: '2026-12-01T10:00:00.000Z',
  last_event: '2026-12-01T11:00:00.000Z',
  tokens: 1000,
  cost_usd: cost,
  activity: null,
  tool: 'claude-code',
})
const day = (id: string, tool: string, cost: string): WorklistDay => ({ id, day: '2026-12-01', tool, cost_usd: cost, tokens: 10 })

const SUGGESTIONS: SuggestionsResponse = {
  devices: [
    { instance_id: DEVICE_A, project_id: HARBOUR, project_code: 'HARBOUR', project_name: 'Harbour Portal', matched: 9, of: 10 },
    { instance_id: DEVICE_B, project_id: ATLAS, project_code: 'ATLAS', project_name: 'Atlas Migration', matched: 4, of: 5 },
  ],
  tool_days: [{ tool: 'copilot', project_id: HARBOUR, project_code: 'HARBOUR', project_name: 'Harbour Portal', matched: 3, of: 3 }],
}

const WORKLIST: WorklistResponse = {
  sessions: [
    session('s1', DEVICE_A, '10.00'),
    session('s2', DEVICE_A, '5.10'),
    session('s3', DEVICE_B, '1.20'),
    session('s4', DEVICE_C, '2.00'),
    session('s5', null, '0.30'),
  ],
  unaccounted: [day('9a1e0000-0000-4000-8000-0000000000d1', 'copilot', '4.00'), day('9a1e0000-0000-4000-8000-0000000000d2', 'codex', '1.00')],
  dismissed: { sessions: [], unaccounted: [] },
}

const CLOCK = { today: '2026-12-08', settledThrough: '2026-12-07' }

describe('summarizeUntagged', () => {
  it('groups exactly what Home groups, and gives each group its cost and Home\'s reasons', () => {
    const res = summarizeUntagged(WORKLIST, SUGGESTIONS, CLOCK)
    const home = groupSuggested(suggestionLookup(SUGGESTIONS), WORKLIST.sessions, WORKLIST.unaccounted)
    expect(res.groups.map((g) => [g.project_id, g.sessions, g.provider_days])).toEqual(
      home.map((g) => [g.project.project_id, g.sessions.length, g.unaccounted.length]),
    )
    expect(res.groups).toEqual([
      {
        project_id: ATLAS,
        project_code: 'ATLAS',
        project_name: 'Atlas Migration',
        sessions: 1,
        provider_days: 0,
        cost_usd: '1.20',
        reasons: ['4 of your 5 sessions tagged in the last 30 days on this device went to this project'],
        session_ids: ['s3'],
        approval: groupApproval(home[0]!),
      },
      {
        project_id: HARBOUR,
        project_code: 'HARBOUR',
        project_name: 'Harbour Portal',
        sessions: 2,
        provider_days: 1,
        cost_usd: '19.10',
        reasons: [
          '9 of your 10 sessions tagged in the last 30 days on this device went to this project',
          '3 of your 3 provider days tagged in the last 30 days for this tool went to this project',
        ],
        session_ids: ['s1', 's2'],
        approval: groupApproval(home[1]!),
      },
    ])
  })

  it('counts what has no suggestion, and the totals foot to the cent', () => {
    const res = summarizeUntagged(WORKLIST, SUGGESTIONS, CLOCK)
    expect(res).toMatchObject({
      waiting: 7,
      suggested: 4,
      waiting_usd: '23.60',
      no_suggestion: { count: 3, cost_usd: '3.30', session_ids: ['s4', 's5'], provider_days: 1, microsoft_sessions: 0 },
      amounts_incomplete: false,
    })
  })

  it('adds small amounts before rounding, so a hundred tiny sessions are not $0.00', () => {
    const tiny = Array.from({ length: 100 }, (_, i) => session(`t${i}`, DEVICE_A, '0.004'))
    const res = summarizeUntagged({ ...WORKLIST, sessions: tiny, unaccounted: [] }, SUGGESTIONS, CLOCK)
    expect(res.waiting_usd).toBe('0.40')
    expect(res.groups[0]!.cost_usd).toBe('0.40')
  })

  it('says more may be waiting when any list is full, provider days included, and flags amounts not fully priced', () => {
    const days = Array.from({ length: WORKLIST_LIST_LIMIT }, (_, i) => day(`9a1e0000-0000-4000-8000-${String(i).padStart(12, '0')}`, 'codex', '1.00'))
    days[0] = { ...days[0]!, dollars_incomplete: 'Microsoft 365 credits for 2026-12 are not priced yet' }
    const res = summarizeUntagged({ ...WORKLIST, sessions: [], unaccounted: days }, SUGGESTIONS, CLOCK)
    expect(res).toMatchObject({ more_waiting: true, amounts_incomplete: true })
  })

  it('names the sessions with no price, and says nothing extra when every one has a price', () => {
    const [first, ...rest] = WORKLIST.sessions
    const res = summarizeUntagged({ ...WORKLIST, sessions: [{ ...first!, cost_usd: '0.0000', price_incomplete: true }, ...rest] }, SUGGESTIONS, CLOCK)
    expect(res).toMatchObject({ amounts_incomplete: true, price_incomplete_session_ids: ['s1'] })
    expect(summarizeUntagged(WORKLIST, SUGGESTIONS, CLOCK)).not.toHaveProperty('price_incomplete_session_ids')
  })

  it('carries the server\'s today and last settled day, and says when the list may be cut short', () => {
    const res = summarizeUntagged(WORKLIST, SUGGESTIONS, CLOCK)
    expect(res).toMatchObject({ today: '2026-12-08', settled_through: '2026-12-07', more_waiting: false })
  })

  it('with no suggestions everything is waiting without one', () => {
    const res = summarizeUntagged(WORKLIST, { devices: [], tool_days: [] }, CLOCK)
    expect(res).toMatchObject({ groups: [], suggested: 0, no_suggestion: { count: 7, cost_usd: '23.60' } })
  })
})

describe('groupApproval', () => {
  const g = { project: SUGGESTIONS.devices[0]!, sessions: ['s1', 's2'], unaccounted: ['d1'] }
  it('names exactly the items: order does not matter, one more or one fewer does', () => {
    expect(groupApproval({ ...g, sessions: ['s2', 's1'] })).toBe(groupApproval(g))
    expect(groupApproval({ ...g, sessions: ['s1', 's2', 's3'] })).not.toBe(groupApproval(g))
    expect(groupApproval({ ...g, sessions: ['s1'] })).not.toBe(groupApproval(g))
    expect(groupApproval({ ...g, project: SUGGESTIONS.devices[1]! })).not.toBe(groupApproval(g))
    expect(groupApproval(g)).toMatch(/^[0-9a-f]{16}$/)
  })
})
