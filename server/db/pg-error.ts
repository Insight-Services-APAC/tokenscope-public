export function pgErrorTable(err: unknown): string | undefined {
  if (typeof err !== 'object' || err === null) return undefined
  for (const e of [err, (err as { cause?: unknown }).cause]) {
    const t = typeof e === 'object' && e !== null ? (e as { table_name?: unknown }).table_name : undefined
    if (typeof t === 'string' && t) return t
  }
  return undefined
}

export function pgErrorCode(err: unknown): string | undefined {
  if (typeof err !== 'object' || err === null) return undefined
  const top = (err as { code?: unknown }).code
  if (typeof top === 'string') return top
  const cause = (err as { cause?: unknown }).cause
  if (typeof cause === 'object' && cause !== null) {
    const inner = (cause as { code?: unknown }).code
    if (typeof inner === 'string') return inner
  }
  return undefined
}
