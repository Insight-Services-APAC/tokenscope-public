// why(rls): signed out by design, the stop link is the only credential, so a refused link reads the install's mail setting with no RLS lane (allowlisted in check-handler-rls-context).
import { defineEventHandler, getQuery } from 'h3'
import { readSecret } from '../../../secrets/vault'
import { getDb } from '../../../db'
import { resolveMailStatus } from '../../../alerts/mail/settings'
import { verifyStopToken } from '../../../alerts/mail/stop-link'
import { stopWhatLabel } from '../../../../shared/alerts/mail'

// why(invariant): a link that cannot be used points the reader to My account, Email only when this install sends mail, so the answer carries whether it does, and an unreachable vault asks to try again rather than saying there is no email
async function refused(state: 'invalid' | 'expired') {
  try {
    const mail = await resolveMailStatus(getDb(), { values: false })
    if (mail.status === 'vault-unreachable') return { state: 'try-again' as const }
    return { state, mail: mail.status === 'configured' }
  } catch {
    return { state: 'try-again' as const }
  }
}

export default defineEventHandler(async (event) => {
  let stopSecret: string | null
  try {
    stopSecret = await readSecret('mail-stop-link-secret')
  } catch {
    return { state: 'try-again' as const }
  }
  if (!stopSecret || stopSecret.length < 32) return refused('invalid')
  const t = getQuery(event).t
  const check = verifyStopToken(stopSecret, typeof t === 'string' ? t : undefined, new Date())
  if (!check.ok) return refused(check.reason)
  return { state: 'valid' as const, what: stopWhatLabel(check.what) }
})
