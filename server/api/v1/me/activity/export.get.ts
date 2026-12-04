import { defineEventHandler, getValidatedQuery, setHeader } from 'h3'
import { requireAuth } from '../../../../auth/rbac'
import { withRequestRls } from '../../../../db/request-rls'
import { previewSwitches } from '../../../../db/preview-features'
import { csvEscape } from '../../../../utils/csv-escape'
import { fetchActivityForExport } from '../../../../usage/activity-list'
import { requestClock } from '../../../../utils/request-clock'
import { ACTIVITY_CSV_COLUMNS, ActivityExportQuery } from '#shared/schemas/activity'

export default defineEventHandler(async (event) => {
  const session = await requireAuth(event)
  const { limit, ...filters } = await getValidatedQuery(event, (d) => ActivityExportQuery.parse(d))

  const rows = await withRequestRls(
    event,
    async (tx) => {
      const on = await previewSwitches(tx)
      return fetchActivityForExport(
        tx,
        session.teammateId,
        filters,
        limit,
        requestClock(event).today,
        on['ai-budget'],
        on['m365-copilot'],
      )
    },
    { isolationLevel: 'repeatable read' },
  )

  const hasM365 = rows.some((r) => r.kind === 'm365-session')
  const lines = [
    (hasM365 ? [...ACTIVITY_CSV_COLUMNS, 'credits'] : [...ACTIVITY_CSV_COLUMNS]).join(','),
    ...rows.map((r) =>
      [
        csvEscape(r.kind),
        csvEscape(r.id),
        csvEscape(r.day),
        csvEscape(r.kind === 'session' || r.kind === 'm365-session' ? (r.ts_last ?? '') : ''),
        csvEscape(r.tool),
        csvEscape(r.project_code ?? ''),
        csvEscape(r.project_display_name ?? ''),
        csvEscape(r.activity ?? ''),
        r.tokens === null ? '' : String(r.tokens),
        'dollars_incomplete' in r && r.dollars_incomplete ? '' : r.cost_usd,
        ...(hasM365 ? [r.kind === 'm365-session' ? r.credits : ''] : []),
      ].join(','),
    ),
  ]

  setHeader(event, 'content-type', 'text/csv; charset=utf-8')
  setHeader(event, 'content-disposition', 'attachment; filename="tokenscope-activity.csv"')
  return lines.join('\n') + '\n'
})
