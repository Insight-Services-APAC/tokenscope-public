export const ROLES = ['developer', 'manager', 'admin', 'finance', 'global-finops', 'platform-admin'] as const
export type Role = (typeof ROLES)[number]

export function isRole(value: string): value is Role {
  return (ROLES as readonly string[]).includes(value)
}

export function isPlatformAdmin(role: string): boolean {
  return role === 'platform-admin'
}

// why(rls): the string global-finops in rls.ts and worker-db.ts is an RLS scope value that platform-admin maps onto, not the retired role; keep it.

export const ADMIN_ROLES = ['admin', 'platform-admin'] as const

export const ORG_WIDE_ROLES = ['platform-admin'] as const

export function isAdminRole(role: string | null | undefined): boolean {
  return !!role && (ADMIN_ROLES as readonly string[]).includes(role)
}

export const RETIRED_ROLES = ['finance', 'global-finops'] as const

export function isRetiredRole(role: string | null | undefined): boolean {
  return !!role && (RETIRED_ROLES as readonly string[]).includes(role)
}

export function isOrgWideRole(role: string | null | undefined): boolean {
  return !!role && (ORG_WIDE_ROLES as readonly string[]).includes(role)
}

export const REPORTING_ROLES = ['manager', 'admin', 'platform-admin'] as const

export function isReportingRole(role: string | null | undefined): boolean {
  return !!role && (REPORTING_ROLES as readonly string[]).includes(role)
}

export const UNGRANTABLE_ROLES = [...RETIRED_ROLES, 'admin'] as const

export function isUngrantableRole(role: string | null | undefined): boolean {
  return !!role && (UNGRANTABLE_ROLES as readonly string[]).includes(role)
}

export const SELECTABLE_ROLES: readonly Role[] = ROLES.filter((r) => !isUngrantableRole(r))

export const ROLE_LABELS: Record<Role, string> = {
  developer: 'Developer',
  manager: 'Manager',
  admin: 'Region admin (retired)',
  finance: 'Finance (retired)',
  'global-finops': 'Global finance (retired)',
  'platform-admin': 'Admin',
}

// why(invariant): no account can hold these; audit rows still name them.
const FORMER_ROLE_LABELS: Record<string, string> = { finops: 'FinOps (retired)' }

export const ROLE_CAPABILITIES: Partial<Record<Role, string>> = {
  developer: "A Developer sees their own usage, their projects and their region's report.",
  manager: 'A Manager also sees reports on the people and teams in their part of the organisation.',
  'platform-admin':
    "An Admin can change anyone's role and placement and every policy, in every region, and sees every report.",
}

export function roleWithArticle(role: string | null | undefined): string {
  const label = roleLabel(role)
  return /^[AEIOU]/i.test(label) ? `an ${label}` : `a ${label}`
}

export function roleLabel(role: string | null | undefined): string {
  if (!role) return '—'
  return (ROLE_LABELS as Record<string, string>)[role] ?? FORMER_ROLE_LABELS[role] ?? role
}

export const DEMO_PERSONAS = [
  {
    key: 'developer',
    role: 'developer' as Role,
    email: 'demo-priya.iyer@example.com',
    displayName: 'Priya Iyer (demo)',
    landing: '/',
  },
  {
    key: 'manager',
    role: 'manager' as Role,
    email: 'demo-anil.verma@example.com',
    displayName: 'Anil Verma (demo)',
    landing: '/reporting?scope=region',
  },
  {
    key: 'admin',
    role: 'admin' as Role,
    email: 'demo-lena.park@example.com',
    displayName: 'Lena Park (demo)',
    landing: '/admin',
  },
  // why(security): the finance lens is a report_access_grant, never a role; an admin role here would make it an org-wide super-admin.
  {
    key: 'finance',
    role: 'developer' as Role,
    email: 'demo-mara.holloway@example.com',
    displayName: 'Mara Holloway (demo)',
    landing: '/reporting?scope=finance',
  },
  {
    key: 'cc-owner',
    role: 'developer' as Role,
    email: 'demo-owen.cole@example.com',
    displayName: 'Owen Cole (demo)',
    landing: '/reporting?scope=cost-centre',
  },
] as const

export type PersonaKey = (typeof DEMO_PERSONAS)[number]['key']

export function getPersona(key: string) {
  return DEMO_PERSONAS.find((p) => p.key === key)
}
