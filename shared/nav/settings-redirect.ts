export const SETTINGS_ANCHOR_REDIRECTS: Record<string, string> = {
  'report-visibility': '/admin/policies/report-access',
  reporting: '/admin/policies/report-access',
  governance: '/admin/policies/detection-thresholds',
  'governance-dials': '/admin/policies/detection-thresholds',
  detection: '/admin/policies/detection-thresholds',
  'detection-thresholds': '/admin/policies/detection-thresholds',
  lifecycle: '/admin/policies/project-lifecycle',
  'project-lifecycle': '/admin/policies/project-lifecycle',
  directory: '/admin/policies/directory-exclusions',
  'directory-exclusions': '/admin/policies/directory-exclusions',
}

export const SETTINGS_DEFAULT_REDIRECT = '/admin/system'

export function settingsRedirectFor(hash: string | null | undefined): string {
  const key = (hash ?? '').replace(/^#/, '').trim().toLowerCase()
  return SETTINGS_ANCHOR_REDIRECTS[key] ?? SETTINGS_DEFAULT_REDIRECT
}
