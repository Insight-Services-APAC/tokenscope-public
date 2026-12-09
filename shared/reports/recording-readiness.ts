export type RecordingCheckId = 'days-settled' | 'anthropic-bill' | 'copilot-bill' | 'unmatched-spend' | 'placement'

export interface RecordingCheck {
  id: RecordingCheckId
  ok: boolean
  title: string
  detail: string | null
  link: { href: string; text: string }
}

export interface RecordingReadiness {
  month: string
  checks: RecordingCheck[]
}

export function readinessSummary(checks: readonly RecordingCheck[]): string {
  const passing = checks.filter((c) => c.ok).length
  return `${passing} of ${checks.length} checks pass.`
}
