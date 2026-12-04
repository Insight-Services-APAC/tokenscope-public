import type { PostgresJsDatabase } from 'drizzle-orm/postgres-js'
import { sql } from 'drizzle-orm'
import type * as schema from '../../drizzle/schema'
import { recordAuditEvent } from '../db/audit'
import {
  getDirectoryUserByOidStrict,
  WORKER_GRAPH_RETRIES,
  type DirectoryUser,
} from '../azure/directory'
import { isExcludedUpn, loadDirectoryExclusionPatterns } from '../utils/directory-exclusions'
import { isUuid } from '../utils/uuid'

type Db = PostgresJsDatabase<typeof schema>

export const PRIVILEGED_CLEANUP_BUDGET_MS = 150_000

const KV_MOUNT = 'privileged-identity-cleanup'
const KV_REPORT_CURSOR_KEY = 'report-cursor'

async function loadReportCursor(db: Db): Promise<string> {
  const rows = await db.execute<{ value: string }>(sql`
    SELECT value FROM kv_store WHERE mount = ${KV_MOUNT} AND key = ${KV_REPORT_CURSOR_KEY}`)
  const v = [...rows][0]?.value
  return v != null && isUuid(v) ? v : ''
}

async function saveReportCursor(db: Db, id: string): Promise<void> {
  await db.execute(sql`
    INSERT INTO kv_store (mount, key, value, expires_at, updated_at)
    VALUES (${KV_MOUNT}, ${KV_REPORT_CURSOR_KEY}, ${id}, NULL, now())
    ON CONFLICT (mount, key) DO UPDATE SET value = EXCLUDED.value, expires_at = NULL, updated_at = now()`)
}

async function clearReportCursor(db: Db): Promise<void> {
  await db.execute(sql`DELETE FROM kv_store WHERE mount = ${KV_MOUNT} AND key = ${KV_REPORT_CURSOR_KEY}`)
}

export interface PrivilegedIdentityCleanupResult {
  mode: 'report' | 'apply'
  considered: number
  excluded: number
  candidates: number
  flagged: number
  cleaned: number
  aborted: boolean
  saturated: boolean
  deadlineHit: boolean
  errors: number
}

interface Cap {
  maxAbs: number
  maxPct: number
}

interface CandidateRow {
  id: string
  entra_oid: string
  email: string
  upn: string | null
}

