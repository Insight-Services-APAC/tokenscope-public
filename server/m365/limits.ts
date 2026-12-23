import { sql } from 'drizzle-orm'
import type { PostgresJsDatabase } from 'drizzle-orm/postgres-js'
import * as m365 from '../azure/m365-cost'
import { assertM365RunStillValid, type M365RunToken } from './run-guard'
import { markThrottled, readChanged, readGood, readStatus } from '../workers/m365-credits-pull'

type Db = PostgresJsDatabase<Record<string, unknown>>

export type LimitsOutcome = 'ok' | 'partial' | 'denied' | 'failed' | 'schema' | 'throttled'

type Call = { retries: number; deadline: number }

class Stop extends Error {
  constructor(readonly outcome: LimitsOutcome) {
    super(outcome)
  }
}

async function need<T>(db: Db, token: M365RunToken, read: m365.M365Read, out: m365.M365Outcome<T>): Promise<T[]> {
  if (out.kind === 'ok') return out.rows
  if (out.kind === 'throttled') {
    await markThrottled(db, token, read, Date.now() + out.retryAfterMs)
    throw new Stop('throttled')
  }
  if (out.kind === 'schema') {
    await readChanged(db, token, read, out.detail)
    throw new Stop('schema')
  }
  if (out.kind === 'denied') {
    await readStatus(db, token, read, { permission: 'missing', error: `HTTP ${out.status}` })
    throw new Stop('denied')
  }
  const detail = out.kind === 'failed' ? out.detail : `HTTP ${out.status}`
  await readStatus(db, token, read, { permission: 'error', error: detail })
  throw new Stop('failed')
}

export async function pullLimits(db: Db, token: M365RunToken, call: Call): Promise<LimitsOutcome> {
  let policies: m365.PolicyRow[]
  const services = new Map<string, m365.PolicyServiceRow[]>()
  try {
    policies = await need(db, token, 'policies', await m365.spendingPolicies(call))
    for (const p of policies) services.set(p.id, await need(db, token, 'policies', await m365.policyServices(p.id, call)))
  } catch (e) {
    if (!(e instanceof Stop)) throw e
    if (e.outcome !== 'throttled') await recordRead(db, token, e.outcome === 'denied' ? 'denied' : 'failed', null, e.outcome)
    return e.outcome
  }
  await readGood(db, token, 'policies')

  const grouped = policies.filter((p) => p['@odata.type'] === '#microsoft.graph.selectedGroupsSpendingPolicy')
  const members = new Map<string, Set<string>>()
  let groups: 'none' | 'ok' | 'denied' | 'failed' = grouped.length === 0 ? 'none' : 'ok'
  // why(invariant): a policy whose groups cannot be read keeps the members it had, so one bad group does not take everybody's limit away; the read is marked partial.
  const unread: string[] = []
  for (const p of grouped) {
    try {
      const set = new Set<string>()
      for (const g of await need(db, token, 'policy_groups', await m365.policyGroups(p.id, call))) {
        for (const u of await need(db, token, 'policy_groups', await m365.groupUserIds(g.id, call))) set.add(u.id)
      }
      members.set(p.id, set)
    } catch (e) {
      if (!(e instanceof Stop)) throw e
      if (e.outcome === 'throttled') return 'throttled'
      groups = e.outcome === 'denied' ? 'denied' : 'failed'
      unread.push(p.id)
    }
  }
  if (grouped.length > 0 && unread.length === 0) await readGood(db, token, 'policy_groups')

  const policyRows = policies.map((p) => ({
    id: p.id,
    kind: p['@odata.type'] === '#microsoft.graph.allUsersSpendingPolicy' ? 'all-users' : 'selected-groups',
    display_name: p.displayName ?? null,
    status: p.status ?? null,
    period_limit: p.periodLimit,
    per_user_limit: p.perUserLimit,
  }))
  const serviceRows = [...services].flatMap(([policy_id, rows]) => rows.map((r) => ({ policy_id, service_id: r.serviceId, enabled: r.state === 'enabled' })))
  const memberRows = [...members].flatMap(([policy_id, oids]) => [...oids].map((ms_user_id) => ({ policy_id, ms_user_id })))

  await db.transaction(async (tx) => {
    await assertM365RunStillValid(tx, token)
    const kept = [
      ...(await tx.execute<{ policy_id: string; teammate_id: string }>(sql`
        SELECT policy_id, teammate_id::text AS teammate_id FROM m365_policy_member WHERE policy_id = ANY(${sql.param(unread)}::text[])`)),
    ]
    await tx.execute(sql`DELETE FROM m365_policy`)
    await tx.execute(sql`
      INSERT INTO m365_policy (id, kind, display_name, status, period_limit, per_user_limit, read_at)
      SELECT id, kind, display_name, status, period_limit, per_user_limit, now()
        FROM jsonb_to_recordset(${JSON.stringify(policyRows)}::jsonb)
             AS p(id text, kind text, display_name text, status text, period_limit numeric, per_user_limit numeric)`)
    await tx.execute(sql`
      INSERT INTO m365_policy_service (policy_id, service_id, enabled)
      SELECT policy_id, service_id, enabled FROM jsonb_to_recordset(${JSON.stringify(serviceRows)}::jsonb)
             AS s(policy_id text, service_id text, enabled boolean)
      ON CONFLICT DO NOTHING`)
    await tx.execute(sql`
      WITH m AS (
        SELECT * FROM jsonb_to_recordset(${JSON.stringify(memberRows)}::jsonb) AS m(policy_id text, ms_user_id text)
      )
      INSERT INTO m365_policy_member (policy_id, teammate_id)
      SELECT DISTINCT m.policy_id, COALESCE(pm.teammate_id, t.id)
        FROM m
        LEFT JOIN m365_person_map pm ON pm.ms_user_id = m.ms_user_id
        LEFT JOIN teammate t ON t.entra_oid = m.ms_user_id AND NOT t.provisional
       WHERE COALESCE(pm.teammate_id, t.id) IS NOT NULL
      ON CONFLICT DO NOTHING`)
    await tx.execute(sql`
      INSERT INTO m365_policy_member (policy_id, teammate_id)
      SELECT policy_id, teammate_id FROM jsonb_to_recordset(${JSON.stringify(kept)}::jsonb) AS k(policy_id text, teammate_id uuid)
      ON CONFLICT DO NOTHING`)
  })
  await recordRead(db, token, 'ok', groups, null)
  return groups === 'ok' || groups === 'none' ? 'ok' : 'partial'
}

async function recordRead(
  db: Db,
  token: M365RunToken,
  policies: 'ok' | 'denied' | 'failed',
  groups: 'none' | 'ok' | 'denied' | 'failed' | null,
  detail: string | null,
): Promise<void> {
  await db.transaction(async (tx) => {
    await assertM365RunStillValid(tx, token)
    await tx.execute(sql`
      INSERT INTO m365_policy_read (key, policies, groups, read_at, detail)
      VALUES ('policy', ${policies}, ${groups ?? 'none'}, now(), ${detail})
      ON CONFLICT (key) DO UPDATE SET
        policies = EXCLUDED.policies,
        groups = CASE WHEN ${groups === null} THEN m365_policy_read.groups ELSE EXCLUDED.groups END,
        read_at = CASE WHEN EXCLUDED.policies = 'ok' THEN now() ELSE m365_policy_read.read_at END,
        detail = EXCLUDED.detail`)
  })
}
