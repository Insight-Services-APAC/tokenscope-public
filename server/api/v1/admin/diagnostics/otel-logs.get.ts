import { defineEventHandler, createError } from 'h3'
import { getValidated } from '../../../../utils/validated-body'
import { z } from 'zod'
import { requireRole } from '../../../../auth/rbac'
import { LogAnalyticsReader, serializeQueryError } from '../../../../azure/reader'

const QuerySchema = z.object({
  hours: z.coerce.number().int().min(1).max(168).optional(),
  limit: z.coerce.number().int().min(1).max(100).optional(),
})

export default defineEventHandler(async (event) => {
  await requireRole(event, 'platform-admin')

  const { hours, limit } = await getValidated(event, QuerySchema)

  const workspaceId = process.env.NUXT_LOG_ANALYTICS_WORKSPACE_ID
  const miClientId = process.env.NUXT_AZURE_MI_CLIENT_ID
  const config = {
    telemetryReader: process.env.NUXT_TELEMETRY_READER ?? null,
    workspaceIdSet: Boolean(workspaceId),
    miClientId: miClientId ?? null,
    logsEndpointHost: (() => {
      try {
        return new URL(process.env.NUXT_AZURE_MONITOR_LOGS_ENDPOINT ?? '').host
      } catch {
        return null
      }
    })(),
  }

  if (process.env.NUXT_TELEMETRY_READER !== 'log-analytics' || !workspaceId) {
    throw createError({
      statusCode: 503,
      statusMessage: 'Log Analytics reader not configured',
      data: { config },
    })
  }

  // why(security): no caller-supplied query endpoint; a hostname regex is not a network boundary for this identity-authenticated query.
  const queryEndpoint = process.env.NUXT_AZURE_MONITOR_QUERY_ENDPOINT
  const reader = new LogAnalyticsReader(workspaceId, { miClientId, queryEndpoint })

  try {
    const { workspaceId: _workspaceId, ...result } = await reader.diagnosticOtelLogs({ hours, limit })
    void _workspaceId
    return { config, ...result }
  } catch (err) {
    return { config, fatalError: serializeQueryError(err) }
  }
})
