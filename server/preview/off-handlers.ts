import type { PostgresJsDatabase } from 'drizzle-orm/postgres-js'
import type * as schema from '../../drizzle/schema'
import type { PreviewFeature } from '../../shared/preview-features'
import { closeM365Conditions } from '../m365/off'
import { closeAssignmentAlerts } from '../assignments/off'
import { applyAssignmentSwitch } from '../assignments/switch'
import { dropM365Rollup, requestM365Rebuild } from '../m365/people'

type AnyDb = PostgresJsDatabase<typeof schema> | PostgresJsDatabase<Record<string, unknown>>

export type PreviewOffHandler = (tx: AnyDb) => Promise<void>

export const PREVIEW_OFF_HANDLERS: Readonly<Record<PreviewFeature, readonly PreviewOffHandler[]>> = {
  'm365-copilot': [closeM365Conditions],
  'ai-budget': [closeAssignmentAlerts],
}

export async function runPreviewOffHandlers(
  tx: AnyDb,
  turnedOff: readonly PreviewFeature[],
  handlers: Readonly<Record<PreviewFeature, readonly PreviewOffHandler[]>> = PREVIEW_OFF_HANDLERS,
): Promise<void> {
  for (const f of turnedOff) {
    for (const h of handlers[f]) await h(tx)
  }
}

export type PreviewChangeHandler = (tx: AnyDb, on: boolean) => Promise<Record<string, unknown>>

export const PREVIEW_CHANGE_HANDLERS: Readonly<Record<PreviewFeature, PreviewChangeHandler | null>> = {
  'm365-copilot': async (tx, on) => {
    if (!on) await dropM365Rollup(tx)
    const r = await requestM365Rebuild(tx, on ? 'Microsoft 365 switched on' : 'Microsoft 365 switched off')
    return r.personDays > 0 ? { ...r } : {}
  },
  'ai-budget': async (tx, on) => ({ ...(await applyAssignmentSwitch(tx, on)) }),
}

export async function runPreviewChangeHandlers(
  tx: AnyDb,
  changed: ReadonlyArray<{ feature: PreviewFeature; on: boolean }>,
  handlers: Readonly<Record<PreviewFeature, PreviewChangeHandler | null>> = PREVIEW_CHANGE_HANDLERS,
): Promise<Partial<Record<PreviewFeature, Record<string, unknown>>>> {
  const out: Partial<Record<PreviewFeature, Record<string, unknown>>> = {}
  for (const c of changed) {
    const h = handlers[c.feature]
    if (!h) continue
    const r = await h(tx, c.on)
    if (Object.keys(r).length > 0) out[c.feature] = r
  }
  return out
}
