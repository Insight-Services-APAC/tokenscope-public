import { acsRoute } from './acs'
import { acsEndpointOrigin } from '../../../shared/alerts/mail-settings'
import { smtpRoute } from './smtp'

export interface OutgoingMail {
  to: string
  subject: string
  text: string
  html: string
  unsubscribeUrl: string
}

export type MailRouteName = 'acs' | 'smtp'

export interface MailRoute {
  name: MailRouteName
  send(mail: OutgoingMail, opts?: { detailed?: boolean }): Promise<string>
  close?(): Promise<void>
}

export const WEEK_DAYS = ['sunday', 'monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday'] as const

export interface MailSchedule {
  summaryHourUtc: number
  weeklyDay: number
}

export type MailStatus =
  | { status: 'not-configured' }
  | { status: 'vault-unreachable'; detail: string }
  | { status: 'not-supported'; route: string }
  | { status: 'incomplete'; route: MailRouteName; missing: string[] }
  | {
      status: 'configured'
      route: MailRoute
      origin: string
      stopSecret: string
      schedule: MailSchedule
      dailyLimit: number | null
      from: string
      relay?: { host: string; port: number; tls: 'starttls' | 'implicit' }
    }

type Env = Record<string, string | undefined>

function origin(raw: string | undefined): string | null {
  if (!raw) return null
  try {
    const u = new URL(raw)
    return u.protocol === 'https:' || u.protocol === 'http:' ? u.origin : null
  } catch {
    return null
  }
}

export function mailSchedule(env: Env = process.env): MailSchedule {
  const h = Number(env.NUXT_MAIL_SUMMARY_HOUR_UTC)
  const summaryHourUtc = env.NUXT_MAIL_SUMMARY_HOUR_UTC && Number.isInteger(h) && h >= 0 && h <= 23 ? h : 21
  const d = (WEEK_DAYS as readonly string[]).indexOf((env.NUXT_MAIL_WEEKLY_DAY ?? '').trim().toLowerCase())
  return { summaryHourUtc, weeklyDay: d >= 0 ? d : 0 }
}

export function hostName(raw: string | undefined): string | null {
  const h = (raw ?? '').trim().toLowerCase()
  return /^(?=.{1,253}$)[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)*$/.test(h) ? h : null
}

function smtpPort(raw: string | undefined): number | null {
  const t = (raw ?? '').trim()
  if (!t) return 587
  const n = Number(t)
  return /^\d+$/.test(t) && n >= 1 && n <= 65535 ? n : null
}

export function resolveMailRoute(env: Env = process.env): MailStatus {
  const route = (env.NUXT_MAIL_ROUTE ?? '').trim().toLowerCase()
  if (!route) return { status: 'not-configured' }
  if (route !== 'acs' && route !== 'smtp') return { status: 'not-supported', route }
  const missing: string[] = []
  let endpoint: string | null = null
  let host: string | null = null
  let port: number | null = null
  const username = (env.NUXT_MAIL_SMTP_USERNAME ?? '').trim()
  const password = env.NUXT_MAIL_SMTP_PASSWORD ?? ''
  if (route === 'acs') {
    endpoint = acsEndpointOrigin(env.NUXT_MAIL_ACS_ENDPOINT ?? '')
    if (!endpoint) missing.push('NUXT_MAIL_ACS_ENDPOINT')
  } else {
    host = hostName(env.NUXT_MAIL_SMTP_HOST)
    if (!host) missing.push('NUXT_MAIL_SMTP_HOST')
    port = smtpPort(env.NUXT_MAIL_SMTP_PORT)
    if (port === null) missing.push('NUXT_MAIL_SMTP_PORT')
    if (!username) missing.push('NUXT_MAIL_SMTP_USERNAME')
    if (!password) missing.push('NUXT_MAIL_SMTP_PASSWORD')
  }
  const from = (env.NUXT_MAIL_FROM_ADDRESS ?? '').trim()
  if (!/^[^\s@]+@[^\s@]+$/.test(from)) missing.push('NUXT_MAIL_FROM_ADDRESS')
  const stopSecret = env.NUXT_MAIL_STOP_LINK_SECRET ?? ''
  if (stopSecret.length < 32) missing.push('NUXT_MAIL_STOP_LINK_SECRET')
  const appOrigin = origin(env.APP_PUBLIC_ORIGIN)
  if (!appOrigin) missing.push('APP_PUBLIC_ORIGIN')
  if (missing.length) return { status: 'incomplete', route, missing }
  const dl = Number((env.NUXT_MAIL_DAILY_LIMIT ?? '').trim())
  const dailyLimit = Number.isInteger(dl) && dl >= 1 ? dl : null
  const common = { status: 'configured' as const, origin: appOrigin!, stopSecret, schedule: mailSchedule(env), dailyLimit, from }
  if (route === 'acs') {
    return { ...common, route: acsRoute({ endpoint: endpoint!, from, miClientId: env.NUXT_AZURE_MI_CLIENT_ID }) }
  }
  const fromName = (env.NUXT_MAIL_FROM_NAME ?? '').trim() || 'TokenScope'
  return {
    ...common,
    route: smtpRoute({ host: host!, port: port!, username, password, from, fromName }),
    relay: { host: host!, port: port!, tls: port === 465 ? 'implicit' : 'starttls' },
  }
}
