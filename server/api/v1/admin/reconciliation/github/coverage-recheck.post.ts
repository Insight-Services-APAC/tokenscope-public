import { defineEventHandler, createError, getHeader } from 'h3'
import { sql } from 'drizzle-orm'
import { z } from 'zod'
import { requireRole } from '../../../../../auth/rbac'
import { assertSameOrigin } from '../../../../../auth/csrf'
import { withRequestRls } from '../../../../../db/request-rls'
import { readValidated } from '../../../../../utils/validated-body'
import { recordAuditEvent } from '../../../../../db/audit'
import {
  computeEnterpriseCoverage,
  type CoverageEnterpriseRow,
} from '../../../../../reconciliation/github-coverage'
import {
  loadPersistedEnterpriseCoverage,
  persistEnterpriseCoverage,
} from '../../../../../reconciliation/coverage-store'
import { reconcileCoverageTransitions } from '../../../../../reconciliation/coverage-alerts'
import { clientAddress } from '../../../../../utils/client-address'

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const Body = z.object({ enterpriseId: z.string().regex(UUID_RE) })

interface Row extends Record<string, unknown> {
  id: string
  provider: string
  external_id: string
  github_app_id: string | null
}

export default defineEventHandler(async (event) => {
  const caller = await requireRole(event, 'platform-admin')
  assertSameOrigin(event)
  const body = await readValidated(event, Body)
  const ip = clientAddress(event) ?? null
  const ua = getHeader(event, 'user-agent') ?? null

  return withRequestRls(event, async (db) => {
    const rows = await db.execute<Row>(sql`
      SELECT id::text AS id, provider, external_id, github_app_id
      FROM provider_enterprise WHERE id = ${body.enterpriseId}::uuid LIMIT 1
    `)
    const row = [...rows][0]
    if (!row) {
      throw createError({
        statusCode: 404,
        statusMessage: 'Enterprise not found',
        data: {
          type: 'https://tokenscope.example.com/errors/not-found',
          title: 'Enterprise not found',
          status: 404,
          detail: 'No provider_enterprise matches enterpriseId.',
        },
      })
    }
    if (row.provider !== 'github') {
      throw createError({
        statusCode: 400,
        statusMessage: 'Not a GitHub enterprise',
        data: {
          type: 'https://tokenscope.example.com/errors/validation',
          title: 'Not a GitHub enterprise',
          status: 400,
          detail: 'Coverage recheck is GitHub-only.',
        },
      })
    }

    const ent: CoverageEnterpriseRow = {
      enterpriseId: row.id,
      externalId: row.external_id,
      githubAppId: row.github_app_id,
    }

    await recordAuditEvent(db, {
      eventType: 'github-coverage-recheck-triggered',
      actorTeammateId: caller.teammateId,
      subjectKind: 'provider-enterprise',
      subjectId: row.id,
      payload: { externalId: row.external_id },
      ipAddress: ip,
      userAgent: ua,
    })

    const prior = await loadPersistedEnterpriseCoverage(db, ent.enterpriseId)
    const result = await computeEnterpriseCoverage(db, ent)
    const now = new Date()
    await db.transaction(async (tx) => {
      await persistEnterpriseCoverage(tx, result, { now })
      await reconcileCoverageTransitions(tx, ent, prior, result, now)
    })

    await recordAuditEvent(db, {
      eventType: 'github-coverage-recheck-completed',
      actorTeammateId: caller.teammateId,
      subjectKind: 'provider-enterprise',
      subjectId: row.id,
      payload: {
        externalId: row.external_id,
        censusAvailable: result.census.available,
        censusReason: result.census.reason,
        denominator: result.summary.denominator,
        connected: result.summary.connected,
        states: result.summary.states,
        probesCapped: result.probesCapped,
      },
      ipAddress: ip,
      userAgent: ua,
    })

    return { result }
  })
})
