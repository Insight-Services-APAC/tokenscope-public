import type { PostgresJsDatabase } from 'drizzle-orm/postgres-js'
import { sql } from 'drizzle-orm'
import type * as schema from '../../drizzle/schema'
import { reportCondition, clearUnseen, startRun } from '../alerts'
import { deviceLabel } from '../../shared/schemas/device-name'

type AnyDb = PostgresJsDatabase<Record<string, never>> | PostgresJsDatabase<typeof schema> | PostgresJsDatabase<Record<string, unknown>>

export const ATTRIBUTION_GAP = 'attribution-gap'

const DEFAULT_GAP_HOURS = 72

const DEFAULT_LIVE_HOURS = 24

export interface AttributionGapInstance {
  instanceId: string
  teammateId: string | null
  email: string | null
  ownerName: string | null
  ownerRegionId: string | null
  deviceLabel: string
  lastBearerAt: string
  lastAttributedAt: string | null
  gapHours: number
}

export interface AttributionGapResult {
  scanned: number
  gapsFound: number
  alertsDispatched: number
  skippedExisting: number
  autoResolved: number
  capHit: number | null
  instances: AttributionGapInstance[]
}

const DEFAULT_LIMIT = 200
const ALERT_LIMIT = 100_000

interface GapOpts { gapHours?: number; liveHours?: number; limit?: number; regionId?: string | null }

function positiveOr(v: number | undefined, fallback: number): number {
  return Number.isFinite(v) && (v as number) > 0 ? (v as number) : fallback
}

function gapSelect(opts: GapOpts) {
  const gapHours = positiveOr(opts.gapHours, DEFAULT_GAP_HOURS)
  const liveHours = positiveOr(opts.liveHours, DEFAULT_LIVE_HOURS)
  const regionId = opts.regionId ?? null
  // why(rbac): use the teammate's CURRENT region, not the attestation's stamp.
  const regionClause = regionId ? sql`AND t.region_id = ${regionId}::uuid` : sql``
  return sql`
    SELECT sa.instance_id::text                                    AS instance_id,
           sa.teammate_id::text                                    AS teammate_id,
           t.email                                                 AS email,
           t.display_name                                          AS owner_name,
           t.region_id::text                                       AS owner_region_id,
           sa.tool                                                 AS tool,
           sa.display_name                                         AS device_name,
           sa.last_bearer_at::text                                 AS last_bearer_at,
           MAX(ar.ts_event)::text                                  AS last_attributed_at,
           (EXTRACT(EPOCH FROM (sa.last_bearer_at - MAX(ar.ts_event))) / 3600)::numeric(12,2)::text AS gap_hours
      FROM instance_attestation sa
      LEFT JOIN teammate t ON t.id = sa.teammate_id
      JOIN attribution_record ar ON ar.instance_id = sa.instance_id
     WHERE sa.ts_purged IS NULL
       AND sa.ts_actual_end IS NULL
       AND sa.attestation_state IN ('attested', 'unassigned')
       ${regionClause}
       AND NOT EXISTS (
         SELECT 1 FROM teammate tr
          WHERE tr.id = sa.teammate_id AND tr.emit_revoked_at IS NOT NULL AND tr.emit_revoked_at > sa.ts_start
       )
       AND sa.last_bearer_at >= NOW() - (${liveHours} * INTERVAL '1 hour')
     GROUP BY sa.instance_id, sa.teammate_id, t.email, t.display_name, t.region_id, sa.tool, sa.display_name, sa.last_bearer_at
    HAVING sa.last_bearer_at - MAX(ar.ts_event) > (${gapHours} * INTERVAL '1 hour')
  `
}

export async function findAttributionGaps(
  db: AnyDb,
  opts: GapOpts = {},
): Promise<AttributionGapInstance[]> {
  const limit = positiveOr(opts.limit, DEFAULT_LIMIT)
  const rows = await db.execute<{
    instance_id: string
    teammate_id: string | null
    email: string | null
    owner_name: string | null
    owner_region_id: string | null
    tool: string | null
    device_name: string | null
    last_bearer_at: string
    last_attributed_at: string | null
    gap_hours: string
  }>(sql`
    ${gapSelect(opts)}
     ORDER BY sa.last_bearer_at - MAX(ar.ts_event) DESC
     LIMIT ${limit}
  `)

  return [...rows].map((r) => ({
    instanceId: r.instance_id,
    teammateId: r.teammate_id,
    email: r.email,
    ownerName: r.owner_name,
    ownerRegionId: r.owner_region_id,
    deviceLabel: deviceLabel({ instance_id: r.instance_id, tool: r.tool, display_name: r.device_name }),
    lastBearerAt: r.last_bearer_at,
    lastAttributedAt: r.last_attributed_at,
    gapHours: Number(r.gap_hours),
  }))
}

