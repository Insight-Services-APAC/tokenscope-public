import { defineEventHandler, createError } from 'h3'
import { requireRole } from '../../../../auth/rbac'
import { runNetworkCheck } from '../../../../azure/network-check'
import { classifyProbeError } from '../../../../utils/redact-probe-error'

export default defineEventHandler(async (event) => {
  await requireRole(event, 'platform-admin')
  try {
    return await runNetworkCheck()
  } catch (err) {
    const { reason, correlationId } = classifyProbeError(err, 'diagnostics:network-check')
    throw createError({
      statusCode: 502,
      statusMessage: `network check failed: ${reason}`,
      data: { correlationId },
    })
  }
})
