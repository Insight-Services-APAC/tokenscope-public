export interface ReportingVerdict {
  visible: boolean
  scope: 'cost-centre' | null
}

export interface NavLink {
  to: string
  label: string
  disabled?: boolean
}

export function reportingNavEntry(verdict: ReportingVerdict | null | undefined): NavLink | null {
  if (!verdict?.visible) return null
  return {
    to: verdict.scope ? `/reporting?scope=${verdict.scope}` : '/reporting',
    label: 'Reporting',
  }
}

export function withReportingEntry(
  base: readonly NavLink[],
  verdict: ReportingVerdict | null | undefined,
): NavLink[] {
  const entry = reportingNavEntry(verdict)
  if (!entry) return [...base]
  const adminIdx = base.findIndex((l) => l.to === '/admin')
  return adminIdx === -1
    ? [...base, entry]
    : [...base.slice(0, adminIdx), entry, ...base.slice(adminIdx)]
}
