import { describe, it, expect } from 'vitest'
import { resolveMailRoute, mailSchedule } from '../../../server/alerts/mail/route'
import { stopToken, verifyStopToken, stopUrl, stopApiUrl, STOP_LINK_DAYS } from '../../../server/alerts/mail/stop-link'
import { composeAtOnce, composeSummary } from '../../../server/alerts/mail/compose'
import { lastMonthSameDaysSettled } from '../../../server/alerts/mail/figures'
import { summaryPeriod, dueSummaryPeriod } from '../../../server/alerts/mail/run'
import { acsRoute } from '../../../server/alerts/mail/acs'
import { MailRefusal } from '../../../server/alerts/mail/refusal'
import { AT_ONCE_CHOICES, atOnceChoicesFor } from '../../../shared/alerts/mail'
import { ALERT_KINDS } from '../../../server/alerts/kinds'
import type { AlertListLine } from '../../../shared/alerts/menus'

const SECRET = 'x'.repeat(40)
const ME = '9a1e0000-0000-4000-8000-000000000001'
const NOW = new Date('2026-11-19T01:00:00Z')
const SINCE = new Date('2026-11-01T00:00:00.123Z')
const FULL = {
  NUXT_MAIL_ROUTE: 'acs',
  NUXT_MAIL_ACS_ENDPOINT: 'https://ts.communication.azure.com',
  NUXT_MAIL_FROM_ADDRESS: 'alerts@example.com',
  NUXT_MAIL_STOP_LINK_SECRET: SECRET,
  APP_PUBLIC_ORIGIN: 'https://tokenscope.example.com',
}

const SMTP = {
  NUXT_MAIL_ROUTE: 'smtp',
  NUXT_MAIL_SMTP_HOST: 'smtp.example.com',
  NUXT_MAIL_SMTP_USERNAME: 'relay-account',
  NUXT_MAIL_SMTP_PASSWORD: 'p4ssw0rd-never-shown',
  NUXT_MAIL_FROM_ADDRESS: 'noreply@example.com',
  NUXT_MAIL_STOP_LINK_SECRET: SECRET,
  APP_PUBLIC_ORIGIN: 'https://tokenscope.example.com',
}

describe('a regional Communication Services endpoint', () => {
  it('resolves to a configured ACS route', () => {
    const r = resolveMailRoute({ ...FULL, NUXT_MAIL_ACS_ENDPOINT: 'https://contoso.unitedstates.communication.azure.com' })
    expect(r.status).toBe('configured')
  })
  it('a look-alike host or a path is refused', () => {
    for (const bad of ['https://contoso.unitedstates.communication.azure.com.evil.net', 'https://x.communication.azure.com/path']) {
      expect(resolveMailRoute({ ...FULL, NUXT_MAIL_ACS_ENDPOINT: bad }).status, bad).toBe('incomplete')
    }
  })
})

describe('the SMTP route settings (issue 723)', () => {
  it('configured with host, account, password and sender; port 587 STARTTLS by default', () => {
    const r = resolveMailRoute(SMTP)
    expect(r.status).toBe('configured')
    if (r.status !== 'configured') return
    expect(r.route.name).toBe('smtp')
    expect(r.relay).toEqual({ host: 'smtp.example.com', port: 587, tls: 'starttls' })
    expect(resolveMailRoute({ ...SMTP, NUXT_MAIL_SMTP_PORT: '465' })).toMatchObject({ relay: { port: 465, tls: 'implicit' } })
  })

  it('names each missing or malformed setting, never a value, and the password is in no status a caller can serialise', () => {
    const r = resolveMailRoute({ ...SMTP, NUXT_MAIL_SMTP_HOST: 'https://smtp.example.com', NUXT_MAIL_SMTP_PORT: '58 7', NUXT_MAIL_SMTP_USERNAME: ' ', NUXT_MAIL_SMTP_PASSWORD: '' })
    expect(r).toEqual({
      status: 'incomplete',
      route: 'smtp',
      missing: ['NUXT_MAIL_SMTP_HOST', 'NUXT_MAIL_SMTP_PORT', 'NUXT_MAIL_SMTP_USERNAME', 'NUXT_MAIL_SMTP_PASSWORD'],
    })
    for (const port of ['0', '65536', '-1', '587.5', 'abc']) {
      expect(resolveMailRoute({ ...SMTP, NUXT_MAIL_SMTP_PORT: port }), port).toMatchObject({ status: 'incomplete', missing: ['NUXT_MAIL_SMTP_PORT'] })
    }
    expect(JSON.stringify(resolveMailRoute(SMTP))).not.toContain('p4ssw0rd')
    expect(JSON.stringify(resolveMailRoute({ ...SMTP, APP_PUBLIC_ORIGIN: undefined }))).not.toContain('p4ssw0rd')
  })

  it('the ACS settings are not asked of an SMTP deployment, nor the SMTP ones of an ACS one', () => {
    expect(resolveMailRoute(SMTP).status).toBe('configured')
    expect(resolveMailRoute({ ...FULL, NUXT_MAIL_SMTP_HOST: undefined }).status).toBe('configured')
  })
})

