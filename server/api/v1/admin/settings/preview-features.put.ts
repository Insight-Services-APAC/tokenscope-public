import { defineEventHandler, getHeader, createError } from 'h3'
import { readValidated } from '../../../../utils/validated-body'
import { requireRole } from '../../../../auth/rbac'
import { assertSameOrigin } from '../../../../auth/csrf'
import { withRequestRls } from '../../../../db/request-rls'
import { recordAuditEvent } from '../../../../db/audit'
import {
  lockPreviewSetting,
  offeredPreviews,
  requirePreviewsOffered,
  storedPreviewRow,
  upsertPreviewSwitches,
} from '../../../../db/preview-features'
import { runPreviewChangeHandlers, runPreviewOffHandlers } from '../../../../preview/off-handlers'
import { resetReportCache } from '../../../../reporting/report-cache'
import { placementCounts } from '../../../../assignments/switch'
import {
  ALL_OFF,
  PREVIEW_FEATURES,
  PreviewFeaturesBody,
  type PreviewSwitches,
} from '../../../../../shared/preview-features'
import { clientAddress } from '../../../../utils/client-address'

export default defineEventHandler(async (event) => {
  requirePreviewsOffered()
  const caller = await requireRole(event, 'platform-admin')
  assertSameOrigin(event)
  const body = await readValidated(event, PreviewFeaturesBody)
  const offered = offeredPreviews()
  const notOffered = PREVIEW_FEATURES.filter((f) => body[f] !== undefined && !offered.includes(f))
  if (notOffered.length > 0) {
    throw createError({ statusCode: 400, statusMessage: 'Bad Request', data: { detail: 'That switch is not offered on this deployment.' } })
  }
  const ip = clientAddress(event) ?? null
  const ua = getHeader(event, 'user-agent') ?? null

  let changed = false
  const result = await withRequestRls(event, async (tx) => {
    await lockPreviewSetting(tx)
    const before = (await storedPreviewRow(tx))?.switches ?? ALL_OFF
    const next: PreviewSwitches = {
      'm365-copilot': body['m365-copilot'] ?? before['m365-copilot'],
      'ai-budget': body['ai-budget'] ?? before['ai-budget'],
    }
    const row = await upsertPreviewSwitches(tx, next, caller.teammateId)
    const turnedOff = PREVIEW_FEATURES.filter((f) => before[f] && !next[f])
    changed = PREVIEW_FEATURES.some((f) => before[f] !== next[f])
    await runPreviewOffHandlers(tx, turnedOff)
    const effects = await runPreviewChangeHandlers(
      tx,
      PREVIEW_FEATURES.filter((f) => before[f] !== next[f]).map((f) => ({ feature: f, on: next[f] })),
    )
    await recordAuditEvent(tx, {
      eventType: 'preview-features-updated',
      actorTeammateId: caller.teammateId,
      subjectKind: 'platform',
      payload: {
        before: Object.fromEntries(offered.map((f) => [f, before[f]])),
        after: Object.fromEntries(offered.map((f) => [f, next[f]])),
        ...(Object.keys(effects).length > 0 ? { effects } : {}),
      },
      ipAddress: ip,
      userAgent: ua,
    })
    return {
      switches: offered.map((key) => ({ key, on: row.switches[key] })),
      ...(offered.includes('ai-budget') ? { placements: await placementCounts(tx) } : {}),
      updated_by: row.updatedBy,
      updated_at: row.updatedAt,
    }
  })
  if (changed) resetReportCache()
  return result
})
