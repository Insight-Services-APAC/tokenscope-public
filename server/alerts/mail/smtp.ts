import type { MailRoute, OutgoingMail } from './route'
import { MailRefusal } from './refusal'

const TIMEOUT_MS = 15_000

export interface SmtpSettings {
  host: string
  port: number
  username: string
  password: string
  from: string
  fromName: string
}

export interface SmtpTransport {
  sendMail(msg: {
    from: { name: string; address: string }
    to: string
    subject: string
    text: string
    html: string
    headers: Record<string, string>
  }): Promise<{ messageId?: string }>
  close?(): void
}

export type TransportFactory = (s: SmtpSettings) => Promise<SmtpTransport>

const nodemailerTransport: TransportFactory = async (s) => {
  const nodemailer = await import('nodemailer')
  return nodemailer.createTransport({
    host: s.host,
    port: s.port,
    secure: s.port === 465,
    requireTLS: s.port !== 465,
    auth: { user: s.username, pass: s.password },
    tls: { minVersion: 'TLSv1.2', servername: s.host },
    connectionTimeout: TIMEOUT_MS,
    greetingTimeout: TIMEOUT_MS,
    socketTimeout: TIMEOUT_MS,
    // why(provider): no pool, since a pooled transport retries a 421 on a new connection and hides "not now" from classifySmtpError.
    pool: false,
  })
}

const UNREACHABLE = new Set([
  'ECONNECTION', 'ETIMEDOUT', 'ESOCKET', 'EDNS', 'ETLS', 'ECONNREFUSED', 'ECONNRESET', 'EHOSTUNREACH',
  'ENETUNREACH', 'ENOTFOUND', 'EAI_AGAIN', 'EPIPE', 'ETIME', 'EGREETING',
  'EPROTOCOL',
])

const VERBS: Readonly<Record<string, string>> = { MAIL: 'MAIL FROM', RCPT: 'RCPT TO' }

export function classifySmtpError(e: unknown): MailRefusal {
  const err = (e ?? {}) as { code?: unknown; responseCode?: unknown; command?: unknown }
  const code = typeof err.code === 'string' ? err.code : ''
  const reply = typeof err.responseCode === 'number' ? err.responseCode : null
  const command = typeof err.command === 'string' ? err.command.toUpperCase() : ''
  const first = command.split(/[\s:]/)[0] ?? ''
  const verb = VERBS[first] ?? first
  const detail = reply ? `SMTP ${reply}${verb ? ` at ${verb}` : ''}` : code || 'unknown error'
  if (reply !== null && reply >= 400 && reply < 500) {
    const later = new MailRefusal('temporary', detail, 'smtp')
    // why(provider): 421 closes the connection whatever the command (RFC 5321 4.2.1), so it is never about one recipient.
    later.oneRecipient = verb === 'RCPT TO' && reply !== 421
    return later
  }
  if (code === 'EAUTH' || reply === 535 || reply === 534 || reply === 530 || command.startsWith('AUTH')) {
    return new MailRefusal('auth', detail, 'smtp')
  }
  if (reply !== null && reply >= 500 && command.startsWith('MAIL')) return new MailRefusal('sender', detail, 'smtp')
  if (UNREACHABLE.has(code)) return new MailRefusal('unreachable', detail, 'smtp')
  return new MailRefusal('message', detail, 'smtp')
}

export function smtpRoute(s: SmtpSettings, opts: { transport?: TransportFactory } = {}): MailRoute {
  const factory = opts.transport ?? nodemailerTransport
  let transport: Promise<SmtpTransport> | null = null
  return {
    name: 'smtp',
    async send(mail: OutgoingMail, opts?: { detailed?: boolean }): Promise<string> {
      transport ??= factory(s)
      try {
        const info = await (await transport).sendMail({
          from: { name: s.fromName, address: s.from },
          to: mail.to,
          subject: mail.subject,
          text: mail.text,
          html: mail.html,
          headers: {
            'List-Unsubscribe': `<${mail.unsubscribeUrl}>`,
            'List-Unsubscribe-Post': 'List-Unsubscribe=One-Click',
          },
        })
        return info.messageId ?? 'accepted'
      } catch (e) {
        const refusal = classifySmtpError(e)
        if (opts?.detailed) {
          const err = (e ?? {}) as { response?: unknown; responseCode?: unknown }
          const m = typeof err.response === 'string' ? /^(\d{3})[ -](\d\.\d{1,3}\.\d{1,3})(?!\d)/.exec(err.response) : null
          const code = typeof err.responseCode === 'number' ? String(err.responseCode) : null
          refusal.replyCode = m ? `${m[1]} ${m[2]}` : (code ?? undefined)
        }
        throw refusal
      }
    },
    async close() {
      if (!transport) return
      const t = transport
      transport = null
      try {
        ;(await t).close?.()
      } catch {
        // the transport never opened; nothing to close
      }
    },
  }
}