describe('the mail route', () => {
  it('absent unless configured; an unknown route is not supported; missing settings are named, not shown', () => {
    expect(resolveMailRoute({}).status).toBe('not-configured')
    expect(resolveMailRoute({ NUXT_MAIL_ROUTE: 'carrier-pigeon' })).toEqual({ status: 'not-supported', route: 'carrier-pigeon' })
    const r = resolveMailRoute({ ...FULL, NUXT_MAIL_STOP_LINK_SECRET: 'short', APP_PUBLIC_ORIGIN: undefined })
    expect(r).toEqual({ status: 'incomplete', route: 'acs', missing: ['NUXT_MAIL_STOP_LINK_SECRET', 'APP_PUBLIC_ORIGIN'] })
    expect(JSON.stringify(r)).not.toContain('short')
    expect(resolveMailRoute(FULL).status).toBe('configured')
  })

  it('the summary hour and weekly day are deployment settings, defaulting to 21:00 UTC and Sunday', () => {
    expect(mailSchedule({})).toEqual({ summaryHourUtc: 21, weeklyDay: 0 })
    expect(mailSchedule({ NUXT_MAIL_SUMMARY_HOUR_UTC: '7', NUXT_MAIL_WEEKLY_DAY: 'Monday' })).toEqual({ summaryHourUtc: 7, weeklyDay: 1 })
    expect(mailSchedule({ NUXT_MAIL_SUMMARY_HOUR_UTC: '24', NUXT_MAIL_WEEKLY_DAY: 'someday' })).toEqual({ summaryHourUtc: 21, weeklyDay: 0 })
  })
})

describe('the stop link', () => {
  it('names one person and one setting, and checks out', () => {
    const t = stopToken(SECRET, ME, 'over-budget', SINCE, NOW)
    expect(verifyStopToken(SECRET, t, NOW)).toEqual({ ok: true, teammateId: ME, what: 'over-budget', since: SINCE })
    expect(stopUrl('https://a.example', t)).toBe(`https://a.example/mail/stop?t=${encodeURIComponent(t)}`)
    expect(stopApiUrl('https://a.example', t)).toBe(`https://a.example/api/v1/mail/stop?t=${encodeURIComponent(t)}`)
  })

  it('refuses a link signed with another secret, altered, or malformed, all the same way', () => {
    const t = stopToken(SECRET, ME, 'summary', SINCE, NOW)
    const [payload, sig] = t.split('.')
    const forged = Buffer.from(JSON.stringify({ t: ME, w: 'data-health', s: 1, e: 9_999_999_999 })).toString('base64url')
    for (const bad of [stopToken('y'.repeat(40), ME, 'summary', SINCE, NOW), `${forged}.${sig}`, `${payload}.`, 'nope', '', `${payload}.${sig}.x`]) {
      expect(verifyStopToken(SECRET, bad, NOW), bad).toEqual({ ok: false, reason: 'invalid' })
    }
  })

  it('expires after 60 days', () => {
    const t = stopToken(SECRET, ME, 'summary', SINCE, NOW)
    const later = new Date(NOW.getTime() + STOP_LINK_DAYS * 86_400_000 + 1000)
    expect(verifyStopToken(SECRET, t, later)).toEqual({ ok: false, reason: 'expired' })
  })
})

