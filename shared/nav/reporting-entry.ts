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

function beforeAdmin(base: readonly NavLink[], entry: NavLink): NavLink[] {
  const adminIdx = base.findIndex((l) => l.to === '/admin')
  return adminIdx === -1
    ? [...base, entry]
    : [...base.slice(0, adminIdx), entry, ...base.slice(adminIdx)]
}

export function withReportingEntry(
  base: readonly NavLink[],
  verdict: ReportingVerdict | null | undefined,
): NavLink[] {
  const entry = reportingNavEntry(verdict)
  return entry ? beforeAdmin(base, entry) : [...base]
}

// why(rbac): the server says who holds FinOps access; anything but true, an older session payload included, shows no link.
export function withFinopsEntry(base: readonly NavLink[], opens: boolean | null | undefined): NavLink[] {
  return opens === true ? beforeAdmin(base, { to: '/finops', label: 'FinOps' }) : [...base]
}
