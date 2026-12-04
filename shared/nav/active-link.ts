export function isNavLinkActive(currentPath: string, linkTo: string): boolean {
  const target = (linkTo.split(/[?#]/, 1)[0] ?? '').replace(/\/+$/, '') || '/'
  const path = (currentPath.split(/[?#]/, 1)[0] ?? '').replace(/\/+$/, '') || '/'
  if (target === '/') return path === '/'
  return path === target || path.startsWith(`${target}/`)
}
