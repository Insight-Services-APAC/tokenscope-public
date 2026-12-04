import { defineEventHandler } from 'h3'
import { assertSameOrigin } from '../../../../auth/csrf'
import { requireMailAdmin } from '../../../../utils/mail-admin'
import { probeWriter } from '../../../../secrets/vault'

export default defineEventHandler(async (event) => {
  await requireMailAdmin(event)
  assertSameOrigin(event)
  return probeWriter()
})
