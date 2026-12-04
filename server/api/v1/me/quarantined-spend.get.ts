import { defineEventHandler } from 'h3'
import { requireAuth } from '../../../auth/rbac'
import { withRequestRls } from '../../../db/request-rls'
import { getMyQuarantinedSpend } from '../../../utils/me-queries'

export default defineEventHandler(async (event) => {
  const session = await requireAuth(event)
  const sessions = await withRequestRls(event, async (tx) =>
    getMyQuarantinedSpend(tx, session.teammateId),
  )
  return {
    sessions,
    total: sessions.length,
    note: 'Unverified spend — claims an instance with no covering emit heartbeat. Informational, pending reconciliation; nothing is revoked or deleted.',
  }
})