const line = (over: Partial<AlertListLine> = {}): AlertListLine => ({
  kind: 'over-budget',
  label: 'Over budget',
  subjectKey: 'project:p:2026-11',
  conditionId: '9a1e0000-0000-4000-8000-0000000000c1',
  projectId: null,
  regionId: null,
  teammateId: null,
  line: 'Apollo is $120.00 over its November budget',
  href: '/projects/APOLLO',
  facts: { usedUsd: 620, capUsd: 500, teammateEmail: 'someone@example.com' },
  openedAt: '2026-11-19T00:00:00Z',
  lastSeenAt: '2026-11-19T00:30:00Z',
  clearedAt: null,
  episodes: 1,
  sent: [],
  countKey: 'over-budget:project:p:2026-11',
  ...over,
})

describe('the emails', () => {
  it('at once: the line, its link, why, and the stop link; nothing of the other facts', () => {
    const m = composeAtOnce({ origin: 'https://ts.example', menu: 'my-projects', line: line(), what: 'over-budget', stopUrl: 'https://ts.example/mail/stop?t=abc' })
    expect(m.subject).toBe('TokenScope: Over budget: Apollo is $120.00 over its November budget')
    expect(m.text).toContain('https://ts.example/projects/APOLLO')
    expect(m.text).toContain('you chose “A project I manage or own goes over budget”')
    expect(m.text).toContain('Stop these emails: https://ts.example/mail/stop?t=abc')
    expect(m.text + m.html).not.toContain('someone@example.com')
    expect(m.text + m.html).not.toContain('620')
  })

  it('escapes what goes into the HTML, and never links off the deployment', () => {
    const m = composeAtOnce({
      origin: 'https://ts.example',
      menu: 'my-projects',
      line: line({ line: '<script>x</script> & "y"', href: '//evil.example/a' }),
      what: 'over-budget',
      stopUrl: 'https://ts.example/mail/stop?t=1',
    })
    expect(m.html).not.toContain('<script>')
    expect(m.html).toContain('&lt;script&gt;')
    expect(m.html).toContain('href="https://ts.example/projects"')
  })

  it('the summary: each list with its count, three lines, and how many more', () => {
    const lines = [1, 2, 3, 4, 5].map((i) => line({ subjectKey: `k${i}`, line: `Line ${i}` }))
    const m = composeSummary({ origin: 'https://ts.example', sections: [{ menu: 'my-projects', count: 5, lines }], stopUrl: 'https://ts.example/s', period: 'daily' })
    expect(m.subject).toBe('TokenScope: 5 things need you (daily summary)')
    expect(m.text).toContain('Projects that need you: 5')
    expect(m.text).toContain('Line 3')
    expect(m.text).not.toContain('Line 4')
    expect(m.text).toContain('and 2 more')
    expect(m.text).toContain('https://ts.example/projects')
  })

  describe('the opening figures (978)', () => {
    const sections = [{ menu: 'my-projects' as const, count: 1, lines: [line({ subjectKey: 'k1', line: 'Line 1' })] }]
    const base = { origin: 'https://ts.example', sections, stopUrl: 'https://ts.example/s', period: 'daily' as const }
    const figures = {
      month: '2026-11',
      spendUsd: 412.5,
      lastMonthUsd: 300,
      untaggedUsd: 18.25,
      projects: [
        { code: 'ATLAS', name: 'Atlas', spentUsd: 420, budgetUsd: 500, incomplete: null, exhaustsOn: '2026-11-28' },
        { code: 'BOREAL', name: 'Borealis', spentUsd: 40, budgetUsd: 500, incomplete: null, exhaustsOn: null },
        { code: 'CIRRUS', name: 'Cirrus', spentUsd: 12, budgetUsd: null, incomplete: null, exhaustsOn: null },
        { code: 'DUNE', name: 'Dune', spentUsd: 90, budgetUsd: 100, incomplete: 'no credit price for 2026-11', exhaustsOn: null },
      ],
    }

    it('opens with the reader\'s spend, its change, the untagged dollars and one line per project they run', () => {
      const m = composeSummary({ ...base, figures })
      expect(m.text.startsWith('Your figures\n')).toBe(true)
      expect(m.text).toContain('Your usage so far this month is $412.50. That is up $112.50 (38%) on the first days of last month.')
      expect(m.text).toContain('$18.25 of it is not on a project yet')
      expect(m.text).toContain('Atlas: $420.00 of $500.00, on pace to reach the budget on 28 Nov.')
      expect(m.text).toContain('Borealis: $40.00 of $500.00, on pace to stay within it.')
      expect(m.text).toContain('Cirrus: $12.00 spent, no budget set.')
      expect(m.text).toContain('Dune: at least $90.00 of $100.00, pace not shown (no credit price for 2026-11).')
      expect(m.html.indexOf('Your figures')).toBeLessThan(m.html.indexOf('Projects that need you'))
      expect(m.text).toContain('Stop these emails: https://ts.example/s')
    })

    it('says down when the month is below last month, and leaves the change out with no spend to compare', () => {
      expect(composeSummary({ ...base, figures: { ...figures, spendUsd: 150, lastMonthUsd: 300, projects: [] } }).text).toContain('down $150.00 (50%)')
      const none = composeSummary({ ...base, figures: { ...figures, lastMonthUsd: null, untaggedUsd: 0, projects: [] } }).text
      expect(none).toContain('Your usage so far this month is $412.50.\n')
      expect(none).not.toContain('last month')
      expect(none).not.toContain('not on a project')
    })

    it('escapes project names in the html', () => {
      const m = composeSummary({ ...base, figures: { ...figures, projects: [{ ...figures.projects[0]!, name: '<b>x</b>' }] } })
      expect(m.html).not.toContain('<b>x</b>')
      expect(m.html).toContain('&lt;b&gt;x&lt;/b&gt;')
    })

    it('an incomplete total with nothing known says so, never "at least $0.00"', () => {
      const one = (budgetUsd: number | null) =>
        composeSummary({ ...base, figures: { ...figures, projects: [{ code: 'E', name: 'Elm', spentUsd: 0, budgetUsd, incomplete: 'some usage has no price yet', exhaustsOn: null }] } }).text
      expect(one(100)).toContain('Elm: spend not known yet, against a budget of $100.00 (some usage has no price yet).')
      expect(one(null)).toContain('Elm: spend not known yet, no budget set (some usage has no price yet).')
      expect(one(100)).not.toContain('at least')
    })

    it('without figures the mail is exactly what it was', () => {
      const plain = composeSummary(base)
      expect(composeSummary({ ...base, figures: null })).toEqual(plain)
      expect(plain.text).not.toContain('Your figures')
      expect(plain.html).not.toContain('Your figures')
    })

    it('compares settled days: the first N days of last month, N = the last settled day of this one, capped at its length', () => {
      expect(lastMonthSameDaysSettled('2026-11-18').toISOString()).toBe('2026-10-18T23:59:59.999Z')
      expect(lastMonthSameDaysSettled('2026-03-30').toISOString()).toBe('2026-02-28T23:59:59.999Z')
    })
  })
})

