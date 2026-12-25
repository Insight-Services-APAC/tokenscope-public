import { AI_TOOL_LABEL, aiToolClassOf } from '#shared/usage/me-ai-budget'
import type { ProjectOutlookResponse } from '#shared/schemas/project-outlook'
import type { SpendCube } from '#shared/schemas/my-month'
import type { KitBarRow } from '../../kit/KitBars.vue'
import { kindLabel } from '#shared/format/kind-label'
import { toolColour } from '../../usage/tool-colours'
import type { ProjectResp } from './team'

// why(invariant): the viewer's own row reads "Me"; who else is named is the server's rule, so no name is added here.
export function cubeForMe(cube: SpendCube, me: string | null): SpendCube {
  return { ...cube, people: cube.people.map((p) => (p.key === me ? { ...p, label: 'Me' } : p)) }
}

const bar = (key: string, label: string, usd: number, floor: boolean, colour: string): KitBarRow => ({ key, label, usd, colour, ...(floor ? { at_least: true } : {}) })

// why(invariant): without a cube the three lists are the outlook's and the team's own, so names follow the same rule as ever.
export function listsFrom(o: ProjectOutlookResponse | null, data: ProjectResp, me: string | null) {
  const people = data.team.members.map((m) => ({
    ...bar(m.teammate_id, m.teammate_id === me ? 'Me' : (m.display_name ?? m.email), Number(m.cost_usd), m.lower_bound === true, m.teammate_id === me ? 'var(--use)' : 'var(--use-muted)'),
    ...(m.teammate_id === me ? { keep: true } : {}),
  }))
  if (data.team.others) people.push({ ...bar('__others__', 'Other people', Number(data.team.others.cost_usd), data.team.others.lower_bound === true, 'var(--tool-other)'), keep: true })
  const tools = new Map<string, KitBarRow>()
  for (const t of o?.by_tool ?? []) {
    const key = aiToolClassOf(t.tool)
    const row = tools.get(key) ?? bar(key, AI_TOOL_LABEL[key], 0, false, toolColour(key))
    tools.set(key, { ...row, usd: (Math.round(row.usd * 100) + Math.round(Number(t.total_usd) * 100)) / 100, ...(t.lower_bound ? { at_least: true } : {}) })
  }
  const kinds = (o?.by_kind ?? []).map((k) => bar(k.activity ?? '__none__', kindLabel(k.label), Number(k.cost_usd), k.lower_bound === true, k.activity === null ? 'var(--line-past)' : 'var(--use)'))
  const bySize = (a: KitBarRow, b: KitBarRow) => b.usd - a.usd
  return { person: people.sort((a, b) => Number(a.key === '__others__') - Number(b.key === '__others__') || bySize(a, b)), tool: [...tools.values()].sort(bySize), kind: kinds.sort(bySize) }
}
