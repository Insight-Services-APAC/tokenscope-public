import { getHeader, type H3Event } from 'h3'
import { consola } from 'consola'
import type { PostgresJsDatabase } from 'drizzle-orm/postgres-js'
import { requireAuth } from '../auth/rbac'
import { recordAuditEvent } from '../db/audit'
import { isPreviewOn, requirePreviewOn } from '../db/preview-features'
import { withRequestRls } from '../db/request-rls'
import { connectedTenant } from '../m365/tenant'
import { requestClock } from '../utils/request-clock'
import type { Session } from '../utils/auth'
import { resolveAiBudgetAudience, type AiBudgetAudience } from './audience'
import { clientAddress } from '../utils/client-address'

type Tx = PostgresJsDatabase<Record<string, unknown>>

export interface AiBudgetCtx {
  tx: Tx
  session: Session
  audience: AiBudgetAudience
  now: Date
  year: number
  microsoftOn: boolean
}

// why(rbac): switch off is 404 before anything is read; the audience is resolved before any figure is computed.
export async function withAiBudget<T>(
  event: H3Event,
  opts: { allowOwner: boolean; year: number | undefined },
  fn: (c: AiBudgetCtx) => Promise<T>,
): Promise<T> {
  const session = await requireAuth(event)
  const now = new Date(requestClock(event).now)
  return await withRequestRls(event, async (tx) => {
    await requirePreviewOn(tx, 'ai-budget')
    const audience = await resolveAiBudgetAudience(event, tx as unknown as Tx, session, { allowOwner: opts.allowOwner })
    // why(invariant): a disconnected tenant shows no Microsoft figure anywhere; the stored rows wait for a reconnect.
    const microsoftOn = (await isPreviewOn(tx, 'm365-copilot')) && (await connectedTenant(tx)) !== null
    return await fn({
      tx: tx as unknown as Tx,
      session,
      audience,
      now,
      year: opts.year ?? now.getUTCFullYear(),
      microsoftOn,
    })
  })
}

// why(security): audit rows carry ids and counts only, never names or dollars, and use a separate connection so a rollback keeps them.
export async function writeUnitPeopleAudit(
  event: H3Event,
  session: Session,
  a: { unitId: string; rowCount: number; searched: boolean; window: { from: string; to: string }; via: 'screen' | 'export' },
): Promise<void> {
  try {
    await withRequestRls(event, (tx) =>
      recordAuditEvent(tx as unknown as Tx, {
        eventType: 'ai-budget-unit-people-viewed',
        actorTeammateId: session.teammateId,
        subjectKind: 'org_unit',
        subjectId: a.unitId,
        payload: { rowCount: a.rowCount, searched: a.searched, window: a.window, via: a.via },
        ipAddress: clientAddress(event) ?? null,
        userAgent: getHeader(event, 'user-agent') ?? null,
      }),
    )
  } catch (err) {
    consola.error('[SECURITY-AUDIT-WRITE-FAILED] ai-budget unit people audit write failed', {
      actorTeammateId: session.teammateId,
      unitId: a.unitId,
      error: err instanceof Error ? err.message : String(err),
    })
  }
}