describe('when a summary is due', () => {
  const s = { summaryHourUtc: 21, weeklyDay: 0 }
  it('daily: the latest 21:00 UTC at or before now', () => {
    expect(summaryPeriod(new Date('2026-11-19T20:59:00Z'), 'daily', s)!.key).toBe('2026-11-18')
    expect(summaryPeriod(new Date('2026-11-19T21:00:00Z'), 'daily', s)!.key).toBe('2026-11-19')
  })
  it('weekly: Sunday 21:00 UTC', () => {
    expect(summaryPeriod(new Date('2026-11-22T21:05:00Z'), 'weekly', s)!.key).toBe('week-2026-11-22')
    expect(summaryPeriod(new Date('2026-11-25T10:00:00Z'), 'weekly', s)!.key).toBe('week-2026-11-22')
  })
  it('due only within two hours of its hour: a late run sends nothing for that period', () => {
    expect(dueSummaryPeriod(new Date('2026-11-19T22:59:00Z'), 'daily', s)!.key).toBe('2026-11-19')
    expect(dueSummaryPeriod(new Date('2026-11-20T10:00:00Z'), 'daily', s)).toBeNull()
    expect(dueSummaryPeriod(new Date('2026-11-23T20:00:00Z'), 'weekly', s)).toBeNull()
  })
})

