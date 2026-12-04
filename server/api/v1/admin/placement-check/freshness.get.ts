import { defineEventHandler } from 'h3'
import { sql } from 'drizzle-orm'
import { requireRole } from '../../../../auth/rbac'
import { withRequestRls } from '../../../../db/request-rls'
import { requestClock } from '../../../../utils/request-clock'
import { loadOrgSetupRead, loadOrgSetupSettings } from '../../../../reconciliation/org-setup-store'
import {
  placementStaleAfterHours,
  placementStaleReason,
  type PlacementFreshness,
} from '../../../../../shared/placement/precedence'

// why(rbac): the directory read and the placement check are one cycle (currentPlacementCycle), and starting one is platform-admin only, so only that role may ask how old it is.
export default defineEventHandler(async (event): Promise<PlacementFreshness> => {
  await requireRole(event, 'platform-admin')
  const nowIso = requestClock(event).now
  const { read, rosterReadAt, lastRunAt, cadence, topSet } = await withRequestRls(event, async (tx) => {
    const [r, settings, run, roster] = await Promise.all([
      loadOrgSetupRead(tx, nowIso),
      loadOrgSetupSettings(tx),
      tx.execute<{ started_at: string | null }>(sql`
        SELECT to_char(started_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS started_at
        FROM worker_run WHERE worker_name = 'placement-check' AND status IN ('success', 'failure', 'running') AND (result->>'skipped') IS NULL
        ORDER BY started_at DESC, id DESC LIMIT 1`),
      tx.execute<{ read_at: string | null }>(sql`
        SELECT to_char(read_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS read_at FROM directory_roster_read LIMIT 1`),
    ])
    return {
      read: r,
      rosterReadAt: [...roster][0]?.read_at ?? null,
      lastRunAt: [...run][0]?.started_at ?? null,
      cadence: settings.top ? settings.readCadence : null,
      topSet: Boolean(settings.top),
    }
  })
  const complete = read.startedAt != null && read.complete && read.failed === 0
  const staleAfterHours = placementStaleAfterHours(cadence)
  const staleReason = placementStaleReason({ startedAt: read.startedAt, lastRunAt, now: nowIso, cadence })
  return {
    startedAt: read.startedAt,
    rosterReadAt,
    lastRunAt,
    readCadence: cadence,
    remaining: read.remaining,
    failed: read.failed,
    complete,
    now: nowIso,
    stale: staleReason !== null,
    topSet,
    staleReason,
    staleAfterHours,
  }
})
