import { defineEventHandler, createError, getHeader } from 'h3'
import { sql } from 'drizzle-orm'
import { requireRole } from '../../../../../auth/rbac'
import { assertSameOrigin } from '../../../../../auth/csrf'
import { withRequestRls } from '../../../../../db/request-rls'
import { recordAuditEvent } from '../../../../../db/audit'
import { requireUuidParam } from '../../../../../utils/require-uuid-param'
import { translatePgConstraintError } from '../../../../../utils/pg-constraint-error'
import { clientAddress } from '../../../../../utils/client-address'
import { refreshOpenAiRemainders, storedOpenAiDays } from '../../../../../usage/openai-reconciliation'

interface CurrentRow extends Record<string, unknown> {
  provider: string
  external_id: string
  display_name: string
  org_count: string
}

export default defineEventHandler(async (event) => {
  const caller = await requireRole(event, 'platform-admin')
  assertSameOrigin(event)
  const id = requireUuidParam(event, 'id', 'provider-enterprise id')
  const ip = clientAddress(event) ?? null
  const ua = getHeader(event, 'user-agent') ?? null

  return await withRequestRls(event, async (tx) => {
    const rows = await tx.execute<CurrentRow>(sql`
      SELECT pe.provider, pe.external_id, pe.display_name,
             (SELECT COUNT(*) FROM provider_org po WHERE po.provider_enterprise_id = pe.id)::text
               AS org_count
      FROM provider_enterprise pe WHERE pe.id = ${id}::uuid LIMIT 1
    `)
    const cur = [...rows][0]
    if (!cur) {
      throw createError({
        statusCode: 404,
        statusMessage: 'Provider enterprise not found',
        data: {
          type: 'https://tokenscope.example.com/errors/not-found',
          title: 'Provider enterprise not found',
          status: 404,
          detail: 'No provider_enterprise matches the supplied id.',
        },
      })
    }
    const orgCount = Number(cur.org_count)
    if (orgCount > 0) {
      throw createError({
        statusCode: 409,
        statusMessage: 'Enterprise has linked orgs',
        data: {
          type: 'https://tokenscope.example.com/errors/conflict',
          title: 'Enterprise has linked orgs',
          status: 409,
          detail: `This enterprise still has ${orgCount} linked org(s). Re-link or delete them before deleting the enterprise.`,
        },
      })
    }

    if (cur.provider === 'openai') {
      await tx.execute(sql`SELECT id FROM provider_enterprise WHERE id = ${id}::uuid FOR UPDATE`)
      // why(invariant): the bill rows go with the workspace, so one whose bill was ever charged stays, or past months would lose money. The row lock above is the one the bill writer and the charging switch take.
      const [bill] = await tx.execute<{ charged: boolean }>(sql`
        SELECT p.openai_charged <> '{}'::datemultirange
               OR EXISTS (SELECT 1 FROM openai_workspace_bill_day b WHERE b.connection_id = p.id AND b.charged) AS charged
          FROM provider_enterprise p WHERE p.id = ${id}::uuid`)
      if (bill?.charged) {
        throw createError({
          statusCode: 409,
          statusMessage: 'Workspace has charged costs',
          data: {
            type: 'https://tokenscope.example.com/errors/conflict',
            title: 'Workspace has charged costs',
            status: 409,
            detail:
              'Business Units have been charged for this workspace, and deleting it would take those costs out of past months. Edit it and set Usage source to "Local usage only" instead: that stops the reading and keeps the history.',
          },
        })
      }
    }
    const openAiDays = cur.provider === 'openai' ? await storedOpenAiDays(tx, id) : []
    let deleted: Awaited<ReturnType<typeof tx.execute<{ id: string }>>>
    try {
      deleted = await tx.execute<{ id: string }>(sql`
        DELETE FROM provider_enterprise WHERE id = ${id}::uuid RETURNING id::text AS id
      `)
    } catch (err: unknown) {
      translatePgConstraintError(err, {
        '23503': {
          title: 'Enterprise has linked orgs',
          detail:
            'An org was linked to this enterprise concurrently. Re-link or delete it before deleting the enterprise.',
        },
      })
    }
    if (![...deleted][0]) {
      throw createError({
        statusCode: 404,
        statusMessage: 'Provider enterprise not found',
        data: {
          type: 'https://tokenscope.example.com/errors/not-found',
          title: 'Provider enterprise not found',
          status: 404,
          detail: 'No provider_enterprise matches the supplied id.',
        },
      })
    }

    await refreshOpenAiRemainders(tx, openAiDays)

    await recordAuditEvent(tx, {
      eventType: 'provider-enterprise-deleted',
      actorTeammateId: caller.teammateId,
      subjectKind: 'provider-enterprise',
      subjectId: id,
      payload: {
        provider: cur.provider,
        external_id: cur.external_id,
        display_name: cur.display_name,
      },
      ipAddress: ip,
      userAgent: ua,
    })

    return { id, deleted: true }
  })
})
