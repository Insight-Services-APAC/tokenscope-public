export function warningFromError(e: unknown): string | null {
  const w = (e as { data?: { data?: { warning?: unknown } } })?.data?.data?.warning
  return typeof w === 'string' ? w : null
}
