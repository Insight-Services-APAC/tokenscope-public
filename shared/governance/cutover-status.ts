export const CUTOVER_STATUSES = ['not_started', 'preflight_verified', 'activated', 'rolled_back'] as const
export type CutoverStatusKey = (typeof CUTOVER_STATUSES)[number]

export const CUTOVER_STATUS_LABELS: Record<CutoverStatusKey, string> = {
  not_started: 'Not started',
  preflight_verified: 'Preflight passed',
  activated: 'Active',
  rolled_back: 'Rolled back',
}

export function cutoverStatusLabel(status: string | null | undefined): string {
  return (CUTOVER_STATUS_LABELS as Record<string, string>)[status ?? ''] ?? 'Unknown'
}

export interface CutoverPreviewUnit {
  name: string
  verdict: 'billed' | 'tracked'
}

function accountName(u: { kind: string; provider: string; externalRef: string }): string {
  const provider = u.provider === 'anthropic' ? 'Anthropic' : u.provider === 'github' ? 'GitHub' : u.provider
  const what = u.kind === 'provider_enterprise' ? 'enterprise' : 'organisation'
  return `${provider} ${what} ${u.externalRef}`
}

export function cutoverPreview(snapshot: unknown): CutoverPreviewUnit[] {
  const units = (snapshot as { units?: unknown } | null | undefined)?.units
  if (!Array.isArray(units)) return []
  const out: CutoverPreviewUnit[] = []
  for (const u of units) {
    if (!u || typeof u !== 'object') continue
    const { kind, provider, externalRef, verdict } = u as Record<string, unknown>
    if (typeof kind !== 'string' || typeof provider !== 'string' || typeof externalRef !== 'string') continue
    if (verdict !== 'billed' && verdict !== 'tracked') continue
    out.push({ name: accountName({ kind, provider, externalRef }), verdict })
  }
  return out
}
