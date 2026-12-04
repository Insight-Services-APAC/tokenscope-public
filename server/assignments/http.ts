import { getHeader, type H3Event } from 'h3'
import { sql } from 'drizzle-orm'
import type { PostgresJsDatabase } from 'drizzle-orm/postgres-js'
import type * as schema from '../../drizzle/schema'
import { requirePreviewOn } from '../db/preview-features'
import { withRequestRls } from '../db/request-rls'
import { costCentreScopeOpts, resolveReportGrants } from '../auth/report-scope'
import { viewerPeopleScope } from '../reporting/project-depth'
import { requestClock } from '../utils/request-clock'
import type { Session } from '../utils/auth'
import type { PeopleGrant } from './preview'
import type { Ctx } from './service'
import { clientAddress } from '../utils/client-address'

type Tx = PostgresJsDatabase<typeof schema>

export async function requireAssignmentsOn(event: H3Event): Promise<void> {
  await withRequestRls(event, (tx) => requirePreviewOn(tx, 'ai-budget'))
}

export async function withAssignmentWrite<T>(event: H3Event, fn: (tx: Tx) => Promise<T>): Promise<T> {
  return await withRequestRls(event, async (tx) => {
    await tx.execute(sql`SELECT usage_switch_lock()`)
    await requirePreviewOn(tx, 'ai-budget')
    return await fn(tx)
  })
}

export function assignmentCtx(event: H3Event): Ctx & { today: string } {
  const clock = requestClock(event)
  return {
    at: clock.now,
    today: clock.today,
    ipAddress: clientAddress(event) ?? null,
    userAgent: getHeader(event, 'user-agent') ?? null,
  }
}

export async function peopleGrant(event: H3Event, tx: Tx, session: Session): Promise<PeopleGrant> {
  const grants = await resolveReportGrants(event, tx, session)
  if (grants.teammate !== 'people-scope') return false
  return viewerPeopleScope(grants, 'ou', { ownerOnly: costCentreScopeOpts(session, grants).ownerOnly })
}
