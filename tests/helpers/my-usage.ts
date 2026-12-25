import type { MyMonthResponse, MySessionRow, MySessionsResponse, SpendCube } from '../../shared/schemas/my-month'

export const PROJECT_A = { id: '9a1e0000-0000-4000-8000-00000000000a', code: 'ACME-1', name: 'Acme Platform' }
export const PROJECT_B = { id: '9a1e0000-0000-4000-8000-00000000000b', code: 'BETA-2', name: 'Beta Portal' }

const days = Array.from({ length: 31 }, (_, i) => `2026-08-${String(i + 1).padStart(2, '0')}`)

export function monthCube(over: Partial<SpendCube> = {}): SpendCube {
  return {
    axis: 'day',
    points: days.slice(0, 15),
    partial: '2026-08-15',
    projects: [{ key: PROJECT_A.code, label: PROJECT_A.name }],
    tools: [{ key: 'claude', label: 'Claude' }],
    models: [{ key: 'claude-opus-5', label: 'Opus 5' }],
    kinds: [{ key: 'feature build', label: 'Feature build' }],
    people: [{ key: 'me', label: 'Me' }],
    cells: [
      [2, 0, 0, 0, 0, 0, 60],
      [9, -1, 0, 0, -1, 0, 40],
    ],
    unpriced_tools: [],
    ...over,
  }
}

export function monthResponse(over: Partial<MyMonthResponse> = {}): MyMonthResponse {
  return {
    month: '2026-08',
    is_current: true,
    today: '2026-08-15',
    settled_through: '2026-08-14',
    first_month: '2026-06',
    cube: monthCube(),
    previous: { month: '2026-07', days: days.map((_, i) => (i < 14 ? 5 : 100)), at_least: false },
    ...over,
  }
}

export function sessionRow(n: number, over: Partial<MySessionRow> = {}): MySessionRow {
  return {
    source: 'session',
    id: `9a1e0000-0000-4000-8000-${String(n).padStart(12, '0')}`,
    first_day: '2026-08-10',
    last_day: '2026-08-10',
    month_usd: '20.00',
    full_usd: '20.00',
    tool: 'claude-code',
    models: ['Opus 5'],
    project: null,
    project_by: null,
    kind: null,
    kind_by: null,
    checked: false,
    ...over,
  }
}

export function sessionsResponse(rows: MySessionRow[] = [sessionRow(1), sessionRow(2)], over: Partial<MySessionsResponse> = {}): MySessionsResponse {
  return {
    month: '2026-08',
    rows,
    total: rows.length,
    total_usd: rows.reduce((a, r) => a + Number(r.month_usd), 0).toFixed(2),
    counts: { all: rows.length, no_project: rows.filter((r) => !r.project).length, no_kind: rows.filter((r) => !r.kind).length, mine: 0 },
    ...over,
  }
}
