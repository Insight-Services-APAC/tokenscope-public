export type MailRefusalReason = 'temporary' | 'auth' | 'sender' | 'unreachable' | 'message'

export const RUN_STOPPING_REASONS: readonly MailRefusalReason[] = ['temporary', 'auth', 'sender', 'unreachable']

export class MailRefusal extends Error {
  replyCode?: string
  // why(invariant): a "not now" to one recipient is about that address until it repeats; a "not now" to the login, the sender or the connection is about the route.
  oneRecipient = false
  constructor(
    readonly reason: MailRefusalReason,
    // why(security): detail is a status or error code only; the relay's reply text can echo the address or a credential.
    readonly detail: string,
    route: 'acs' | 'smtp',
  ) {
    super(`${route === 'acs' ? 'Communication Services' : 'the mail relay'} refused the mail (${reason}): ${detail}`)
    this.name = 'MailRefusal'
  }
}

export function stopsTheRun(e: unknown): e is MailRefusal {
  return e instanceof MailRefusal && !e.oneRecipient && RUN_STOPPING_REASONS.includes(e.reason)
}

export function setsTheMailAside(e: unknown): e is MailRefusal {
  return e instanceof MailRefusal && e.oneRecipient && e.reason === 'temporary'
}

function numericCode(e: MailRefusal): string | null {
  if (e.replyCode && /^\d{3}( \d\.\d{1,3}\.\d{1,3})?$/.test(e.replyCode)) return e.replyCode
  const m = /^(?:HTTP|SMTP) (\d{3})\b/.exec(e.detail)
  return m ? m[1]! : null
}

function meaning(e: MailRefusal): string {
  const acs = e.message.startsWith('Communication Services')
  const code = numericCode(e)
  if (e.reason === 'auth') {
    return acs ? 'the app\'s identity is not allowed to send through Communication Services' : 'the relay refused the account or password'
  }
  if (e.reason === 'sender') return acs ? 'the sender address is not allowed' : 'the relay does not allow this sender address'
  if (e.reason === 'temporary') return acs ? 'the service asked to try later' : 'the relay asked to try later'
  if (e.reason === 'unreachable') return /ETLS/.test(e.detail) ? 'TLS to the relay failed' : 'could not connect (refused or timed out)'
  return code ? 'the mail service refused the message (other)' : 'the mail route refused the message (other)'
}

export function testEmailAnswer(e: MailRefusal): string {
  const code = numericCode(e)
  return code ? `${code}: ${meaning(e)}` : meaning(e)
}
