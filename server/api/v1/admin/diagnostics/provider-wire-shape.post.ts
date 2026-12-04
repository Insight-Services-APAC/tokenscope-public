import { defineEventHandler, getHeader } from 'h3'
import { z } from 'zod'
import { readValidated } from '../../../../utils/validated-body'
import { requireRole } from '../../../../auth/rbac'
import { assertSameOrigin } from '../../../../auth/csrf'
import { withRequestRls } from '../../../../db/request-rls'
import { recordAuditEvent } from '../../../../db/audit'
import { isRealUtcDay } from '#shared/schemas/activity'
import {
  runWireShapeProbe,
  defaultProbeDay,
  STORED_DEFAULT_WINDOW_DAYS,
  STORED_DEFAULT_ROW_LIMIT,
  STORED_MAX_ROW_LIMIT,
  type WireShapeReport,
} from '../../../../diagnostics/provider-wire-probe'
import { clientAddress } from '../../../../utils/client-address'

const DAY_RE = /^\d{4}-\d{2}-\d{2}$/

const Body = z.object({
  mode: z.enum(['live', 'stored', 'both']).default('stored'),
  day: z
    .string()
    .regex(DAY_RE, 'day must be a UTC calendar day formatted YYYY-MM-DD')
    .refine(isRealUtcDay, 'not a real calendar day')
    .optional(),
  storedWindowDays: z.number().int().min(1).max(365).default(STORED_DEFAULT_WINDOW_DAYS),
  storedRowLimit: z.number().int().min(1).max(STORED_MAX_ROW_LIMIT).default(STORED_DEFAULT_ROW_LIMIT),
})

function auditSurfaces(report: WireShapeReport): Record<string, unknown>[] {
  const rows: Record<string, unknown>[] = []
  for (const s of [...report.live, ...report.stored]) {
    rows.push({
      id: s.id,
      mode: s.mode,
      status: s.status,
      item_count: s.status === 'ok' ? s.summary.itemCount : null,
      drift_status: s.status === 'ok' ? s.drift.status : null,
      undeclared_count: s.status === 'ok' ? s.undeclared.paths.length : null,
      provider_status: s.mode === 'live' && s.status === 'errored' ? s.error.status : null,
    })
  }
  return rows
}

export default defineEventHandler(async (event) => {
  const caller = await requireRole(event, 'platform-admin')
  assertSameOrigin(event)
  const body = await readValidated(event, Body)
  const ip = clientAddress(event) ?? null
  const ua = getHeader(event, 'user-agent') ?? null
  const day = body.day ?? defaultProbeDay()

  const request = {
    mode: body.mode,
    day,
    stored_window_days: body.storedWindowDays,
    stored_row_limit: body.storedRowLimit,
  }
  const audit = (eventType: string, payload: Record<string, unknown>) =>
    withRequestRls(event, (tx) =>
      recordAuditEvent(tx, {
        eventType,
        actorTeammateId: caller.teammateId,
        subjectKind: 'provider-wire-shape',
        subjectId: null,
        payload,
        ipAddress: ip,
        userAgent: ua,
      }),
    )

  await audit('provider-wire-shape-probe-attempted', { ...request, phase: 'attempt' })

  let report
  try {
    report = await runWireShapeProbe((fn) => withRequestRls(event, fn), {
      mode: body.mode,
      day,
      storedWindowDays: body.storedWindowDays,
      storedRowLimit: body.storedRowLimit,
    })
  } catch (err) {
    await audit('provider-wire-shape-probed', {
      ...request,
      outcome: 'failed',
      error: err instanceof Error ? err.name : 'unknown',
      surfaces: [],
    }).catch(() => undefined)
    throw err
  }

  await audit('provider-wire-shape-probed', {
    ...request,
    outcome: 'completed',
    surfaces: auditSurfaces(report),
  })

  return report
})
