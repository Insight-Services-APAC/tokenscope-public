import { recordAuditEvent } from '../db/audit'
import { lockPreviewSetting, offeredPreviews, storedPreviewRow } from '../db/preview-features'
import { runPreviewChangeHandlers, runPreviewOffHandlers } from './off-handlers'
import { PREVIEW_FEATURES, type PreviewFeature, type PreviewSwitches } from '../../shared/preview-features'
import { sql } from 'drizzle-orm'
import type { PostgresJsDatabase } from 'drizzle-orm/postgres-js'
import type * as schema from '../../drizzle/schema'

type AnyDb = PostgresJsDatabase<typeof schema> | PostgresJsDatabase<Record<string, unknown>>

function staleOf(switches: PreviewSwitches, offered: readonly PreviewFeature[]): PreviewFeature[] {
  return PREVIEW_FEATURES.filter((f) => switches[f] && !offered.includes(f))
}

export async function retireUnofferedPreviews(db: AnyDb, env: NodeJS.ProcessEnv = process.env): Promise<number> {
  const offered = offeredPreviews(env)
  const row = await storedPreviewRow(db)
  if (!row || staleOf(row.switches, offered).length === 0) return 0
  return await (db as PostgresJsDatabase<Record<string, unknown>>).transaction(async (tx) => {
    await lockPreviewSetting(tx)
    const before = (await storedPreviewRow(tx))?.switches
    if (!before) return 0
    const stale = staleOf(before, offered)
    if (stale.length === 0) return 0
    const next: PreviewSwitches = { ...before }
    for (const f of stale) next[f] = false
    await tx.execute(sql`
      UPDATE preview_feature_setting
         SET m365_copilot = ${next['m365-copilot']}, ai_budget = ${next['ai-budget']},
             updated_by = NULL, updated_at = now()
       WHERE key = 'policy'`)
    await runPreviewOffHandlers(tx, stale)
    await runPreviewChangeHandlers(
      tx,
      stale.map((f) => ({ feature: f, on: false })),
    )
    await recordAuditEvent(tx, {
      eventType: 'preview-features-updated',
      actorSystem: 'worker-dispatch',
      subjectKind: 'platform',
      payload: { reason: 'no-longer-offered', switchedOff: stale.length },
      ipAddress: null,
      userAgent: null,
    })
    return stale.length
  })
}
