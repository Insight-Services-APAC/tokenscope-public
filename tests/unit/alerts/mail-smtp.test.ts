import { describe, it, expect, vi } from 'vitest'
import { smtpRoute, classifySmtpError, type SmtpSettings, type SmtpTransport } from '../../../server/alerts/mail/smtp'
import { MailRefusal, stopsTheRun, testEmailAnswer, setsTheMailAside } from '../../../server/alerts/mail/refusal'
import { mailStopReasonText } from '../../../shared/alerts/mail'

const created: Record<string, unknown>[] = []
vi.mock('nodemailer', () => ({
  default: {
    createTransport: (opts: Record<string, unknown>) => {
      created.push(opts)
      return { sendMail: async () => ({ messageId: '<real@relay>' }) }
    },
  },
  createTransport: (opts: Record<string, unknown>) => {
    created.push(opts)
    return { sendMail: async () => ({ messageId: '<real@relay>' }) }
  },
}))

const S: SmtpSettings = {
  host: 'smtp.example.com',
  port: 587,
  username: 'relay-account',
  password: 'p4ssw0rd-never-shown',
  from: 'noreply@example.com',
  fromName: 'TokenScope',
}
const MAIL = { to: 'me@example.com', subject: 'S', text: 'T', html: '<p>H</p>', unsubscribeUrl: 'https://ts.example/api/v1/mail/stop?t=1' }

function fake(impl: SmtpTransport['sendMail']) {
  const sent: Parameters<SmtpTransport['sendMail']>[0][] = []
  let made = 0
  const transport = async () => {
    made += 1
    return {
      sendMail: async (m: Parameters<SmtpTransport['sendMail']>[0]) => {
        sent.push(m)
        return impl(m)
      },
    }
  }
  return { transport, sent, made: () => made }
}

describe('what the test email shows', () => {
  it('is a numeric code and a fixed meaning; a service\'s own words, an ACS error code or a name never appear', () => {
    expect(testEmailAnswer(new MailRefusal('temporary', 'SMTP 452 at RCPT TO', 'smtp'))).toBe('452: the relay asked to try later')
    expect(testEmailAnswer(Object.assign(new MailRefusal('auth', 'SMTP 535 at AUTH', 'smtp'), { replyCode: '535 5.7.8' }))).toBe('535 5.7.8: the relay refused the account or password')
    expect(testEmailAnswer(new MailRefusal('auth', 'HTTP 403 SecretCode', 'acs'))).toBe('403: the app\'s identity is not allowed to send through Communication Services')
    expect(testEmailAnswer(new MailRefusal('auth', 'HTTP 401', 'acs'))).toContain('identity is not allowed')
    const odd = testEmailAnswer(new MailRefusal('auth', 'ManagedIdentityCredentialUnavailable', 'acs'))
    expect(odd).toBe('the app\'s identity is not allowed to send through Communication Services')
    expect(testEmailAnswer(new MailRefusal('message', 'HTTP 400 InvalidRecipient', 'acs'))).not.toContain('InvalidRecipient')
    expect(testEmailAnswer(Object.assign(new MailRefusal('message', 'x', 'smtp'), { replyCode: 'evil text' }))).not.toContain('evil')
  })
})

describe('the detailed (test email) refusal', () => {
  it('carries only the numeric reply and enhanced status code, never the reply text', async () => {
    const payload = Buffer.from('\0relay-account\0p4ssw0rd-never-shown').toString('base64')
    const f = fake(async () => {
      throw Object.assign(new Error(`rejected ${payload}`), { code: 'EAUTH', responseCode: 535, command: 'AUTH PLAIN', response: `535 5.7.8 ${payload}` })
    })
    const e = (await smtpRoute(S, { transport: f.transport }).send(MAIL, { detailed: true }).catch((x: unknown) => x)) as MailRefusal
    expect(e.replyCode).toBe('535 5.7.8')
    expect(JSON.stringify({ ...e, message: e.message })).not.toContain(payload)
  })
  it('falls back to the bare reply code when there is no enhanced code, and is absent without `detailed`', async () => {
    const mk = () => fake(async () => { throw Object.assign(new Error('x'), { responseCode: 550, command: 'MAIL FROM:<a@b>', response: '550 go away' }) })
    const d = (await smtpRoute(S, { transport: mk().transport }).send(MAIL, { detailed: true }).catch((x: unknown) => x)) as MailRefusal
    expect(d.replyCode).toBe('550')
    const n = (await smtpRoute(S, { transport: mk().transport }).send(MAIL).catch((x: unknown) => x)) as MailRefusal
    expect(n.replyCode).toBeUndefined()
  })
})

