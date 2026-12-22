import { defineEventHandler, createError } from 'h3'
import { sql } from 'drizzle-orm'
import { requireAuth, requireRegionScope } from '../../../../auth/rbac'
import { isProjectManager } from '../../../../auth/org-roles'
import { isPlatformAdmin } from '../../../../../shared/auth/roles'
import { requestClock } from '../../../../utils/request-clock'
import { orgSubtreeScopePredicate } from '../../../../auth/org-subtree-scope'
import { withRequestRls } from '../../../../db/request-rls'
import { requireUuidParam } from '../../../../utils/require-uuid-param'
import { monthToDateWindow } from '../../../../utils/period'
import { completeOneProjectSpend, projectTotalUsd } from '../../../../usage/complete-spend'
import { m365IncompleteNote } from '../../../../../shared/usage/microsoft-surface'

export default defineEventHandler(async (event) => {
  const session = await requireAuth(event)
  const id = requireUuidParam(event, 'id', 'project id')
  const hasOrgRole =
    isPlatformAdmin(session.role) || session.role === 'manager' || session.role === 'admin'

  const window = monthToDateWindow()

  return await withRequestRls(event, async (tx) => {
    const isPm = await isProjectManager(tx, session.teammateId, id, requestClock(event).now)
    // why(security): a non-PM without an org role gets the same 403 whether or not the project exists.
    if (!isPm && !hasOrgRole) {
      throw createError({
        statusCode: 403,
        statusMessage: 'Forbidden',
        data: {
          type: 'https://tokenscope.example.com/errors/forbidden',
          title: 'Forbidden',
          status: 403,
          detail: "Only this project's managers, a manager in scope, or an admin can read its consumption.",
        },
      })
    }
    if (!isPm) {
      const projRows = await tx.execute<{ region_id: string }>(sql`
        SELECT region_id::text AS region_id FROM project WHERE id = ${id}::uuid LIMIT 1
      `)
      const proj = [...projRows][0]
      if (!proj) {
        throw createError({ statusCode: 404, statusMessage: 'Project not found' })
      }
      // why(rbac): a region-scoped admin is bounded to the project region; managers are bounded by their own scope instead.
      if (session.role !== 'manager') {
        await requireRegionScope(event, proj.region_id)
      }

      const admitted = await tx.execute<{ ok: number }>(sql`
        SELECT 1 AS ok
          FROM project p
          JOIN org_unit cou ON cou.id = p.cost_owning_unit_id
         WHERE p.id = ${id}::uuid
           AND ${orgSubtreeScopePredicate('cou')}
         LIMIT 1
      `)
      if ([...admitted].length === 0) {
        return { project_id: id, total_cost_usd: '0.00', total_tokens: 0, reconciled_cost_usd: '0.00' }
      }
    }

    const spend = await completeOneProjectSpend(tx, id, window)
    return {
      project_id: id,
      total_cost_usd: projectTotalUsd(spend).toFixed(2),
      total_tokens: spend.tokens,
      reconciled_cost_usd: spend.reconciledUsd.toFixed(2),
      ...(spend.unpricedLeftOut ? { lower_bound: true as const } : {}),
      ...(m365IncompleteNote(spend.m365?.unpricedMonths)
        ? { dollars_incomplete: m365IncompleteNote(spend.m365?.unpricedMonths) }
        : {}),
    }
  })
})
