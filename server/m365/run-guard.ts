import { sql } from 'drizzle-orm'
import type { PostgresJsDatabase } from 'drizzle-orm/postgres-js'
import { assertPreviewStillOn, previewRunToken, type PreviewRunToken } from '../db/preview-features'

type Db = PostgresJsDatabase<Record<string, unknown>>

export interface M365RunToken {
  preview: PreviewRunToken
  tenantId: string
  generation: string
}

export interface M365Tenant extends Record<string, unknown> {
  tenant_id: string
  connected_at: string
  backfill_from: string | null
  backfill_to: string | null
}

export class M365TenantChangedError extends Error {
  constructor() {
    super('the Microsoft 365 tenant was disconnected or reconnected during the run; nothing was written')
    this.name = 'M365TenantChangedError'
  }
}

export async function m365RunStart(
  db: Pick<Db, 'execute'>,
): Promise<{ skipped: 'switch-off' | 'not-connected' } | { token: M365RunToken; tenant: M365Tenant }> {
  const preview = await previewRunToken(db as Db, 'm365-copilot')
  if (!preview.on) return { skipped: 'switch-off' }
  const [tenant] = [
    ...(await db.execute<M365Tenant>(sql`
      SELECT tenant_id, connected_at::text AS connected_at, backfill_from::text AS backfill_from, backfill_to::text AS backfill_to
        FROM m365_tenant WHERE disconnected_at IS NULL`)),
  ]
  if (!tenant) return { skipped: 'not-connected' }
  return { token: { preview, tenantId: tenant.tenant_id, generation: tenant.connected_at }, tenant }
}

export async function assertM365RunStillValid(tx: Pick<Db, 'execute'>, token: M365RunToken): Promise<void> {
  await assertPreviewStillOn(tx as Db, token.preview)
  const rows = await tx.execute(sql`
    SELECT 1 FROM m365_tenant
     WHERE tenant_id = ${token.tenantId} AND disconnected_at IS NULL AND connected_at::text = ${token.generation}
       FOR SHARE`)
  if ([...rows].length !== 1) throw new M365TenantChangedError()
}
