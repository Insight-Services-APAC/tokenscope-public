import type { PreviewFeature, PreviewSwitches } from '../../shared/preview-features'

export function workerVisible(entry: { name: string; preview?: PreviewFeature }, switches: PreviewSwitches): boolean {
  return entry.preview === undefined || switches[entry.preview]
}

export function redactHiddenWorkers(result: unknown, hidden: readonly string[]): unknown {
  if (hidden.length === 0 || !result || typeof result !== 'object' || Array.isArray(result)) return result
  const r = result as Record<string, unknown>
  const conditions = r.conditions
  if (!conditions || typeof conditions !== 'object' || Array.isArray(conditions)) return result
  const hiddenKeys = new Set(hidden.map((n) => `worker:${n}`))
  return {
    ...r,
    conditions: Object.fromEntries(Object.entries(conditions as Record<string, unknown>).filter(([k]) => !hiddenKeys.has(k))),
  }
}
