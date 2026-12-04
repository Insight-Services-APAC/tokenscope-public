import { createError, defineEventHandler, getHeader, getRouterParam, readBody } from 'h3'
import { randomBytes } from 'node:crypto'
import { assertSameOrigin } from '../../../../auth/csrf'
import { requireMailAdmin, vaultProblem } from '../../../../utils/mail-admin'
import { withRequestRls } from '../../../../db/request-rls'
import { recordAuditEvent } from '../../../../db/audit'
import { adminSecret } from '../../../../../shared/secrets/allow-list'
import { effectiveMailSettings, relayKey } from '../../../../alerts/mail/settings'
import { secretMeta, writeSecret, writerStatus, VaultError } from '../../../../secrets/vault'
import { clientAddress } from '../../../../utils/client-address'

function bad(detail: string): never {
  throw createError({ statusCode: 400, statusMessage: detail, data: { status: 400, title: 'Invalid request', detail } })
}

export default defineEventHandler(async (event) => {
  const caller = await requireMailAdmin(event)
  assertSameOrigin(event)
  const name = getRouterParam(event, 'name') ?? ''
  const def = adminSecret(name)
  if (!def) throw createError({ statusCode: 404, statusMessage: 'Not found' })
  const raw = (await readBody(event)) as unknown
  const b = raw && typeof raw === 'object' && !Array.isArray(raw) ? (raw as Record<string, unknown>) : null
  if (!b) bad('Send { "value": "..." } or { "generate": true }')
  const keys = Object.keys(b)
  let value: string
  if (b.generate === true && keys.length === 1) {
    if (!def.generatable) bad('This secret cannot be generated: paste a value')
    value = randomBytes(48).toString('base64url')
  } else if (typeof b.value === 'string' && keys.length === 1) {
    if (b.value.length < def.minLength) bad(`The value must be at least ${def.minLength} characters`)
    if (b.value.length > 4096) bad('The value is too long')
    value = b.value
  } else {
    bad('Send { "value": "..." } or { "generate": true }')
  }
  const w = writerStatus()
  if (!w.writable) {
    throw createError({
      statusCode: 409,
      statusMessage: 'Secrets are set at deploy only here',
      data: { reason: w.reason, detail: 'This TokenScope has no secret writer, so secrets are set at deploy.' },
    })
  }
  const ip = clientAddress(event) ?? null
  const ua = getHeader(event, 'user-agent') ?? null
  const audit = (eventType: string, payload: Record<string, unknown>) =>
    withRequestRls(event, (tx) =>
      recordAuditEvent(tx, { eventType, actorTeammateId: caller.teammateId, subjectKind: 'secret', payload, ipAddress: ip, userAgent: ua }),
    )

  let existed: boolean
  let boundTo: string | undefined
  try {
    existed = (await secretMeta(name)).set
    if (name === 'mail-smtp-password') {
      const eff = await withRequestRls(event, (tx) => effectiveMailSettings(tx))
      if (!eff.settings.smtpHost || !eff.settings.smtpUsername) {
        throw createError({
          statusCode: 409,
          statusMessage: 'Save the relay host and user name first',
          data: { reason: 'relay-not-set', detail: 'Save the relay host and user name first: the password is kept for that relay only.' },
        })
      }
      boundTo = relayKey(eff.settings.smtpHost, eff.settings.smtpPort, eff.settings.smtpUsername)
    }
  } catch (e) {
    return vaultProblem(e)
  }

  await audit('secret-write-started', { name })
  let written: { versionId: string | null; updatedAt: string | null }
  try {
    written = await writeSecret(name, value, boundTo ? { boundTo } : {})
  } catch (e) {
    try {
      await audit(e instanceof VaultError && e.kind === 'unreachable' ? 'secret-write-outcome-unknown' : 'secret-write-failed', {
        name,
        kind: e instanceof VaultError ? e.kind : 'error',
        status: e instanceof VaultError ? e.status : null,
        code: e instanceof VaultError ? e.code : null,
      })
    } catch {
      // the audit write failing must not hide the refusal
    }
    if (e instanceof VaultError && e.kind === 'unreachable') {
      throw createError({
        statusCode: 504,
        statusMessage: 'The vault did not answer in time',
        data: {
          reason: 'outcome-unknown',
          detail: 'The vault did not answer in time; the secret may have changed. Check Last set before trying again.',
        },
      })
    }
    return vaultProblem(e, name)
  }
  const lastSetAt = written.updatedAt ?? new Date().toISOString()
  try {
    await audit(existed ? 'secret-rotated' : 'secret-set', { name, versionId: written.versionId })
    return { name, lastSetAt }
  } catch {
    try {
      await audit('secret-set-unrecorded', { name, versionId: written.versionId })
    } catch {
      // nothing more can be recorded; the intent event and the vault's own history remain
    }
    return { name, lastSetAt, recorded: false as const }
  }
})
