import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

export const REPO_ROOT = fileURLToPath(new URL('../../', import.meta.url))
const ADMIN_ROUTES_DIR = join(REPO_ROOT, 'server/api/v1/admin')

export function adminWriteRoutes(): string[] {
  return readdirSync(ADMIN_ROUTES_DIR, { recursive: true, encoding: 'utf8' })
    .filter((f) => /\.(post|put|patch|delete)\.ts$/.test(f))
    .sort()
}

export const adminRouteSource = (route: string): string => readFileSync(join(ADMIN_ROUTES_DIR, route), 'utf8')

export const loadAdminRoute = async (route: string): Promise<(event: unknown) => Promise<unknown>> =>
  ((await import(join(ADMIN_ROUTES_DIR, route))) as { default: (event: unknown) => Promise<unknown> }).default

export function adminRouteMethod(route: string): string {
  return /\.(post|put|patch|delete)\.ts$/.exec(route)![1]!.toUpperCase()
}

const code = (source: string): string =>
  source
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/(^|\s)\/\/.*$/gm, '$1')
    .replace(/^import[\s\S]*?from\s+['"][^'"]+['"];?$/gm, '')

const calls = (source: string, name: string): boolean => new RegExp(`(?<![\\w.])${name}\\(`).test(code(source))

export const DIRECT_REGION_CHECKS = ['requireRegionScope', 'requireRegionScopeOrNotFound'] as const

export const REGION_CHECK_HELPERS: Record<string, string> = {
  requireActivityScope: 'server/auth/activity-scope.ts',
  loadAdminAgent: 'server/agent-cost/admin-links.ts',
  loadLinkableProject: 'server/agent-cost/admin-links.ts',
  resolveRateCardTarget: 'server/admin/rate-card-target.ts',
  assertProjectScopeOrManager: 'server/auth/project-authority.ts',
  placeTeammate: 'server/db/place-teammate.ts',
}

export function regionChecksIn(source: string): string[] {
  return [...DIRECT_REGION_CHECKS, ...Object.keys(REGION_CHECK_HELPERS)].filter((name) => calls(source, name))
}

export const ADMIN_ONLY = 'Only an Admin can call it: a region admin is refused with 403 before anything is read.'

// why(security): the unit test calls every ADMIN_ONLY route as a region admin; the integration test calls all the others against another region's rows.
export const NO_REGION_CHECK: Record<string, string> = {
  'feedback/[id].patch.ts': ADMIN_ONLY,
  'feedback/[id]/issue.put.ts': ADMIN_ONLY,
  'feedback/[id]/picture.post.ts': ADMIN_ONLY,
  'settings/feedback.put.ts': ADMIN_ONLY,
  'settings/feedback/check.post.ts': ADMIN_ONLY,
  ...Object.fromEntries(
    [
      'base-allowance.delete.ts',
      'base-allowance.put.ts',
      'classification/rules.post.ts',
      'classification/rules/[id].delete.ts',
      'classification/rules/[id].patch.ts',
      'classification/rules/order.put.ts',
      'classification/switch.put.ts',
      'diagnostics/governance-unresolved/recheck.post.ts',
      'diagnostics/provider-wire-shape.post.ts',
      'diagnostics/secret-writer.post.ts',
      'diagnostics/telemetry-recovery.post.ts',
      'directory-exclusions/[id].delete.ts',
      'directory-exclusions/index.post.ts',
      'directory-region-rules.post.ts',
      'governance-cutover/activate.post.ts',
      'governance-cutover/preflight.post.ts',
      'governance-cutover/rollback.post.ts',
      'mail.put.ts',
      'mail/test.post.ts',
      'org-setup/dismissals.post.ts',
      'org-setup/preview.post.ts',
      'org-setup/settings.put.ts',
      'org-setup/units.post.ts',
      'placement-check/apply-set.post.ts',
      'placement-check/apply.post.ts',
      'placement-check/cycle.post.ts',
      'placement-check/pass.post.ts',
      'placement-check/preview.post.ts',
      'project-managers/[id]/revoke.post.ts',
      'project-managers/index.post.ts',
      'provider-retention/check.post.ts',
      'rate-cards/held/[id].post.ts',
      'reconciliation/anthropic/discover.post.ts',
      'reconciliation/backfill.post.ts',
      'reconciliation/enterprises.post.ts',
      'reconciliation/enterprises/[id].delete.ts',
      'reconciliation/enterprises/[id].patch.ts',
      'reconciliation/enterprises/[id]/copilot-bill-repull.post.ts',
      'reconciliation/enterprises/[id]/copilot-rate-plans.post.ts',
      'reconciliation/github/coverage-recheck.post.ts',
      'reconciliation/github/discover-orgs.post.ts',
      'reconciliation/openai/verify.post.ts',
      'regions.post.ts',
      'regions/[id].delete.ts',
      'regions/[id].patch.ts',
      'regions/[id]/leaders.post.ts',
      'regions/[id]/leaders/[leaderId].delete.ts',
      'report-access/[id].delete.ts',
      'report-access/index.post.ts',
      'reporting-lines/setting.put.ts',
      'reporting-snapshots/[month]/close.post.ts',
      'secrets/[name].put.ts',
      'settings/client-connection.put.ts',
      'settings/financial-year.put.ts',
      'settings/preview-features.put.ts',
      'settings/project-lifecycle.put.ts',
      'settings/topup-warning.put.ts',
      'system-clients/[id]/revoke.post.ts',
      'system-clients/index.post.ts',
      'users/[id]/region.patch.ts',
      'users/bulk-region.post.ts',
      'workers/[name]/run.post.ts',
      'workers/enablement.put.ts',
    ].map((route) => [route, ADMIN_ONLY]),
  ),
  'usage-flags/[id]/resolve.post.ts':
    "The flag is read with the caller's own region in the WHERE clause, so another region's flag answers 404.",
  'alerts/send.post.ts':
    "The alert is read through visibleCondition, which gives a region admin their own region's alerts only, and the recipient is read with the caller's own region in the WHERE clause; both answer 404.",
}
