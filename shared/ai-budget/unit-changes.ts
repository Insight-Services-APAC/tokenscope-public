export const UNIT_CHANGES_ENDPOINT = '/api/v1/ai-budget/unit-changes'

export const MODEL_SHARES = [25, 50, 75] as const
export const MORE_PEOPLE = [10, 20, 40] as const
export const LIMIT_CAPS_USD = [100, 150, 250, 500] as const
export const PEOPLE_TOOLS = ['anthropic', 'github'] as const

export type PeopleTool = (typeof PEOPLE_TOOLS)[number]

export type UnitChange =
  | { kind: 'model'; share: (typeof MODEL_SHARES)[number] }
  | { kind: 'end'; projectId: string }
  | { kind: 'people'; tool: PeopleTool; people: (typeof MORE_PEOPLE)[number] }

const UUID = '[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}'
const CHANGE_RE = new RegExp(`^(?:model:(25|50|75)|end:(${UUID})|people:(anthropic|github):(10|20|40))$`, 'i')

export const MAX_CHANGES = 8

// why(invariant): one wire form, "model:50,end:<project id>,people:anthropic:20"; at most one model share and one people change, each project once. Null is an invalid change list.
export function parseChanges(raw: string): UnitChange[] | null {
  const parts = raw.split(',').map((p) => p.trim()).filter((p) => p !== '')
  if (parts.length > MAX_CHANGES) return null
  const out: UnitChange[] = []
  for (const p of parts) {
    const m = CHANGE_RE.exec(p)
    if (!m) return null
    if (m[1]) out.push({ kind: 'model', share: Number(m[1]) as (typeof MODEL_SHARES)[number] })
    else if (m[2]) out.push({ kind: 'end', projectId: m[2].toLowerCase() })
    else out.push({ kind: 'people', tool: m[3]!.toLowerCase() as PeopleTool, people: Number(m[4]) as (typeof MORE_PEOPLE)[number] })
  }
  if (out.filter((c) => c.kind === 'model').length > 1 || out.filter((c) => c.kind === 'people').length > 1) return null
  const ends = out.filter((c) => c.kind === 'end').map((c) => (c as { projectId: string }).projectId)
  if (new Set(ends).size !== ends.length) return null
  return out
}

export function changeKey(c: UnitChange): string {
  return c.kind === 'model' ? `model:${c.share}` : c.kind === 'end' ? `end:${c.projectId}` : `people:${c.tool}:${c.people}`
}

export interface UnitChangeSeriesMonth {
  month: string
  kind: 'actual' | 'forecast'
  actualUsd: number | null
  spendIncomplete?: true
  baseUsd: number | null
  withChangesUsd: number | null
  budgetUsd: number | null
}

export interface UnitChangeChoice {
  value: string
  label: string
  monthlyUsd: number
  people: number | null
  on: boolean
}

export interface UnitChangeOffer {
  key: string
  kind: 'model-share' | 'project-end' | 'more-people' | 'microsoft-limit'
  title: string
  detail: string
  who: string
  fromMonth: string | null
  inBars: boolean
  choices: UnitChangeChoice[]
  unavailable: string | null
}

export interface UnitChanges {
  unit: { id: string; name: string }
  month: string
  today: string
  sentence: string
  forecast: { available: boolean; reason: string | null }
  series: UnitChangeSeriesMonth[]
  offers: UnitChangeOffer[]
  applied: string[]
  anyOn: boolean
  note: string
}

export const UNIT_CHANGES_NOTE =
  'Forecasts are estimates from recent usage. Trying a change here changes nothing in the product or at Microsoft.'
