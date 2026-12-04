import { defineEventHandler, createError, getHeader } from 'h3'
import { sql } from 'drizzle-orm'
import { z } from 'zod'
import { requireRole } from '../../../../../../auth/rbac'
import { assertSameOrigin } from '../../../../../../auth/csrf'
import { withRequestRls } from '../../../../../../db/request-rls'
import { getWorkerDb } from '../../../../../../db/worker-db'
import { requireUuidParam } from '../../../../../../utils/require-uuid-param'
import { readValidated } from '../../../../../../utils/validated-body'
import { recordAuditEvent } from '../../../../../../db/audit'
import { runCopilotPoolBill } from '../../../../../../workers/copilot-pool-bill'
import { clientAddress } from '../../../../../../utils/client-address'

const MAX_LOOKBACK_MONTHS = 36

const Body = z.object({
  month: z.string().regex(/^\d{4}-(0[1-9]|1[0-2])$/, "month must be 'YYYY-MM'"),
  reason: z.string().min(3).max(2000),
})

function badRequest(detail: string): never {
  throw createError({
    statusCode: 400,
    statusMessage: 'Invalid Copilot bill re-pull request',
    data: {
      type: 'https://tokenscope.example.com/errors/validation',
      title: 'Invalid Copilot bill re-pull request',
      status: 400,
      detail,
    },
  })
}

function assertMonthInBounds(month: string, now: Date): void {
  const [y, m] = month.split('-').map(Number) as [number, number]
  const target = Date.UTC(y, m - 1, 1)
  const current = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1)
  if (target > current) {
    badRequest(
      `month '${month}' is in the future — the bill for a month that has not happened cannot be re-pulled.`,
    )
  }
  const monthsBack = (current - target) / (1000 * 60 * 60 * 24 * 30.4368)
  if (monthsBack > MAX_LOOKBACK_MONTHS + 1) {
    badRequest(
      `month '${month}' is more than ${MAX_LOOKBACK_MONTHS} months in the past — a re-pull this old is out of bounds for this route.`,
    )
  }
}

export default defineEventHandler(async (event) => {
  const caller = await requireRole(event, 'platform-admin')
  assertSameOrigin(event)
  const providerEnterpriseId = requireUuidParam(event, 'id', 'provider-enterprise id')
  const body = await readValidated(event, Body)
  const ip = clientAddress(event) ?? null
  const ua = getHeader(event, 'user-agent') ?? null
  const now = new Date()

  assertMonthInBounds(body.month, now)
  const monthStart = `${body.month}-01`

  await withRequestRls(event, async (db) => {
    const ent = await db.execute<{
      id: string
      provider: string
      external_id: string
      reconciliation_mode: string
    }>(sql`
      SELECT id::text AS id, provider, external_id, reconciliation_mode
      FROM provider_enterprise WHERE id = ${providerEnterpriseId}::uuid
    `)
    const row = ent[0]
    if (!row) {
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
    if (row.provider !== 'github') {
      badRequest('the Copilot pooled-bill re-pull applies to github enterprises only.')
    }
    if (row.reconciliation_mode !== 'reconciled') {
      badRequest("the enterprise's reconciliation_mode must be 'reconciled' to re-pull its bill.")
    }

    await recordAuditEvent(db, {
      eventType: 'copilot-bill-repull-triggered',
      actorTeammateId: caller.teammateId,
      subjectKind: 'provider-enterprise',
      subjectId: providerEnterpriseId,
      payload: { month: body.month, reason: body.reason },
      ipAddress: ip,
      userAgent: ua,
    })
  })

  // why(rls): the re-pull runs on the worker pool's estate-wide identity; validation and audit stay on the caller's request lane
  const workerDb = await getWorkerDb()
  const result = await runCopilotPoolBill(workerDb, {
    now,
    enterpriseId: providerEnterpriseId,
    explicitMonths: [monthStart],
  })

  if (result.enterprisesErrored > 0) {
    await withRequestRls(event, (db) =>
      recordAuditEvent(db, {
        eventType: 'copilot-bill-repull-failed',
        actorTeammateId: caller.teammateId,
        subjectKind: 'provider-enterprise',
        subjectId: providerEnterpriseId,
        payload: {
          month: body.month,
          reason: body.reason,
          failure: 'worker-error',
          enterprisesErrored: result.enterprisesErrored,
        },
        ipAddress: ip,
        userAgent: ua,
      }),
    )
    throw createError({
      statusCode: 502,
      statusMessage: 'Copilot bill re-pull failed',
      data: {
        type: 'https://tokenscope.example.com/errors/copilot-bill-repull',
        title: 'Copilot bill re-pull failed',
        status: 502,
        detail: `The Copilot bill re-pull for ${body.month} failed before the rewrite committed. No partial result was applied; retry after checking worker diagnostics.`,
      },
    })
  }

  await withRequestRls(event, (db) =>
    recordAuditEvent(db, {
      eventType: 'copilot-bill-repull-completed',
      actorTeammateId: caller.teammateId,
      subjectKind: 'provider-enterprise',
      subjectId: providerEnterpriseId,
      payload: {
        month: body.month,
        reason: body.reason,
        orgRowsWritten: result.orgRowsWritten,
        residualRowsWritten: result.residualRowsWritten,
        overageAllocationsComputed: result.overageAllocationsComputed,
        overageAllocationsUnallocated: result.overageAllocationsUnallocated,
      },
      ipAddress: ip,
      userAgent: ua,
    }),
  )

  return { month: body.month, result }
})
