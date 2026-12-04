import { createError, defineEventHandler, readValidatedBody } from 'h3'
import { sql } from 'drizzle-orm'
import { z } from 'zod'
import { requireRole } from '../../../../auth/rbac'
import { assertSameOrigin } from '../../../../auth/csrf'
import { withRequestRls } from '../../../../db/request-rls'
import { recordAuditEvent } from '../../../../db/audit'
import { recordOverride } from '../../../../db/audit-override'
import { requireWarningAck } from '../../../../utils/warning-ack'
import { AcknowledgedWarning, SEND_NO_ACCESS_WARNING } from '../../../../../shared/override-warnings'
import { alertKind, notify, visibleCondition } from '../../../../alerts'
import { ALERT_MENU_PAGES, type AlertMenu } from '../../../../../shared/alerts/menus'
import { roleMeetsAccess } from '../../../../../shared/nav/admin-nav'
import { isPlatformAdmin } from '../../../../../shared/auth/roles'

const Body = z.object({
  kind: z.string().min(1).max(64),
  subjectKey: z.string().min(1).max(300),
  teammateId: z.string().uuid(),
  note: z.string().trim().max(500).optional(),
  confirm: z.boolean().default(false),
  acknowledged_warning: AcknowledgedWarning,
})

const NOT_FOUND = { statusCode: 404, statusMessage: 'Not found' }

function adminMenuOf(kind: string): AlertMenu | null {
  const k = alertKind(kind)
  if (k.output !== 'page') return null
  if (k.adminMenu && ALERT_MENU_PAGES[k.adminMenu].admin) return k.adminMenu
  return ALERT_MENU_PAGES[k.menu].admin ? k.menu : null
}

export default defineEventHandler(async (event) => {
  assertSameOrigin(event)
  const session = await requireRole(event, 'admin')
  const body = await readValidatedBody(event, (d) => Body.parse(d))

  let menu: AlertMenu | null
  try {
    menu = adminMenuOf(body.kind)
  } catch {
    throw createError(NOT_FOUND)
  }
  if (!menu) throw createError(NOT_FOUND)
  const page = ALERT_MENU_PAGES[menu]

  return await withRequestRls(event, async (tx) => {
    const thing = await visibleCondition(tx, body.kind, body.subjectKey)
    if (!thing) throw createError(NOT_FOUND)
    if (thing.clearedAt && !page.history) throw createError({ statusCode: 409, statusMessage: 'This has been dealt with already.' })

    const [person] = [
      ...(await tx.execute<{ id: string; name: string; role: string; region_id: string | null; is_active: boolean; signed_in: boolean }>(sql`
        SELECT t.id::text AS id, COALESCE(NULLIF(t.display_name, ''), t.email) AS name, t.role,
               t.region_id::text AS region_id, t.is_active, t.signed_in_at IS NOT NULL AS signed_in
          FROM teammate t WHERE t.id = ${body.teammateId}::uuid
           -- why(rls): RLS does not execute for the app connection, so region scope is explicit here.
           AND (${isPlatformAdmin(session.role)}::boolean OR t.region_id = ${session.regionId}::uuid OR t.role = 'platform-admin')`)),
    ]
    if (!person || !person.is_active) throw createError({ statusCode: 404, statusMessage: 'Person not found' })
    if (!person.signed_in) {
      throw createError({
        statusCode: 422,
        statusMessage: `${person.name} has never signed in to TokenScope, so nothing can be sent to them yet.`,
      })
    }

    const regionOfThing = thing.regionId
    const canOpen =
      !!page.admin &&
      roleMeetsAccess(person.role, page.admin.access) &&
      (person.role !== 'admin' || regionOfThing === null || regionOfThing === person.region_id)
    const warning = canOpen ? null : SEND_NO_ACCESS_WARNING
    const what = typeof thing.facts.line === 'string' && thing.facts.line ? thing.facts.line : alertKind(body.kind).label

    // why(invariant): the screen prefills its note with this summary, so the person starts from what the item says.
    if (!body.confirm) return { sent: false, name: person.name, canOpen, warning, summary: what.slice(0, 500) }

    const sender = session.displayName || session.email
    const href = typeof thing.facts.href === 'string' && thing.facts.href.startsWith('/') ? thing.facts.href : page.to
    // why(invariant): a note is not a choice but the content: without one the person would receive an empty message.
    if (!canOpen && !body.note) {
      throw createError({ statusCode: 422, statusMessage: `${person.name} cannot open this page, so write a note for them: it is all they will see.` })
    }
    requireWarningAck(warning, body.acknowledged_warning)
    const r = await notify(tx, 'sent-to-you', person.id, `sent:${body.kind}:${body.subjectKey}`, {
      line: canOpen ? `${sender} sent you: ${what}` : `${sender} sent you a note`,
      ...(canOpen ? { href } : {}),
      sentByName: sender,
      sentById: session.teammateId,
      ...(body.note ? { note: body.note } : {}),
      aboutKind: body.kind,
      aboutSubject: body.subjectKey,
      canOpen,
    })
    await recordAuditEvent(tx, {
      eventType: 'alert-sent-to-person',
      actorTeammateId: session.teammateId,
      subjectKind: 'teammate',
      subjectId: person.id,
      payload: { kind: body.kind, subject_key: body.subjectKey, created: r.created, can_open: canOpen },
    })
    if (warning) {
      await recordOverride(tx, {
        actorTeammateId: session.teammateId,
        actorName: sender,
        area: 'send-to-person',
        choice: `to send ${person.name} a note about "${what}"`,
        warning,
        subjectKind: 'teammate',
        subjectId: person.id,
      })
    }
    return { sent: true, created: r.created, name: person.name, canOpen, warning }
  })
})