describe('Communication Services', () => {
  it('one call with the sender, the recipient, both bodies and the unsubscribe headers; tracking off', async () => {
    const calls: { url: string; init: RequestInit }[] = []
    const route = acsRoute({
      endpoint: 'https://ts.communication.azure.com',
      from: 'alerts@example.com',
      token: async () => 'tok',
      fetch: (async (url: string, init: RequestInit) => {
        calls.push({ url, init })
        return new Response(JSON.stringify({ id: 'op-1', status: 'Running' }), { status: 202 })
      }) as never,
    })
    const id = await route.send({ to: 'me@example.com', subject: 'S', text: 'T', html: '<p>H</p>', unsubscribeUrl: 'https://ts.example/api/v1/mail/stop?t=1' })
    expect(id).toBe('op-1')
    expect(calls[0]!.url).toBe('https://ts.communication.azure.com/emails:send?api-version=2023-03-31')
    expect((calls[0]!.init.headers as Record<string, string>).Authorization).toBe('Bearer tok')
    const body = JSON.parse(String(calls[0]!.init.body))
    expect(body).toMatchObject({
      senderAddress: 'alerts@example.com',
      recipients: { to: [{ address: 'me@example.com' }] },
      content: { subject: 'S', plainText: 'T', html: '<p>H</p>' },
      headers: { 'List-Unsubscribe': '<https://ts.example/api/v1/mail/stop?t=1>', 'List-Unsubscribe-Post': 'List-Unsubscribe=One-Click' },
      userEngagementTrackingDisabled: true,
    })
  })

  it('a refusal says the status and ACS code, never the address', async () => {
    const route = acsRoute({
      endpoint: 'https://ts.communication.azure.com',
      from: 'alerts@example.com',
      token: async () => 'tok',
      fetch: (async () => new Response(JSON.stringify({ error: { code: 'Forbidden' } }), { status: 403 })) as never,
    })
    const err = await route.send({ to: 'me@example.com', subject: 'S', text: 'T', html: 'H', unsubscribeUrl: 'u' }).catch((e: Error) => e)
    expect(String(err)).toContain('HTTP 403 Forbidden')
    expect(String(err)).not.toContain('me@example.com')
  })

  it('classifies each refusal by what it means for the queue', async () => {
    const send = async (fetchImpl: () => Promise<Response>, token: () => Promise<string> = async () => 'tok') => {
      const route = acsRoute({ endpoint: 'https://ts.communication.azure.com', from: 'alerts@example.com', token, fetch: fetchImpl as never })
      return (await route.send({ to: 'me@example.com', subject: 'S', text: 'T', html: 'H', unsubscribeUrl: 'u' }).catch((e: unknown) => e)) as MailRefusal
    }
    const status = (n: number) => async () => new Response('{}', { status: n })
    for (const [n, reason] of [[429, 'temporary'], [503, 'temporary'], [401, 'auth'], [403, 'auth'], [400, 'message'], [500, 'message']] as const) {
      const e = await send(status(n))
      expect(e, String(n)).toBeInstanceOf(MailRefusal)
      expect([e.reason, e.detail], String(n)).toEqual([reason, `HTTP ${n}`])
    }
    const sender = await send(async () => new Response(JSON.stringify({ error: { code: 'InvalidSenderUserName' } }), { status: 400 }))
    expect([sender.reason, sender.detail]).toEqual(['sender', 'HTTP 400 InvalidSenderUserName'])
    const timeout = await send(async () => {
      throw Object.assign(new Error('The operation was aborted due to timeout'), { name: 'TimeoutError' })
    })
    expect([timeout.reason, timeout.detail]).toEqual(['unreachable', 'timed out'])
    const noToken = await send(status(202), async () => {
      throw Object.assign(new Error('ManagedIdentityCredential: no identity'), { name: 'CredentialUnavailableError' })
    })
    expect([noToken.reason, noToken.detail]).toEqual(['auth', 'CredentialUnavailableError'])
  })
})

describe('the at-once choices', () => {
  it('cover exactly the kinds declared emailAtOnce, each once', () => {
    const declared = ALERT_KINDS.filter((k) => k.emailAtOnce).map((k) => k.kind).sort()
    const chosen = AT_ONCE_CHOICES.flatMap((c) => [...c.kinds]).sort()
    expect(chosen).toEqual(declared)
  })
  it('the data health and feedback choices are for platform admins only', () => {
    expect(atOnceChoicesFor('admin').map((c) => c.key)).toEqual(['over-budget', 'request-waiting'])
    expect(atOnceChoicesFor('platform-admin').map((c) => c.key)).toEqual(['over-budget', 'request-waiting', 'data-health', 'feedback'])
  })
})
