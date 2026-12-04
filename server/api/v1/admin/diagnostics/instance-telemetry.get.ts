import { defineEventHandler } from 'h3'
import { z } from 'zod'
import { sql } from 'drizzle-orm'
import { getValidated } from '../../../../utils/validated-body'
import { requireRole, requireRegionScope } from '../../../../auth/rbac'
import { withRequestRls } from '../../../../db/request-rls'
import { getTelemetryReader, type InstancePresence } from '../../../../azure/reader'
import { classifyTelemetry } from '../../../../utils/telemetry-verdict'
import { classifyProbeError } from '../../../../utils/redact-probe-error'

const Query = z.object({
  instanceId: z.string().uuid(),
  hours: z.coerce.number().int().min(1).max(24 * 90).default(168),
})

export default defineEventHandler(async (event) => {
  await requireRole(event, 'admin')
  const { instanceId, hours } = await getValidated(event, Query)

  return withRequestRls(event, async (db) => {
    const instRows = await db.execute<{
      instance_id: string
      region_id: string
      teammate_email: string | null
      last_bearer_at: string | null
      ts_actual_end: string | null
      client_plugin_version: string | null
      client_cli_version: string | null
      client_version_at: string | null
      client_platform: string | null
      client_surface: string | null
      setup_mode: string | null
    }>(sql`
      SELECT ia.instance_id::text        AS instance_id,
             t.region_id::text           AS region_id,
             t.email                     AS teammate_email,
             ia.last_bearer_at::text     AS last_bearer_at,
             ia.ts_actual_end::text      AS ts_actual_end,
             ia.client_plugin_version    AS client_plugin_version,
             ia.client_cli_version       AS client_cli_version,
             ia.client_version_at::text  AS client_version_at,
             ia.client_platform          AS client_platform,
             ia.client_surface           AS client_surface,
             ia.setup_mode               AS setup_mode
        FROM instance_attestation ia
        LEFT JOIN teammate t ON t.id = ia.teammate_id
       WHERE ia.instance_id = ${instanceId}::uuid
       LIMIT 1
    `)
    const inst = [...instRows][0] ?? null

    if (inst !== null) {
      await requireRegionScope(event, inst.region_id)
    }

    const ledgerRows = await db.execute<{
      records: string
      first_ts: string | null
      last_ts: string | null
    }>(sql`
      SELECT COUNT(*)::text        AS records,
             MIN(ts_event)::text   AS first_ts,
             MAX(ts_event)::text   AS last_ts
        FROM attribution_record
       WHERE instance_id = ${instanceId}::uuid
         AND ts_event >= NOW() - (${hours} * INTERVAL '1 hour')
    `)
    const ledger = [...ledgerRows][0]
    const attributedRecords = Number(ledger?.records ?? 0)

    let presence: InstancePresence | null = null
    let ingestError: string | null = null
    let ingestErrorCorrelationId: string | null = null
    if (inst === null) {
      ingestError = 'instance not found'
    } else try {
      const reader = getTelemetryReader()
      if (typeof reader.instancePresence !== 'function') {
        ingestError = 'the configured telemetry reader cannot answer instance-presence queries'
      } else {
        presence = await reader.instancePresence(instanceId, hours)
      }
    } catch (err) {
      const classified = classifyProbeError(err, 'instance-telemetry:ingest-probe')
      ingestError = classified.reason
      ingestErrorCorrelationId = classified.correlationId
    }

    const outcome = classifyTelemetry({
      ingest: presence ? { records: presence.records, usageRecords: presence.usageRecords } : null,
      attributedRecords,
    })

    return {
      instanceId,
      windowHours: hours,
      known: inst !== null,
      instance: inst
        ? {
            teammateEmail: inst.teammate_email,
            lastBearerAt: inst.last_bearer_at,
            endedAt: inst.ts_actual_end,
            clientPluginVersion: inst.client_plugin_version,
            clientCliVersion: inst.client_cli_version,
            clientVersionAt: inst.client_version_at,
            clientPlatform: inst.client_platform,
            clientSurface: inst.client_surface,
            setupMode: inst.setup_mode,
          }
        : null,
      ingest: presence
        ? {
            reachable: true,
            records: presence.records,
            usageRecords: presence.usageRecords,
            firstSeen: presence.firstSeen,
            lastSeen: presence.lastSeen,
          }
        : { reachable: false, error: ingestError, errorCorrelationId: ingestErrorCorrelationId },
      attribution: {
        records: attributedRecords,
        firstTsEvent: ledger?.first_ts ?? null,
        lastTsEvent: ledger?.last_ts ?? null,
      },
      verdict: outcome.verdict,
      side: outcome.side,
      interpretation: outcome.interpretation,
    }
  })
})
