import { defineEventHandler, createError } from 'h3'
import { requireRole } from '../../../../auth/rbac'
import { withRequestRls } from '../../../../db/request-rls'
import { classifyProbeError } from '../../../../utils/redact-probe-error'
import { RLS_APP_ROLE, RLS_BOOTSTRAP_TABLE_NAMES } from '../../../../db/rls-bootstrap'
import { probeRlsPosture, type RlsPostureReport } from '../../../../../scripts/preflight-rls'

export default defineEventHandler(async (event): Promise<RlsPostureReport> => {
  await requireRole(event, 'platform-admin')
  try {
    return await withRequestRls(event, (tx) =>
      probeRlsPosture(tx, {
        appRole: RLS_APP_ROLE,
        bootstrapTables: RLS_BOOTSTRAP_TABLE_NAMES,
      }),
    )
  } catch (err) {
    const { reason, correlationId } = classifyProbeError(err, 'diagnostics:rls-posture')
    throw createError({
      statusCode: 502,
      statusMessage: `rls posture probe failed: ${reason}`,
      data: { correlationId },
    })
  }
})
