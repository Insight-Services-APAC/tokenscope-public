import { isRealUtcDay, type ActivityListResponse } from '#shared/schemas/activity'

export const ACTIVITY_PAGE_SIZE = 25

type QueryValue = string | null | undefined | (string | null)[]

export function initialActivityFilters(query: Record<string, QueryValue>): Record<string, string> {
  const qs = (k: string) => (typeof query[k] === 'string' ? (query[k] as string) : '')
  const project = qs('activity_project')
  const from = qs('activity_from')
  const to = qs('activity_to')
  const out: Record<string, string> = {}
  if (project) out.project = project
  const fromBad = !!from && !isRealUtcDay(from)
  const toBad = !!to && !isRealUtcDay(to)
  const order = !!from && !!to && from > to
  if (!fromBad && !toBad && !order) {
    if (from) out.from = from
    if (to) out.to = to
  }
  return out
}

export function useActivityFirstPage(opts: { join?: boolean } = {}) {
  const route = useRoute()
  const filters = initialActivityFilters(route.query)
  return useFetch<ActivityListResponse>('/api/v1/me/activity', {
    key: `me-activity-first:${route.path}:${JSON.stringify(filters)}`,
    query: { ...filters, limit: ACTIVITY_PAGE_SIZE },
    watch: false,
    dedupe: 'defer',
    immediate: !opts.join,
  })
}