export function attributionGapHref(inst: Pick<AttributionGapInstance, 'email' | 'ownerRegionId'>): string {
  const q = new URLSearchParams()
  if (inst.email) q.set('q', inst.email)
  if (inst.ownerRegionId) q.set('region', inst.ownerRegionId)
  const qs = q.toString()
  return qs ? `/admin/instances?${qs}` : '/admin/instances'
}

export function attributionGapLine(inst: Pick<AttributionGapInstance, 'ownerName' | 'email' | 'deviceLabel'>, days: number): string {
  const owner = inst.ownerName?.trim() || inst.email || 'Someone'
  return `${owner}'s device ${inst.deviceLabel} is sending usage that is not reaching reports (${days} day${days === 1 ? '' : 's'} behind)`
}

export async function runAttributionGap(
  db: PostgresJsDatabase<typeof schema>,
  opts: { gapHours?: number; liveHours?: number; limit?: number; now?: Date } = {},
): Promise<AttributionGapResult> {
  const now = opts.now ?? new Date()
  const runStarted = await startRun(db)
  const limit = positiveOr(opts.limit, ALERT_LIMIT)
  const fetched = await findAttributionGaps(db, { ...opts, limit: limit + 1 })
  const capHit = fetched.length > limit ? limit : null
  const instances = capHit === null ? fetched : fetched.slice(0, limit)
  if (capHit !== null) {
    console.warn(
      `[attribution-gap] gapped-instance cap hit (${limit}); only the ${limit} widest gaps were alerted this tick.`,
    )
  }

  const stillGapped = sql`(SELECT g.instance_id::uuid FROM (${gapSelect(opts)}) g)`
  const resolvedHealth = await db.execute<{ id: string }>(sql`
    UPDATE instance_attestation_health
       SET resolved_at = ${now.toISOString()}::timestamptz
     WHERE status = ${ATTRIBUTION_GAP}
       AND resolved_at IS NULL
       AND instance_id NOT IN ${stillGapped}
    RETURNING id::text AS id
  `)
  let autoResolved = [...resolvedHealth].length

  let alertsDispatched = 0
  let skippedExisting = 0

  for (const inst of instances) {
    await db.execute(sql`
      INSERT INTO instance_attestation_health (instance_id, status, payload)
      SELECT ${inst.instanceId}::uuid, ${ATTRIBUTION_GAP},
             ${JSON.stringify({ detectedBy: 'attribution-gap', gapHours: inst.gapHours, lastAttributedAt: inst.lastAttributedAt })}::jsonb
       WHERE NOT EXISTS (
         SELECT 1 FROM instance_attestation_health
          WHERE instance_id = ${inst.instanceId}::uuid AND status = ${ATTRIBUTION_GAP} AND resolved_at IS NULL
       )
      ON CONFLICT DO NOTHING
    `)

    const days = Math.floor(inst.gapHours / 24)
    const reported = await reportCondition(
      db,
      'attribution-gap',
      { key: `instance:${inst.instanceId}`, teammateId: inst.teammateId },
      {
        line: attributionGapLine(inst, days),
        href: attributionGapHref(inst),
        instance_id: inst.instanceId,
        teammate: inst.email,
        teammate_id: inst.teammateId,
        last_bearer_at: inst.lastBearerAt,
        last_attributed_at: inst.lastAttributedAt,
        gap_hours: inst.gapHours,
        summary:
          'This device minted an ingest credential recently (so it is running and exporting) but its most recent attributed spend is days older. Emission auth is healthy; the loss is between ingest and attribution_record.',
        hint:
          'Go to Admin → Diagnostics → Attribution gaps. Press "Diagnose" on the device FIRST: it reports whether its telemetry is in ingest at all for the window, which is what separates a joiner fault (ours: recoverable by re-reading) from a client fault (theirs: nothing to re-read, check the reported plugin/CLI versions). If it is ours, use the re-read control on the same card; the runbook is docs/development/joiner-dead-zone-recovery.md. Azure accepting an export (HTTP 204) does NOT mean it was attributed.',
        detectedAt: now.toISOString(),
      },
    )
    if (reported.opened) alertsDispatched += 1
    else skippedExisting += 1
  }
  if (capHit === null) autoResolved += await clearUnseen(db, 'attribution-gap', runStarted)

  return {
    scanned: instances.length,
    gapsFound: instances.length,
    alertsDispatched,
    skippedExisting,
    autoResolved,
    capHit,
    instances,
  }
}
