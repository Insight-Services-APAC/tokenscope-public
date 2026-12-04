import { createError, type H3Event } from 'h3'
import { sql } from 'drizzle-orm'
import type { PostgresJsDatabase } from 'drizzle-orm/postgres-js'
import { requireRole } from '../auth/rbac'
import { isPersonaOverrideAllowed, type Session } from './auth'
import { readPersonaOverrideCookie } from './persona-override-cookie'
import { effectiveMailSettings, passwordUsableFor, resolveMailStatus } from '../alerts/mail/settings'
import { secretMeta, VaultError, type SecretMeta } from '../secrets/vault'
import type { MailSettings } from '../../shared/alerts/mail-settings'

type Db = PostgresJsDatabase<Record<string, unknown>>

// why(security): platform admins only and never under a persona override, which would make these routes act as, or mail, someone else
export async function requireMailAdmin(event: H3Event): Promise<Session> {
  const session = await requireRole(event, 'platform-admin')
  if (session.impersonatorOid || (isPersonaOverrideAllowed() && readPersonaOverrideCookie(event))) {
    throw createError({
      statusCode: 403,
      statusMessage: 'Forbidden',
      data: {
        type: 'https://tokenscope.example.com/errors/forbidden',
        title: 'Forbidden',
        status: 403,
        detail: 'Email settings and secrets cannot be used while you are acting as someone else. Stop acting as them first.',
        reason: 'persona-override',
      },
    })
  }
  return session
}

export function vaultProblem(e: unknown, secretName?: string): never {
  if (e instanceof VaultError) {
    if (e.kind === 'forbidden') {
      throw createError({
        statusCode: 502,
        statusMessage: 'The vault refused this TokenScope',
        data: {
          reason: 'vault-forbidden',
          detail: secretName
            ? `This TokenScope's writer has no permission on ${secretName}.`
            : 'The vault refused this TokenScope\'s identity.',
        },
      })
    }
    if (e.kind === 'not-writable') {
      throw createError({ statusCode: 409, statusMessage: 'Secrets are set at deploy only here', data: { reason: 'not-writable', detail: 'This TokenScope cannot write secrets.' } })
    }
    throw createError({
      statusCode: 503,
      statusMessage: 'The vault could not be reached',
      data: { reason: 'vault-unreachable', detail: 'The vault could not be reached. Try again in a moment.' },
    })
  }
  throw e
}

export interface SecretLastSet {
  lastSetAt: string | null
  lastSetBy: string | null
}

export async function secretLastSet(tx: Db, name: string, meta: SecretMeta): Promise<SecretLastSet> {
  if (!meta.set) return { lastSetAt: null, lastSetBy: null }
  if (!meta.versionId) return { lastSetAt: meta.updatedAt, lastSetBy: 'deploy' }
  const [e] = [
    ...(await tx.execute<{ who: string | null }>(sql`
      SELECT COALESCE(NULLIF(t.display_name, ''), t.email) AS who
        FROM audit_event a LEFT JOIN teammate t ON t.id = a.actor_teammate_id
       WHERE a.event_type IN ('secret-set', 'secret-rotated', 'secret-set-unrecorded')
         AND a.payload->>'name' = ${name} AND a.payload->>'versionId' = ${meta.versionId}
       ORDER BY a.ts_recorded DESC LIMIT 1`)),
  ]
  return { lastSetAt: meta.updatedAt, lastSetBy: e ? (e.who ?? 'a former teammate') : meta.setBy?.startsWith('deploy') ? 'deploy' : 'outside' }
}

export interface MailAdminView {
  source: 'admin' | 'deployment'
  settings: MailSettings
  status:
    | { state: 'on'; lastSentAt: string | null }
    | { state: 'off' }
    | { state: 'incomplete'; missing: string[] }
    | { state: 'vault-unreachable' }
  password: {
    set: boolean
    lastSetAt: string | null
    lastSetBy: string | null
    forOtherRelay: boolean
  }
  updatedBy: string | null
  updatedAt: string | null
}

export async function mailAdminView(tx: Db): Promise<MailAdminView> {
  const eff = await effectiveMailSettings(tx)
  const s = await resolveMailStatus(tx, { values: false })
  let status: MailAdminView['status']
  if (s.status === 'configured') {
    const [r] = [
      ...(await tx.execute<{ at: string | null }>(sql`
        SELECT to_char(max(sent_at) AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"') AS at FROM alert_mail_outbox`)),
    ]
    status = { state: 'on', lastSentAt: r?.at ?? null }
  } else if (s.status === 'not-configured') status = { state: 'off' }
  else if (s.status === 'not-supported') status = { state: 'incomplete', missing: ['route'] }
  else if (s.status === 'incomplete') status = { state: 'incomplete', missing: s.missing }
  else status = { state: 'vault-unreachable' }
  let password: MailAdminView['password'] = { set: false, lastSetAt: null, lastSetBy: null, forOtherRelay: false }
  try {
    const meta = await secretMeta('mail-smtp-password')
    password = {
      set: meta.set,
      ...(await secretLastSet(tx, 'mail-smtp-password', meta)),
      forOtherRelay: meta.set && !passwordUsableFor(meta.boundTo, { host: eff.settings.smtpHost, port: eff.settings.smtpPort, user: eff.settings.smtpUsername }, process.env),
    }
  } catch (e) {
    if (!(e instanceof VaultError)) throw e
    if (eff.settings.route === 'smtp') status = { state: 'vault-unreachable' }
  }
  return { source: eff.source, settings: eff.settings, status, password, updatedBy: eff.updatedByName, updatedAt: eff.updatedAt }
}
