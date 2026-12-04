import { createError, defineEventHandler, getValidatedQuery } from 'h3'
import { z } from 'zod'
import { requireAuth } from '../../../auth/rbac'
import { withRequestRls } from '../../../db/request-rls'
import { listForViewer } from '../../../alerts'
import { ALERT_MENUS, ALERT_MENU_PAGES } from '../../../../shared/alerts/menus'

const Query = z.object({ menu: z.enum(ALERT_MENUS) })

export default defineEventHandler(async (event) => {
  await requireAuth(event)
  const q = await getValidatedQuery(event, (d) => {
    const r = Query.safeParse(d)
    if (!r.success) throw createError({ statusCode: 400, statusMessage: 'Unknown menu' })
    return r.data
  })
  const lines = await withRequestRls(event, (tx) => listForViewer(tx, q.menu))
  return { menu: q.menu, title: ALERT_MENU_PAGES[q.menu].title, lines }
})