export async function runPrivilegedIdentityCleanup(
  db: Db,
  opts?: {
    apply?: boolean
    cap?: Partial<Cap>
    lookupByOid?: (oid: string) => Promise<DirectoryUser | null>
    limit?: number
    budgetMs?: number
    now?: () => number
  },
): Promise<PrivilegedIdentityCleanupResult> {
  const mode = opts?.apply ? 'apply' : 'report'
  const now = opts?.now ?? Date.now
  const deadline = now() + (opts?.budgetMs ?? PRIVILEGED_CLEANUP_BUDGET_MS)
  const lookupByOid =
    opts?.lookupByOid ??
    ((oid: string) => getDirectoryUserByOidStrict(oid, { retries: WORKER_GRAPH_RETRIES, deadline }))
  const limit = opts?.limit ?? 20_000
  const PAGE = 500
  const cap: Cap = { maxAbs: opts?.cap?.maxAbs ?? 50, maxPct: opts?.cap?.maxPct ?? 0.1 }
  const result: PrivilegedIdentityCleanupResult = {
    mode,
    considered: 0,
    excluded: 0,
    candidates: 0,
    flagged: 0,
    cleaned: 0,
    aborted: false,
    saturated: false,
    deadlineHit: false,
    errors: 0,
  }

  const patterns = await loadDirectoryExclusionPatterns(db)
  if (patterns.length === 0) return result

  const candidates: CandidateRow[] = []
  let cursor = mode === 'report' ? await loadReportCursor(db) : ''
  let lastDone: string | null = null
  let scanErrors = 0
  scan: while (result.considered < limit) {
    const rows = await db.execute<{ id: string; entra_oid: string; email: string }>(sql`
      SELECT id::text AS id, entra_oid, email FROM teammate
      WHERE is_active = TRUE AND NOT provisional
        AND entra_oid NOT LIKE 'bill:%' AND entra_oid NOT LIKE 'provisional:%'
        AND id::text > ${cursor}
      ORDER BY id
      LIMIT ${PAGE}
    `)
    const page = [...rows]
    if (page.length === 0) break
    cursor = page[page.length - 1]!.id

    for (const row of page) {
      if (result.considered >= limit) {
        result.saturated = true
        break scan
      }
      if (now() >= deadline) {
        result.deadlineHit = true
        break scan
      }
      const doneBefore = lastDone
      lastDone = row.id
      result.considered++
      try {
        const dir = await lookupByOid(row.entra_oid)
        if (!dir || !isExcludedUpn(dir.upn, patterns)) continue
        result.excluded++

        const safety = [
          ...(await db.execute<{
            role: string
            is_leader: boolean
            has_instance: boolean
            has_attribution: boolean
            has_live_token: boolean
            has_allocation: boolean
            has_active_ownership: boolean
            has_pm_assignment: boolean
          }>(sql`
            SELECT t.role,
              EXISTS(SELECT 1 FROM region_leader rl WHERE rl.leader_oid = t.entra_oid AND rl.revoked_at IS NULL) AS is_leader,
              EXISTS(SELECT 1 FROM instance_attestation ia WHERE ia.teammate_id = t.id) AS has_instance,
              EXISTS(SELECT 1 FROM attribution_record ar WHERE ar.teammate_id = t.id) AS has_attribution,
              EXISTS(SELECT 1 FROM oauth_token ot WHERE ot.teammate_id = t.id AND ot.revoked_at IS NULL) AS has_live_token,
              EXISTS(SELECT 1 FROM allocation al WHERE al.scope_type = 'project' AND al.teammate_id = t.id AND upper_inf(al.effective)) AS has_allocation,
              EXISTS(SELECT 1 FROM cou_owner co WHERE co.teammate_id = t.id AND co.revoked_at IS NULL) AS has_active_ownership,
              EXISTS(SELECT 1 FROM project_assignment pa WHERE pa.teammate_id = t.id AND pa.role = 'manager' AND upper_inf(pa.effective)) AS has_pm_assignment
            FROM teammate t WHERE t.id = ${row.id}::uuid
          `)),
        ][0]
        const safe =
          safety != null &&
          safety.role === 'developer' &&
          !safety.is_leader &&
          !safety.has_instance &&
          !safety.has_attribution &&
          !safety.has_live_token &&
          !safety.has_allocation &&
          !safety.has_active_ownership &&
          !safety.has_pm_assignment
        if (!safe) {
          result.flagged++
          await recordAuditEvent(db, {
            eventType: 'teammate-excluded-flagged',
            actorSystem: 'privileged-identity-cleanup-worker',
            subjectKind: 'teammate',
            subjectId: row.id,
            payload: {
              oid: row.entra_oid,
              upn: dir.upn,
              email: row.email,
              reason: safety == null ? 'row-vanished' : 'not-inert',
              role: safety?.role ?? null,
            },
          })
          continue
        }
        result.candidates++
        candidates.push({ id: row.id, entra_oid: row.entra_oid, email: row.email, upn: dir.upn })
      } catch {
        result.errors++
        scanErrors++
        if (now() >= deadline) {
          lastDone = doneBefore
          result.deadlineHit = true
          break scan
        }
      }
    }
  }

  if (!result.deadlineHit && result.considered >= limit) result.saturated = true

  if (mode === 'report') {
    const stoppedEarly = result.deadlineHit || result.saturated
    if (stoppedEarly && lastDone !== null) await saveReportCursor(db, lastDone)
    else if (!stoppedEarly) await clearReportCursor(db)
  }

  if (mode === 'apply' && (result.deadlineHit || result.saturated || scanErrors > 0)) {
    result.aborted = true
    await recordAuditEvent(db, {
      eventType: 'privileged-identity-cleanup-aborted',
      actorSystem: 'privileged-identity-cleanup-worker',
      subjectKind: 'platform',
      payload: {
        candidates: candidates.length,
        considered: result.considered,
        scanErrors,
        reason: 'incomplete-scan',
      },
    })
    return result
  }

  if (mode === 'report' || candidates.length === 0) {
    await recordAuditEvent(db, {
      eventType: 'privileged-identity-cleanup-report',
      actorSystem: 'privileged-identity-cleanup-worker',
      subjectKind: 'platform',
      payload: {
        mode,
        considered: result.considered,
        excluded: result.excluded,
        candidates: result.candidates,
        flagged: result.flagged,
        deadlineHit: result.deadlineHit,
      },
    })
    return result
  }

  const activeRows = [
    ...(await db.execute<{ n: string }>(sql`SELECT count(*)::text AS n FROM teammate WHERE is_active = TRUE AND NOT provisional`)),
  ][0]
  const activeCount = Number(activeRows?.n ?? '0')
  const overAbs = candidates.length > cap.maxAbs
  const overPct = activeCount > 0 && candidates.length / activeCount > cap.maxPct
  if (overAbs || overPct) {
    result.aborted = true
    await recordAuditEvent(db, {
      eventType: 'privileged-identity-cleanup-aborted',
      actorSystem: 'privileged-identity-cleanup-worker',
      subjectKind: 'platform',
      payload: { candidates: candidates.length, maxAbs: cap.maxAbs, maxPct: cap.maxPct, activeCount, reason: overAbs ? 'abs-cap' : 'pct-cap' },
    })
    return result
  }

  for (const c of candidates) {
    try {
      let revokedOwner = 0
      let closedAssignments = 0
      await db.transaction(async (sp) => {
        revokedOwner = [
          ...(await sp.execute<{ id: string }>(sql`
            UPDATE cou_owner SET revoked_at = now()
            WHERE teammate_id = ${c.id}::uuid AND revoked_at IS NULL RETURNING id::text AS id
          `)),
        ].length
        closedAssignments = [
          ...(await sp.execute<{ id: string }>(sql`
            UPDATE project_assignment SET effective = tstzrange(lower(effective), now())
            WHERE teammate_id = ${c.id}::uuid AND upper_inf(effective) RETURNING id::text AS id
          `)),
        ].length
        await sp.execute(sql`UPDATE teammate SET is_active = FALSE WHERE id = ${c.id}::uuid`)
      })
      result.cleaned++
      await recordAuditEvent(db, {
        eventType: 'teammate-excluded-cleaned',
        actorSystem: 'privileged-identity-cleanup-worker',
        subjectKind: 'teammate',
        subjectId: c.id,
        payload: { oid: c.entra_oid, upn: c.upn, email: c.email, revoked_owner: revokedOwner, closed_assignments: closedAssignments },
      })
    } catch {
      result.errors++
    }
  }

  return result
}
