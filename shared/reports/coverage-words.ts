import type { ReportCoverageMeta } from './types'

export function coverageDescriptor(c: ReportCoverageMeta | null | undefined): string {
  if (!c?.applicable) return ''
  if (c.denominator != null) return `Covers ${c.connected} of ${c.denominator} GitHub organisations.`
  return c.stale
    ? 'The count of GitHub organisations is out of date. An admin can refresh it under Admin, Providers.'
    : "We could not count this company's GitHub organisations, so we cannot say how many of them this figure covers."
}

export function coverageHasGap(c: ReportCoverageMeta | null | undefined): boolean {
  return !!c?.applicable && c.denominator != null && c.connected < c.denominator
}
