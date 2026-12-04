interface ApiErrorShape {
  data?: {
    data?: { detail?: string }
    statusMessage?: string
    detail?: string
  }
  message?: string
}

export function isConfirmedRejection(err: unknown): boolean {
  const e = err as { statusCode?: number; status?: number; data?: unknown } | null | undefined
  const status = e?.statusCode ?? e?.status
  return typeof status === 'number' && status >= 400 && status < 500 && e?.data != null
}

export function mutationErrorDetail(err: unknown, rejectedFallback: string, unknown: string): string {
  return isConfirmedRejection(err) ? apiErrorDetail(err, rejectedFallback) : unknown
}

export function apiErrorDetail(err: unknown, fallback: string): string {
  const e = err as ApiErrorShape | null | undefined
  return (
    e?.data?.data?.detail ??
    e?.data?.statusMessage ??
    e?.data?.detail ??
    e?.message ??
    fallback
  )
}
