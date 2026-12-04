import { createHash } from 'node:crypto'
import { sql } from 'drizzle-orm'
import type { PostgresJsDatabase } from 'drizzle-orm/postgres-js'
import type { MailSettings, MailRouteSetting } from '../../../shared/alerts/mail-settings'
import { mailSchedule, resolveMailRoute, type MailStatus } from './route'
import { readSecret, readSecretBound, secretPresence, secretPresenceInfo, VaultError } from '../../secrets/vault'

type Db = PostgresJsDatabase<Record<string, unknown>>
type Env = Record<string, string | undefined>

export type MailSettingsSource = 'admin' | 'deployment'

export interface EffectiveMailSettings {
  source: MailSettingsSource
  settings: MailSettings
  unsupportedRoute: string | null
  updatedBy: string | null
  updatedByName: string | null
  updatedAt: string | null
}

interface Row extends Record<string, unknown> {
  route: MailRouteSetting
  acs_endpoint: string
  smtp_host: string
  smtp_port: number
  smtp_username: string
  from_address: string
  from_name: string
  daily_limit: number | null
  summary_hour_utc: number
  weekly_day: number
  updated_by: string | null
  updated_by_name: string | null
  updated_at: string
}

export function envMailSettings(env: Env = process.env): { settings: MailSettings; unsupportedRoute: string | null } {
  const word = (env.NUXT_MAIL_ROUTE ?? '').trim().toLowerCase()
  const route: MailRouteSetting = word === 'acs' || word === 'smtp' ? word : 'off'
  const port = Number((env.NUXT_MAIL_SMTP_PORT ?? '').trim())
  const limit = Number((env.NUXT_MAIL_DAILY_LIMIT ?? '').trim())
  const sched = mailSchedule(env)
  return {
    unsupportedRoute: word && route === 'off' ? word : null,
    settings: {
      route,
      smtpHost: (env.NUXT_MAIL_SMTP_HOST ?? '').trim(),
      smtpPort: port === 465 ? 465 : 587,
      smtpUsername: (env.NUXT_MAIL_SMTP_USERNAME ?? '').trim(),
      acsEndpoint: (env.NUXT_MAIL_ACS_ENDPOINT ?? '').trim(),
      fromAddress: (env.NUXT_MAIL_FROM_ADDRESS ?? '').trim(),
      fromName: (env.NUXT_MAIL_FROM_NAME ?? '').trim(),
      dailyLimit: Number.isInteger(limit) && limit >= 1 ? limit : null,
      summaryHourUtc: sched.summaryHourUtc,
      weeklyDay: sched.weeklyDay,
    },
  }
}

export async function effectiveMailSettings(db: Db, env: Env = process.env): Promise<EffectiveMailSettings> {
  const [r] = [
    ...(await db.execute<Row>(sql`
      SELECT m.route, m.acs_endpoint, m.smtp_host, m.smtp_port, m.smtp_username, m.from_address, m.from_name,
             m.daily_limit, m.summary_hour_utc, m.weekly_day, m.updated_by::text AS updated_by,
             COALESCE(NULLIF(t.display_name, ''), t.email) AS updated_by_name,
             to_char(m.updated_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"') AS updated_at
        FROM mail_settings m LEFT JOIN teammate t ON t.id = m.updated_by
       WHERE m.id`)),
  ]
  if (!r) {
    const e = envMailSettings(env)
    return { source: 'deployment', ...e, updatedBy: null, updatedByName: null, updatedAt: null }
  }
  return {
    source: 'admin',
    unsupportedRoute: null,
    settings: {
      route: r.route,
      smtpHost: r.smtp_host,
      smtpPort: r.smtp_port === 465 ? 465 : 587,
      smtpUsername: r.smtp_username,
      acsEndpoint: r.acs_endpoint,
      fromAddress: r.from_address,
      fromName: r.from_name,
      dailyLimit: r.daily_limit,
      summaryHourUtc: r.summary_hour_utc,
      weeklyDay: r.weekly_day,
    },
    updatedBy: r.updated_by,
    updatedByName: r.updated_by_name,
    updatedAt: r.updated_at,
  }
}

function settingsToEnv(s: MailSettings, base: Env): Env {
  return {
    APP_PUBLIC_ORIGIN: base.APP_PUBLIC_ORIGIN,
    NUXT_AZURE_MI_CLIENT_ID: base.NUXT_AZURE_MI_CLIENT_ID,
    NUXT_MAIL_ROUTE: s.route === 'off' ? '' : s.route,
    NUXT_MAIL_ACS_ENDPOINT: s.acsEndpoint,
    NUXT_MAIL_SMTP_HOST: s.smtpHost,
    NUXT_MAIL_SMTP_PORT: String(s.smtpPort),
    NUXT_MAIL_SMTP_USERNAME: s.smtpUsername,
    NUXT_MAIL_FROM_ADDRESS: s.fromAddress,
    NUXT_MAIL_FROM_NAME: s.fromName,
    NUXT_MAIL_DAILY_LIMIT: s.dailyLimit === null ? '' : String(s.dailyLimit),
    NUXT_MAIL_SUMMARY_HOUR_UTC: String(s.summaryHourUtc),
    NUXT_MAIL_WEEKLY_DAY: ['sunday', 'monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday'][s.weeklyDay],
  }
}

