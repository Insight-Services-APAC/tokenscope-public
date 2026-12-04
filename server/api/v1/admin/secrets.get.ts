import { defineEventHandler } from 'h3'
import { requireMailAdmin, secretLastSet, vaultProblem } from '../../../utils/mail-admin'
import { withRequestRls } from '../../../db/request-rls'
import { ADMIN_SETTABLE_SECRETS } from '../../../../shared/secrets/allow-list'
import { secretMeta, writerStatus } from '../../../secrets/vault'

export default defineEventHandler(async (event) => {
  await requireMailAdmin(event)
  const w = writerStatus()
  try {
    const secrets = await withRequestRls(event, async (tx) => {
      const out = []
      for (const s of ADMIN_SETTABLE_SECRETS) {
        const meta = await secretMeta(s.name)
        const last = await secretLastSet(tx, s.name, meta)
        out.push({
          name: s.name,
          usedFor: s.usedFor,
          set: meta.set,
          lastSetAt: last.lastSetAt,
          lastSetBy: last.lastSetBy,
          generatable: s.generatable,
          rotateWarning: s.rotateWarning,
        })
      }
      return out
    })
    return { writable: w.writable, reason: w.reason, secrets }
  } catch (e) {
    return vaultProblem(e)
  }
})
