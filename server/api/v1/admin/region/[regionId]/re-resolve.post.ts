import { getHeader } from 'h3'
import { readValidated } from '../../../../../utils/validated-body'
import { z } from 'zod'
import { randomUUID } from 'node:crypto'
import { requireRole, requireRegionScope } from '../../../../../auth/rbac'
import { assertSameOrigin } from '../../../../../auth/csrf'
import { withRequestRls } from '../../../../../db/request-rls'
import { recordAuditEvent } from '../../../../../db/audit'
import { requireUuidParam } from '../../../../../utils/require-uuid-param'
import { runRegionReresolve } from '../../../../../reconciliation/region-reresolve'
import { defineDecisionWritingHandler } from '../../../../../reconciliation/open-decisions-refresh'
import { clientAddress } from '../../../../../utils/client-address'

export const RE_RESOLVE_MAX_BATCH = 200

const Body = z.object({
  dry_run: z.boolean().default(true),
  limit: z.number().int().positive().max(RE_RESOLVE_MAX_BATCH).default(50),
})

export const RE_RESOLVE_AUDIT_EVENT = 'region-placement-re-resolved'

export default defineDecisionWritingHandler(async (event) => {
  const caller = await requireRole(event, 'admin')
  assertSameOrigin(event)
  const regionId = requireUuidParam(event, 'regionId')
  await requireRegionScope(event, regionId)
  const body = await readValidated(event, Body)
  const ip = clientAddress(event) ?? null
  const ua = getHeader(event, 'user-agent') ?? null
  const batchId = randomUUID()

  return await withRequestRls(event, async (tx) => {
    const result = await runRegionReresolve(tx, {
      regionId,
      dryRun: body.dry_run,
      limit: body.limit,
    })

    if (!body.dry_run) {
      await recordAuditEvent(tx, {
        eventType: RE_RESOLVE_AUDIT_EVENT,
        actorTeammateId: caller.teammateId,
        actorSystem: 'admin-ui',
        subjectKind: 'region',
        subjectId: regionId,
        payload: {
          batchId,
          considered: result.considered,
          moved: result.moved,
          alreadyCorrect: result.alreadyCorrect,
          unresolved: result.unresolved,
          outOfRegion: result.outOfRegion,
          errors: result.errors,
          skipped: result.skipped,
          remaining: result.remaining,
          moved_teammate_ids: result.moves.map((m) => m.teammateId),
        },
        ipAddress: ip,
        userAgent: ua,
      })
    }

    return {
      region_id: result.regionId,
      dry_run: result.dryRun,
      batch_id: body.dry_run ? null : batchId,
      routes: {
        unambiguous_owners: result.routes.unambiguousOwners,
        unit_rules: result.routes.unitRules,
        viable: result.routes.viable,
      },
      candidates: result.candidates,
      considered: result.considered,
      moved: result.moved,
      already_correct: result.alreadyCorrect,
      unresolved: result.unresolved,
      out_of_region: result.outOfRegion,
      errors: result.errors,
      skipped: result.skipped,
      snapshot_errors: result.snapshotErrors,
      remaining: result.remaining,
      more: result.remaining > 0,
      moves: result.moves.map((m) => ({
        teammate_id: m.teammateId,
        email: m.email,
        display_name: m.displayName,
        from_org_unit_id: m.fromOrgUnitId,
        from_display_name: m.fromDisplayName,
        to_org_unit_id: m.toOrgUnitId,
        to_display_name: m.toDisplayName,
        via: m.via,
      })),
    }
  })
})
