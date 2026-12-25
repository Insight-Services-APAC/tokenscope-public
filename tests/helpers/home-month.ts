import type { MyMonthResponse, MyProjectPart, SpendCube } from '../../shared/schemas/my-month'

const POINTS = Array.from({ length: 14 }, (_, i) => `2026-11-${String(i + 1).padStart(2, '0')}`)

export interface CellSpec {
  project: string | null
  tool?: string
  model?: string
  kind?: string | null
  usd: number
  day?: number
}

const TOOL_LABEL: Record<string, string> = { claude: 'Claude', 'github-copilot': 'GitHub Copilot', codex: 'OpenAI Codex', 'm365-copilot': 'Microsoft 365 Copilot', other: 'Other', extra: 'Extra' }

export function monthOf(cells: readonly CellSpec[], over: Partial<MyMonthResponse> = {}): MyMonthResponse {
  const cube: SpendCube = { axis: 'day', points: POINTS, partial: null, projects: [], tools: [], models: [], kinds: [], people: [], cells: [], unpriced_tools: [] }
  const at = (list: { key: string; label: string }[], key: string, label = key) => {
    const i = list.findIndex((k) => k.key === key)
    return i >= 0 ? i : list.push({ key, label }) - 1
  }
  for (const c of cells) {
    const tool = c.tool ?? 'claude'
    cube.cells.push([
      c.day ?? 0,
      c.project === null ? -1 : at(cube.projects, c.project),
      at(cube.tools, tool, TOOL_LABEL[tool] ?? tool),
      at(cube.models, c.model ?? 'Opus'),
      c.kind === null ? -1 : at(cube.kinds, c.kind ?? 'Development'),
      -1,
      c.usd,
    ])
  }
  return { month: '2026-11', is_current: true, today: '2026-11-15', settled_through: '2026-11-14', first_month: '2026-09', cube, previous: null, ...over }
}

export function partOf(code: string, name: string, used: number, part: number | null, over: Partial<MyProjectPart> = {}): MyProjectPart {
  return { code, name, role: 'member', used_usd: used.toFixed(2), at_least: false, part_usd: part === null ? null : part.toFixed(2), equal_split: false, ...over }
}
