import { defineEventHandler } from 'h3'
import { requireMailAdmin, mailAdminView, vaultProblem } from '../../../utils/mail-admin'
import { withRequestRls } from '../../../db/request-rls'

export default defineEventHandler(async (event) => {
  await requireMailAdmin(event)
  try {
    return await withRequestRls(event, (tx) => mailAdminView(tx))
  } catch (e) {
    return vaultProblem(e)
  }
})
