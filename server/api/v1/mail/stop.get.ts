import { defineEventHandler, getQuery } from 'h3'
import { readSecret } from '../../../secrets/vault'
import { verifyStopToken } from '../../../alerts/mail/stop-link'
import { stopWhatLabel } from '../../../../shared/alerts/mail'

export default defineEventHandler(async (event) => {
  let stopSecret: string | null
  try {
    stopSecret = await readSecret('mail-stop-link-secret')
  } catch {
    return { state: 'try-again' as const }
  }
  if (!stopSecret || stopSecret.length < 32) return { state: 'invalid' as const }
  const t = getQuery(event).t
  const check = verifyStopToken(stopSecret, typeof t === 'string' ? t : undefined, new Date())
  if (!check.ok) return { state: check.reason }
  return { state: 'valid' as const, what: stopWhatLabel(check.what) }
})
