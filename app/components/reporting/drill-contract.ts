import type { RouteLocationRaw } from 'vue-router'
import {
  teammateDrillAdmission,
  type DrillWindow,
  type ReportScopeGrants,
} from '#shared/auth/report-visibility'
import { utcMonthOf } from '#shared/reports/clock'

export interface DrillGrants {
  teammate: ReportScopeGrants['teammate']
  project: ReportScopeGrants['project']
}

export const NO_DRILL_GRANTS: DrillGrants = { teammate: false, project: 'membership' }

export interface DrillFrame {
  src: string | null
  month?: string | null
  from?: string | null
  to?: string | null
  today?: string | null
}

export type DrillTarget =
  | { kind: 'link'; to: RouteLocationRaw }
  | { kind: 'action' }

export function frameWindow(frame: DrillFrame): DrillWindow | null {
  if (frame.from && frame.to) return { from: frame.from, to: frame.to }
  const month = frame.month ?? (frame.today ? utcMonthOf(frame.today) : null)
  if (!month) return null
  return { from: `${month}-01`, to: `${month}-01` }
}

export function drillQuery(frame: DrillFrame): Record<string, string> {
  const q: Record<string, string> = {}
  if (frame.src) q.src = frame.src
  if (frame.month) q.month = frame.month
  if (frame.from) q.from = frame.from
  if (frame.to) q.to = frame.to
  return q
}

export function teammateDrillTarget(
  grants: DrillGrants,
  subject: {
    id: string | null
    isActive: boolean | undefined
    hasInScopeWindowRow?: boolean
    isProvisional: boolean | undefined
  },
  frame: DrillFrame,
): DrillTarget | null {
  const decision = teammateDrillAdmission(
    { grants },
    {
      id: subject.id,
      hasInScopeWindowRow: subject.hasInScopeWindowRow ?? true,
      // why(security): an absent fact must read as inactive/unconfirmed so a shadow identity gets no door.
      isActive: subject.isActive === true,
      isProvisional: subject.isProvisional !== false,
    },
    { src: frame.src, held: true },
    frameWindow(frame),
  )
  if (!decision.admit) return null
  return {
    kind: 'link',
    to: { path: `/reporting/teammate/${encodeURIComponent(subject.id!)}`, query: drillQuery(frame) },
  }
}

export function projectDrillTarget(
  grants: DrillGrants,
  code: string | null,
  frame: DrillFrame,
): DrillTarget | null {
  if (!code) return null
  if (grants.project !== 'member-in-scope' && grants.project !== 'region-wide') return null
  return {
    kind: 'link',
    to: { path: `/projects/${encodeURIComponent(code)}`, query: drillQuery(frame) },
  }
}

export function entryReportRoute(frame: DrillFrame): RouteLocationRaw {
  const query: Record<string, string> = {}
  if (frame.month) query.month = frame.month
  if (frame.from) query.from = frame.from
  if (frame.to) query.to = frame.to
  const src = frame.src ?? ''
  if (src.startsWith('cc:')) {
    query.scope = 'cost-centre'
    query.cc = src.slice(3)
  } else if (src.startsWith('region:')) {
    query.scope = 'region'
    query.region = src.slice('region:'.length)
  } else if (src === 'across') {
    query.scope = 'region'
    query.region = 'all'
  } else if (src === 'finance') {
    query.scope = 'finance'
  }
  return { path: '/reporting', query }
}

export function dimFact(
  dims: Record<string, string | null> | undefined,
  key: string,
): boolean | undefined {
  // why(security): absence stays undefined so the fail-closed default decides, not a false reading as confirmed.
  const raw = dims?.[key]
  return raw == null ? undefined : raw === 'true'
}