export function relayKey(host: string, port: number | string, user: string): string {
  const raw = String(port).trim()
  const p = raw === '' ? '587' : raw
  return createHash('sha256').update(`${host.trim().toLowerCase()}|${p}|${user.trim().toLowerCase()}`).digest('hex')
}

export interface RelayIdentity {
  host: string
  port: number | string
  user: string
}

export function passwordUsableFor(boundTo: string | null, current: RelayIdentity, deployEnv: Env): boolean {
  const now = relayKey(current.host, current.port, current.user)
  if (boundTo !== null) return boundTo === now
  return now === relayKey(deployEnv.NUXT_MAIL_SMTP_HOST ?? '', deployEnv.NUXT_MAIL_SMTP_PORT ?? '', deployEnv.NUXT_MAIL_SMTP_USERNAME ?? '')
}

const SETTING_NAME: Readonly<Record<string, string>> = {
  NUXT_MAIL_ACS_ENDPOINT: 'acsEndpoint',
  NUXT_MAIL_SMTP_HOST: 'smtpHost',
  NUXT_MAIL_SMTP_PORT: 'smtpPort',
  NUXT_MAIL_SMTP_USERNAME: 'smtpUsername',
  NUXT_MAIL_SMTP_PASSWORD: 'password',
  NUXT_MAIL_FROM_ADDRESS: 'fromAddress',
  NUXT_MAIL_STOP_LINK_SECRET: 'stopLinkSecret',
  APP_PUBLIC_ORIGIN: 'appPublicOrigin',
}

export function settingNameOf(envName: string): string {
  return SETTING_NAME[envName] ?? envName
}

export interface ResolveOptions {
  values?: boolean
  env?: Env
}

export async function resolveMailStatus(db: Db, opts: ResolveOptions = {}): Promise<MailStatus> {
  const base = opts.env ?? process.env
  const eff = await effectiveMailSettings(db, base)
  const env: Env = eff.source === 'admin' ? settingsToEnv(eff.settings, base) : { ...base }
  const word = (env.NUXT_MAIL_ROUTE ?? '').trim().toLowerCase()
  if (!word) return { status: 'not-configured' }
  if (word !== 'acs' && word !== 'smtp') return resolveMailRoute(env)
  let otherRelay = false
  try {
    const current = { host: env.NUXT_MAIL_SMTP_HOST ?? '', port: env.NUXT_MAIL_SMTP_PORT ?? '', user: env.NUXT_MAIL_SMTP_USERNAME ?? '' }
    if (opts.values === false) {
      const [pw, stop] = await Promise.all([
        word === 'smtp' ? secretPresenceInfo('mail-smtp-password') : Promise.resolve({ usable: true, boundTo: null }),
        secretPresence('mail-stop-link-secret'),
      ])
      otherRelay = word === 'smtp' && pw.usable && !passwordUsableFor(pw.boundTo, current, base)
      env.NUXT_MAIL_SMTP_PASSWORD = pw.usable && !otherRelay ? 'present' : ''
      env.NUXT_MAIL_STOP_LINK_SECRET = stop ? 'x'.repeat(32) : ''
    } else {
      const [pw, stop] = await Promise.all([
        word === 'smtp' ? readSecretBound('mail-smtp-password') : Promise.resolve(null),
        readSecret('mail-stop-link-secret'),
      ])
      otherRelay = pw !== null && !passwordUsableFor(pw.boundTo, current, base)
      env.NUXT_MAIL_SMTP_PASSWORD = pw && !otherRelay ? pw.value : ''
      env.NUXT_MAIL_STOP_LINK_SECRET = stop ?? ''
    }
  } catch (e) {
    if (e instanceof VaultError) return { status: 'vault-unreachable', detail: e.message }
    throw e
  }
  const s = resolveMailRoute(env)
  if (s.status !== 'incomplete') return s
  return { ...s, missing: s.missing.map((m) => (otherRelay && m === 'NUXT_MAIL_SMTP_PASSWORD' ? 'passwordForOtherRelay' : settingNameOf(m))) }
}

export async function mailAvailable(db: Db): Promise<boolean> {
  return (await resolveMailStatus(db, { values: false })).status === 'configured'
}
