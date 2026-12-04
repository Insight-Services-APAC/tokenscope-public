export type ModelFamily = 'fable' | 'opus' | 'sonnet' | 'haiku' | 'gpt' | 'other'

export interface ModelDisplay {
  label: string
  family: ModelFamily
}

const CLAUDE_FAMILIES: ReadonlyArray<{ key: Exclude<ModelFamily, 'gpt' | 'other'>; name: string }> = [
  { key: 'fable', name: 'Fable' },
  { key: 'opus', name: 'Opus' },
  { key: 'sonnet', name: 'Sonnet' },
  { key: 'haiku', name: 'Haiku' },
]

function versionAfter(segments: string[], familyIdx: number): string {
  const nums: string[] = []
  for (const seg of segments.slice(familyIdx + 1)) {
    if (!/^\d+$/.test(seg)) break
    if (seg.length >= 8) break
    nums.push(seg)
  }
  return nums.join('.')
}

function versionBefore(segments: string[], familyIdx: number): string {
  return segments.slice(1, familyIdx).filter((s) => /^\d+$/.test(s) && s.length < 8).join('.')
}

export function modelDisplay(modelId: string): ModelDisplay {
  const id = (modelId || '').toLowerCase().trim()
  if (!id) return { label: '—', family: 'other' }

  const claudeIdx = id.indexOf('claude')
  if (claudeIdx >= 0) {
    const segments = id.slice(claudeIdx).split('-')
    for (const fam of CLAUDE_FAMILIES) {
      const idx = segments.indexOf(fam.key)
      if (idx >= 0) {
        const v = versionAfter(segments, idx) || versionBefore(segments, idx)
        return { label: v ? `${fam.name} ${v}` : fam.name, family: fam.key }
      }
    }
  }

  const gpt = /(?:^|[./:])gpt[-_]?([a-z0-9.-]*)/.exec(id)
  if (gpt) {
    const v = (gpt[1] ?? '').replace(/-/g, '.').replace(/\.$/, '')
    return { label: v ? `GPT-${v}` : 'GPT', family: 'gpt' }
  }

  return { label: modelId, family: 'other' }
}

export function mergeByModelLabel<T>(
  rows: readonly T[],
  id: (r: T) => string,
  usd: (r: T) => number,
): { label: string; value: number; rawIds: string[] }[] {
  const byLabel = new Map<string, { label: string; value: number; rawIds: string[] }>()
  for (const r of rows) {
    const label = modelDisplay(id(r)).label
    const hit = byLabel.get(label)
    if (hit) {
      hit.value += usd(r)
      if (!hit.rawIds.includes(id(r))) hit.rawIds.push(id(r))
    } else byLabel.set(label, { label, value: usd(r), rawIds: [id(r)] })
  }
  return [...byLabel.values()].sort((a, b) => b.value - a.value)
}

export interface ModelSlice {
  model: string
  tokens: number
  cost_usd: string
}

export function dominantModel(byModel: ModelSlice[]): { model: string; share: number } | null {
  if (!byModel.length) return null
  const totalCost = byModel.reduce((a, m) => a + Number(m.cost_usd), 0)
  const totalTokens = byModel.reduce((a, m) => a + m.tokens, 0)
  const top = byModel[0]!
  const share =
    totalCost > 0
      ? Number(top.cost_usd) / totalCost
      : totalTokens > 0
        ? top.tokens / totalTokens
        : 1
  return { model: top.model, share }
}

export function modelMixTitle(byModel: ModelSlice[]): string {
  const totalCost = byModel.reduce((a, m) => a + Number(m.cost_usd), 0)
  return byModel
    .map((m) => {
      const pct = totalCost > 0 ? Math.round((Number(m.cost_usd) / totalCost) * 100) : null
      return `${modelDisplay(m.model).label}${pct != null ? ` · ${pct}%` : ''} · $${m.cost_usd}`
    })
    .join('\n')
}

export function useModelDisplay() {
  return { modelDisplay, dominantModel, modelMixTitle }
}
