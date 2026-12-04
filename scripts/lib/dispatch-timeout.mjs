export function resolveTimeoutMs(raw, fallback, warn = console.warn) {
  if (raw == null || raw === '') return fallback
  const n = Number(raw)
  if (!Number.isFinite(n) || n <= 0) {
    warn(
      `[cron-trigger] ignoring invalid CRON_TRIGGER_TIMEOUT_MS=${JSON.stringify(raw)} — using ${fallback}ms`,
    )
    return fallback
  }
  return n
}
