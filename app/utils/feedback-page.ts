import { matchAdminNavItem } from '#shared/nav/admin-nav'

const NAMES: Array<[RegExp, string]> = [
  [/^\/$/, 'Home'],
  [/^\/usage\/playbook$/, 'Playbook'],
  [/^\/usage(\/|$)/, 'My usage'],
  [/^\/projects$/, 'My projects'],
  [/^\/projects\/new$/, 'New project'],
  [/^\/projects\/request$/, 'Request a project'],
  [/^\/projects\//, 'Project page'],
  [/^\/inbox$/, 'Inbox'],
  [/^\/account$/, 'My account'],
  [/^\/help$/, 'How TokenScope works'],
  [/^\/assignments$/, 'Assignments'],
  [/^\/reporting(\/|$)/, 'Reporting'],
  [/^\/finops(\/|$)/, 'FinOps'],
]

export function feedbackPageName(path: string): string {
  const named = NAMES.find(([re]) => re.test(path))?.[1]
  if (named) return named
  const admin = path.startsWith('/admin') ? matchAdminNavItem(path) : null
  if (admin) return `Admin, ${admin.label}`
  return path.slice(0, 120)
}

// why(security): the path alone, never the query or the fragment.
export const feedbackPagePath = (path: string): string => path.split(/[?#]/)[0]!.slice(0, 300)
