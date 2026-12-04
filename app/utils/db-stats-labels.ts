export function statsWindowLabel(
  w: { databaseSince: string | null; available: boolean } | undefined,
  generatedAt: string,
): string {
  if (!w || !w.available) return 'The age of these counters could not be read.'
  if (!w.databaseSince) return 'These counters have never been reset.'
  const ms = Date.parse(generatedAt) - Date.parse(w.databaseSince)
  if (!Number.isFinite(ms)) return 'These counters have never been reset.'
  const clamped = Math.max(0, ms)
  const h = clamped / 3_600_000
  const age =
    h < 1
      ? `${Math.max(1, Math.round(clamped / 60_000))} min`
      : h < 48
        ? `${Math.round(h)} h`
        : `${Math.round(h / 24)} days`
  return `Counts below run back to the last database-wide reset, ${age} ago.`
}

export function analyzeLabel(r: { lastAnalyzed?: string | null; neverAnalyzed?: number; rowsChangedSinceAnalyze?: number }, generatedAt: string): string {
  if (r.neverAnalyzed === undefined && r.lastAnalyzed === undefined) return ''
  if (r.neverAnalyzed) return `NEVER analysed (${r.neverAnalyzed})`
  if (!r.lastAnalyzed) return 'never analysed'
  const ms = Date.parse(generatedAt) - Date.parse(r.lastAnalyzed)
  const h = Number.isFinite(ms) ? Math.max(0, ms) / 3_600_000 : NaN
  const age = !Number.isFinite(h) ? '?' : h < 48 ? `${Math.round(h)}h` : `${Math.round(h / 24)}d`
  const drift = r.rowsChangedSinceAnalyze ?? 0
  return drift > 0 ? `analysed ${age} ago · ${drift.toLocaleString('en-US')} rows since` : `analysed ${age} ago`
}

