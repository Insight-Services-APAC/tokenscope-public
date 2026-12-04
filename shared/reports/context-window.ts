export const CONTEXT_UNBANDED_REASONS = ['before-collection'] as const
export type ContextUnbandedReason = (typeof CONTEXT_UNBANDED_REASONS)[number]

export const CONTEXT_UNBANDED_REASON_LABELS: Record<ContextUnbandedReason, string> = {
  'before-collection': 'not banded — before collection began',
}

export function compareContextBands(a: string, b: string): number {
  const lead = (s: string): number => {
    const m = /^(\d+(?:\.\d+)?)\s*([km])?/i.exec(s.trim())
    if (!m) return Number.NaN
    const unit = m[2]?.toLowerCase()
    return Number(m[1]) * (unit === 'k' ? 1e3 : unit === 'm' ? 1e6 : 1)
  }
  const la = lead(a)
  const lb = lead(b)
  if (Number.isFinite(la) && Number.isFinite(lb) && la !== lb) return la - lb
  return a < b ? -1 : a > b ? 1 : 0
}
