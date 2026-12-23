export function isNavLinkActive(currentPath: string, linkTo: string): boolean {
  const target = (linkTo.split(/[?#]/, 1)[0] ?? '').replace(/\/+$/, '') || '/'
  const path = (currentPath.split(/[?#]/, 1)[0] ?? '').replace(/\/+$/, '') || '/'
  if (target === '/') return path === '/'
  return path === target || path.startsWith(`${target}/`)
}

const MICROSOFT_PAGE = '/finops/microsoft'

// why(rbac): region admins and finance grant holders open the Microsoft page from Reporting and have no FinOps tab, so for them it counts as a Reporting page.
export function navPathFor(currentPath: string, hasFinopsTab: boolean): string {
  return !hasFinopsTab && isNavLinkActive(currentPath, MICROSOFT_PAGE) ? '/reporting' : currentPath
}