describe('the SMTP route', () => {
  it('hands the relay the sender with its name, the reader, both bodies and the one-click unsubscribe headers', async () => {
    const f = fake(async () => ({ messageId: '<abc@relay>' }))
    const route = smtpRoute(S, { transport: f.transport })
    expect(route.name).toBe('smtp')
    expect(await route.send(MAIL)).toBe('<abc@relay>')
    expect(f.sent[0]).toEqual({
      from: { name: 'TokenScope', address: 'noreply@example.com' },
      to: 'me@example.com',
      subject: 'S',
      text: 'T',
      html: '<p>H</p>',
      headers: {
        'List-Unsubscribe': '<https://ts.example/api/v1/mail/stop?t=1>',
        'List-Unsubscribe-Post': 'List-Unsubscribe=One-Click',
      },
    })
    await route.send(MAIL)
    expect(f.made()).toBe(1)
  })

  it('closes its connection when the run ends, and opens a fresh one if used again', async () => {
    let closed = 0
    let made = 0
    const route = smtpRoute(S, {
      transport: async () => {
        made += 1
        return { sendMail: async () => ({ messageId: 'x' }), close: () => void (closed += 1) }
      },
    })
    await route.close?.()
    expect(closed).toBe(0)
    await route.send(MAIL)
    await route.close?.()
    expect(closed).toBe(1)
    await route.send(MAIL)
    expect(made).toBe(2)
  })

  it('never speaks plain text: STARTTLS required on 587, implicit TLS on 465, certificates checked, TLS 1.2 at least', async () => {
    created.length = 0
    await smtpRoute(S).send(MAIL)
    await smtpRoute({ ...S, port: 465 }).send(MAIL)
    expect(created[0]).toMatchObject({ host: 'smtp.example.com', port: 587, secure: false, requireTLS: true, tls: { minVersion: 'TLSv1.2' }, pool: false })
    expect(created[1]).toMatchObject({ port: 465, secure: true, requireTLS: false })
    for (const c of created) {
      expect((c.tls as Record<string, unknown>).rejectUnauthorized).not.toBe(false)
      expect(c.ignoreTLS).not.toBe(true)
      expect(c.connectionTimeout).toBeGreaterThan(0)
    }
  })

  it('a refusal is classified, and carries neither the address, the relay text nor the password', async () => {
    const f = fake(async () => {
      throw Object.assign(new Error('Invalid login: 535 5.7.8 Authentication failed for relay-account / me@example.com'), {
        code: 'EAUTH',
        responseCode: 535,
        command: 'AUTH PLAIN',
        response: '535 5.7.8 me@example.com p4ssw0rd-never-shown',
      })
    })
    const e = (await smtpRoute(S, { transport: f.transport }).send(MAIL).catch((x: unknown) => x)) as MailRefusal
    expect(e).toBeInstanceOf(MailRefusal)
    expect(e.reason).toBe('auth')
    for (const bad of ['me@example.com', 'p4ssw0rd', 'relay-account', 'Authentication failed']) {
      expect(`${e.message} ${e.detail}`).not.toContain(bad)
    }
  })
})

describe('classifying what the relay said', () => {
  const c = (o: Record<string, unknown>) => classifySmtpError(Object.assign(new Error('x'), o))

  it('a "not now" (421, 450, 451, 452) waits: to the sender, the login or the connection it stops the run', () => {
    for (const [responseCode, command] of [[421, 'MAIL FROM'], [421, 'RCPT TO'], [452, 'MAIL FROM'], [451, 'DATA'], [454, 'AUTH LOGIN']] as const) {
      const r = c({ responseCode, command })
      expect(r.reason, `${responseCode}`).toBe('temporary')
      expect([stopsTheRun(r), setsTheMailAside(r)], `${responseCode} ${command}`).toEqual([true, false])
    }
  })

  it('a "not now" to one recipient sets that mail aside and the run goes on', () => {
    for (const responseCode of [450, 451, 452]) {
      const r = c({ responseCode, command: 'RCPT TO:<me@example.com>' })
      expect(r.reason).toBe('temporary')
      expect([stopsTheRun(r), setsTheMailAside(r)], `${responseCode}`).toEqual([false, true])
    }
    expect(c({ responseCode: 452, command: 'RCPT TO:<me@example.com>' }).detail).toBe('SMTP 452 at RCPT TO')
  })

  it('a wrong password, a refused sender and a blocked port are each their own reason, and each stops the run', () => {
    expect(c({ code: 'EAUTH', responseCode: 535, command: 'AUTH PLAIN' }).reason).toBe('auth')
    expect(c({ code: 'EAUTH' }).reason).toBe('auth')
    const sender = c({ code: 'EENVELOPE', responseCode: 550, command: 'MAIL FROM:<noreply@example.com>' })
    expect([sender.reason, sender.detail]).toEqual(['sender', 'SMTP 550 at MAIL FROM'])
    for (const code of ['ETIMEDOUT', 'ECONNECTION', 'ECONNREFUSED', 'EDNS', 'ETLS', 'ESOCKET', 'EPROTOCOL']) {
      expect(c({ code }).reason, code).toBe('unreachable')
    }
    for (const r of [c({ code: 'EAUTH' }), sender, c({ code: 'ETIMEDOUT' })]) expect(stopsTheRun(r)).toBe(true)
  })

  it('a refused recipient or body is that one message: a try is used, the run goes on', () => {
    const r = c({ code: 'EENVELOPE', responseCode: 550, command: 'RCPT TO:<me@example.com>' })
    expect([r.reason, r.detail]).toEqual(['message', 'SMTP 550 at RCPT TO'])
    expect(stopsTheRun(r)).toBe(false)
    expect(c({ code: 'EMESSAGE', responseCode: 554, command: 'DATA' }).reason).toBe('message')
    expect(stopsTheRun(new Error('plain'))).toBe(false)
  })
})

describe('what Diagnostics says (issue 723 acceptance: each its own reason)', () => {
  it('names the login, the sender and the port, distinct from each other, and never a value', () => {
    const auth = mailStopReasonText('auth', 'smtp', { port: 587 })
    const sender = mailStopReasonText('sender', 'smtp', { port: 587 })
    const port = mailStopReasonText('unreachable', 'smtp', { port: 587 })
    expect(auth).toContain('refused the login')
    expect(sender).toContain('does not permit this sender')
    expect(port).toContain('outbound port 587 may be blocked')
    expect(new Set([auth, sender, port]).size).toBe(3)
    expect(mailStopReasonText('temporary', 'acs')).toContain('for up to two days')
  })
})
