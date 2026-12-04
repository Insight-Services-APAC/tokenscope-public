import { defineEventHandler } from 'h3'
import { consola } from 'consola'
import { requireRole } from '../../../../auth/rbac'
import { getTelemetryReader } from '../../../../azure/reader'
import { readSourceCoverage } from '../../../../azure/dcr-metrics'
import { measureArrivalsToday, StoredCountUnavailable } from '../../../../azure/arrivals-today'

export default defineEventHandler(async (event) => {
  await requireRole(event, 'admin')

  return measureArrivalsToday({
    now: new Date(),
    readSource: ({ windowMinutes, timeoutMs }) =>
      readSourceCoverage({
        dcrResourceId: process.env.NUXT_AZURE_DCR_RESOURCE_ID,
        miClientId: process.env.NUXT_AZURE_MI_CLIENT_ID,
        windowMinutes,
        timeoutMs,
      }),
    readStored: async (opts) => {
      let reader
      try {
        reader = getTelemetryReader()
      } catch {
        throw new StoredCountUnavailable('no telemetry reader is configured')
      }
      if (!reader.usageArrival) throw new StoredCountUnavailable('this telemetry reader cannot count stored rows')
      try {
        return await reader.usageArrival(opts)
      } catch (e) {
        consola.warn('[diagnostics:arrivals-today] stored-row count failed', e)
        throw e
      }
    },
  })
})
