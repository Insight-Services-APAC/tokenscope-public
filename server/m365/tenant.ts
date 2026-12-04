import { sql } from 'drizzle-orm'
import { offeredPreviews } from '../db/preview-features'
import type { PostgresJsDatabase } from 'drizzle-orm/postgres-js'
import type { M365Read } from '../azure/m365-cost'

type Db = PostgresJsDatabase<Record<string, unknown>>

export const M365_READS: ReadonlyArray<{ read: M365Read; permission: string; gives: string }> = [
  { read: 'service', permission: 'CopilotCostManagement-Reports.Read.All', gives: 'credits per service per day' },
  { read: 'funding', permission: 'CopilotCostManagement-Reports.Read.All', gives: 'credits per funding class per month' },
  { read: 'balance', permission: 'CopilotCostManagement.Read.All', gives: 'the prepaid credit balance' },
  { read: 'seat_report', permission: 'Reports.Read.All', gives: 'when each Copilot seat was last used' },
  { read: 'people', permission: 'CopilotCostManagement-UserData.Read.All', gives: 'credits per person per day' },
  { read: 'sessions', permission: 'CopilotCostManagement-UserData.Read.All', gives: 'the larger sessions of people who break their usage down' },
  { read: 'person_balance', permission: 'CopilotCostManagement-UserData.Read.All', gives: 'what a person has left this month, on their own My usage page' },
  { read: 'policies', permission: 'CopilotCostManagement-Policy.Read.All', gives: 'spending limits and the services they cover' },
  { read: 'policy_groups', permission: 'CopilotCostManagement-Assignment.Read.All and GroupMember.Read.All', gives: 'who falls under a limit set for selected groups' },
]

export interface M365Tenant {
  tenantId: string
  displayName: string | null
  connectedAt: string
  backfill: { from: string; to: string; requestedAt: string | null } | null
}

export interface M365ReadState {
  read: M365Read
  permissionName: string
  gives: string
  permission: 'unknown' | 'granted' | 'missing' | 'error'
  checkedAt: string | null
  lastGoodAt: string | null
  stale: boolean
  schemaDetail: string | null
  lastError: string | null
  retryAfter: string | null
}

export async function connectedTenant(db: Db): Promise<M365Tenant | null> {
  const [r] = [
    ...(await db.execute<{
      tenant_id: string
      display_name: string | null
      connected_at: string
      backfill_from: string | null
      backfill_to: string | null
      backfill_requested_at: string | null
    }>(sql`
      SELECT tenant_id, display_name, to_char(connected_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"') AS connected_at, backfill_from::text AS backfill_from,
             backfill_to::text AS backfill_to, to_char(backfill_requested_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"') AS backfill_requested_at
        FROM m365_tenant WHERE disconnected_at IS NULL`)),
  ]
  if (!r) return null
  return {
    tenantId: r.tenant_id,
    displayName: r.display_name,
    connectedAt: r.connected_at,
    backfill: r.backfill_from && r.backfill_to ? { from: r.backfill_from, to: r.backfill_to, requestedAt: r.backfill_requested_at } : null,
  }
}

export async function readStates(db: Db): Promise<M365ReadState[]> {
  const rows = new Map(
    [
      ...(await db.execute<{
        read: M365Read
        permission: M365ReadState['permission']
        checked_at: string | null
        last_good_at: string | null
        schema_failed_at: string | null
        schema_detail: string | null
        last_error: string | null
        retry_after: string | null
      }>(sql`
        SELECT read, permission, to_char(checked_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"') AS checked_at, to_char(last_good_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"') AS last_good_at,
               to_char(schema_failed_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"') AS schema_failed_at, schema_detail, last_error,
               CASE WHEN retry_after > now() THEN to_char(retry_after AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"') END AS retry_after
          FROM m365_read_status`)),
    ].map((r) => [r.read, r]),
  )
  return M365_READS.map((d) => {
    const r = rows.get(d.read)
    return {
      read: d.read,
      permissionName: d.permission,
      gives: d.gives,
      permission: r?.permission ?? 'unknown',
      checkedAt: r?.checked_at ?? null,
      lastGoodAt: r?.last_good_at ?? null,
      stale: r?.schema_failed_at != null,
      schemaDetail: r?.schema_detail ?? null,
      lastError: r?.last_error ?? null,
      retryAfter: r?.retry_after ?? null,
    }
  })
}

export function signInTenantId(env: NodeJS.ProcessEnv = process.env): string | null {
  const url = env.NUXT_OIDC_PROVIDERS_ENTRA_TOKEN_URL ?? ''
  const m = /^https:\/\/login\.microsoftonline\.com\/([0-9a-f-]{36})\//i.exec(url)
  return m ? m[1]!.toLowerCase() : null
}

export function permissionRequestText(appClientId: string | null): string {
  const gives = new Map<string, string[]>()
  for (const r of M365_READS) {
    for (const p of r.permission.split(' and ')) gives.set(p, [...(gives.get(p) ?? []), r.gives])
  }
  return [
    'Please grant admin consent for these Microsoft Graph application permissions',
    `on the TokenScope app registration${appClientId ? ` (client id ${appClientId})` : ''}:`,
    ...[...gives].map(([p, g]) => `  - ${p}: ${g.join('; ')}`),
    'Each is read-only and the narrowest Microsoft offers for that read. TokenScope writes nothing to Microsoft 365.',
    'The per-person usage read keeps each person\'s Copilot credits per day. A person\'s balance is read only when',
    'they open their own usage page. The group reads only work out who falls under a spending limit: no group names',
    'or other memberships are kept.',
  ].join('\n')
}

export async function m365Visible(db: Db, switchOn: boolean): Promise<boolean> {
  return switchOn && (await connectedTenant(db)) !== null
}

// why(perf): the offered preview, the stored switch and a connected tenant in one statement, for a report that needs no other switch
export async function m365VisibleNow(db: Db, env: NodeJS.ProcessEnv = process.env): Promise<boolean> {
  if (!offeredPreviews(env).includes('m365-copilot')) return false
  const [r] = [...(await db.execute<{ v: boolean }>(sql`SELECT public.m365_usage_visible() AS v`))]
  return r?.v === true
}
