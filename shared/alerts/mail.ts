import type { AlertMenu } from './menus'

export const SUMMARY_CHOICES = ['off', 'daily', 'weekly'] as const
export type SummaryChoice = (typeof SUMMARY_CHOICES)[number]

export interface AtOnceChoice {
  key: 'over-budget' | 'request-waiting' | 'data-health' | 'feedback'
  label: string
  kinds: readonly string[]
  menus: readonly AlertMenu[]
  minOpenMinutes: number
  who: 'anyone' | 'platform-admin'
}

export const AT_ONCE_CHOICES: readonly AtOnceChoice[] = [
  {
    key: 'over-budget',
    label: 'A project I manage or own goes over budget',
    kinds: ['over-budget'],
    menus: ['my-projects', 'business-units'],
    minOpenMinutes: 0,
    who: 'anyone',
  },
  {
    key: 'request-waiting',
    label: 'A request is waiting for me',
    kinds: ['quota-request', 'project-request'],
    menus: ['my-projects', 'admin-project-requests'],
    minOpenMinutes: 0,
    who: 'anyone',
  },
  {
    key: 'data-health',
    label: 'A data health fault that has lasted more than an hour',
    kinds: ['read-path-stale', 'attribution-gap', 'ops-alert'],
    menus: ['admin-diagnostics'],
    minOpenMinutes: 60,
    who: 'platform-admin',
  },
  {
    key: 'feedback',
    label: 'Somebody sent feedback',
    kinds: ['feedback-new'],
    menus: ['admin-feedback'],
    minOpenMinutes: 0,
    who: 'platform-admin',
  },
]
export type AtOnceKey = AtOnceChoice['key']

export const AT_ONCE_DAILY_CAP = 5

export function atOnceChoicesFor(role: string | null | undefined): readonly AtOnceChoice[] {
  return AT_ONCE_CHOICES.filter((c) => c.who === 'anyone' || role === 'platform-admin')
}

export function isAtOnceKey(s: string): s is AtOnceKey {
  return AT_ONCE_CHOICES.some((c) => c.key === s)
}

export type StopWhat = 'summary' | AtOnceKey

export function stopWhatLabel(what: StopWhat): string {
  if (what === 'summary') return 'The summary of what needs you'
  return AT_ONCE_CHOICES.find((c) => c.key === what)!.label
}

export interface MailPreferences {
  available: boolean
  summary: SummaryChoice
  atOnce: AtOnceKey[]
  choices: Array<{ key: AtOnceKey; label: string }>
  offered: boolean
}

export type MailStopReason = 'temporary' | 'auth' | 'sender' | 'unreachable' | 'message'

export function mailStopReasonText(
  reason: MailStopReason,
  route: 'acs' | 'smtp',
  relay?: { port: number } | null,
): string {
  const service = route === 'smtp' ? 'the relay' : 'Communication Services'
  switch (reason) {
    case 'temporary':
      return `${service} asked TokenScope to wait (its sending limit, or busy). The mail waits for the next run, for up to two days.`
    case 'auth':
      return route === 'smtp'
        ? 'the relay refused the login. Check NUXT_MAIL_SMTP_USERNAME and the password. Nothing is sent until it accepts.'
        : "Communication Services refused TokenScope's sign-in, or the app could not get its Azure token. Check the app identity and its role on the resource. Nothing is sent until it accepts."
    case 'sender':
      return `${service} does not permit this sender (NUXT_MAIL_FROM_ADDRESS). Nothing is sent until it does.`
    case 'unreachable':
      return route === 'smtp'
        ? `TokenScope cannot reach the relay: outbound port ${relay?.port ?? 587} may be blocked, or the relay does not offer TLS. Nothing is sent until it can.`
        : 'TokenScope cannot reach Communication Services. Nothing is sent until it can.'
    case 'message':
      return `${service} refused one message.`
  }
}
