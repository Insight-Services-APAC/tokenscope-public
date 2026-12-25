import { sql, type SQL } from 'drizzle-orm'
import type { PostgresJsDatabase } from 'drizzle-orm/postgres-js'
import { providerRetentionMonths } from '../usage/provider-retention'
import { DIRECTORY_SNAPSHOT_KEY } from '../reconciliation/directory-snapshot'
import { ROSTER_LOCK } from '../reconciliation/roster-lock'
import { recordAuditEvent } from '../db/audit'
import { removeFeedbackOfPeople } from '../feedback/remove'
import { emailKey, normaliseEmailForKey } from './person-key'

type Db = PostgresJsDatabase<Record<string, unknown>>
type Reader = Pick<Db, 'execute'>

export const PERSONAL_REMOVAL_MIN_MONTHS = 12

export const PERSONAL_REMOVAL_PER_RUN_LIMIT = 500

export const DIRECTORY_READ_USABLE_HOURS = 72

export const REMOVED_EMAIL_DOMAIN = 'removed.invalid'

const STATEMENT_CAP = '120s'

export interface RemovalCondition {
  key: string
  label: string
  keeps: SQL
}

export interface RemovalWindow {
  months: number
  cutoff: SQL
  cutoffTs: SQL
}

export function removalWindow(months: number): RemovalWindow {
  const cutoff = sql`((date_trunc('month', now() AT TIME ZONE 'UTC') - make_interval(months => ${months}::int))::date)`
  return { months, cutoff, cutoffTs: sql`(${cutoff}::timestamp AT TIME ZONE 'UTC')` }
}

const notEnded = (alias: string) => sql.raw(`NOT (upper(${alias}.effective) IS NOT NULL AND upper(${alias}.effective) <= now())`)

// why(invariant): every table that can hold a person is named here; the integration test lists each column that references teammate and fails for one that is neither checked here nor on its ignore list.
export function removalConditions(w: RemovalWindow): RemovalCondition[] {
  const { cutoff, cutoffTs } = w
  return [
    { key: 'provisional', label: 'Unconfirmed install placeholder', keeps: sql`t.provisional` },
    {
      key: 'stand-in',
      label: 'An unconfirmed install shares this email',
      keeps: sql`EXISTS (SELECT 1 FROM teammate s WHERE s.provisional AND lower(s.email) = lower(t.email))`,
    },
    { key: 'role', label: 'Holds a role other than developer', keeps: sql`t.role <> 'developer'` },
    { key: 'signed-in', label: 'Has signed in', keeps: sql`t.signed_in_at IS NOT NULL` },
    { key: 'device', label: 'Has a confirmed device', keeps: sql`t.device_confirmed_at IS NOT NULL` },
    { key: 'recent', label: 'Joined within the retention window', keeps: sql`t.joined_at >= ${cutoffTs}` },
    {
      key: 'directory-read',
      label: 'No recent directory read to check against',
      keeps: sql`NOT EXISTS (
        SELECT 1 FROM directory_roster_read d
         WHERE d.singleton AND d.read_at IS NOT NULL
           AND d.read_at >= now() - make_interval(hours => ${DIRECTORY_READ_USABLE_HOURS}::int))`,
    },
    {
      key: 'in-directory',
      label: 'Still in the directory',
      keeps: sql`(
        EXISTS (SELECT 1 FROM directory_roster r WHERE r.oid = t.entra_oid)
        OR EXISTS (SELECT 1 FROM directory_roster r WHERE r.mail = lower(t.email))
        OR EXISTS (SELECT 1 FROM directory_roster r WHERE r.upn = lower(t.email))
        OR EXISTS (SELECT 1 FROM m365_person_map m JOIN directory_roster r ON r.oid = m.ms_user_id WHERE m.teammate_id = t.id))`,
    },
    {
      key: 'seat',
      label: 'Holds a paid seat',
      keeps: sql`(
        EXISTS (SELECT 1 FROM copilot_seat_roster s WHERE s.teammate_id = t.id)
        OR EXISTS (
          SELECT 1 FROM copilot_seat_roster s
            JOIN teammate_identity_map m ON lower(m.github_login) = lower(s.github_login)
           WHERE m.teammate_id = t.id)
        OR EXISTS (
          SELECT 1 FROM directory_roster r
           WHERE r.oid = t.entra_oid AND r.assigned_sku_ids IS NOT NULL AND cardinality(r.assigned_sku_ids) > 0))`,
    },
    {
      key: 'openai-membership',
      label: 'Has an active OpenAI workspace membership',
      keeps: sql`EXISTS (
        SELECT 1 FROM openai_workspace_user x WHERE x.teammate_id = t.id AND x.active_member)`,
    },
    {
      key: 'unit-owner',
      label: 'Owns a Business Unit',
      keeps: sql`EXISTS (SELECT 1 FROM cou_owner x WHERE x.teammate_id = t.id AND x.revoked_at IS NULL)`,
    },
    {
      key: 'report-grant',
      label: 'Holds a report grant',
      keeps: sql`EXISTS (SELECT 1 FROM report_access_grant x WHERE x.teammate_id = t.id AND x.revoked_at IS NULL)`,
    },
    {
      key: 'leader',
      label: 'Is a region leader or the top of the org chart',
      keeps: sql`(
        EXISTS (SELECT 1 FROM region_leader x WHERE x.leader_oid = t.entra_oid)
        OR EXISTS (
          SELECT 1 FROM org_setup_setting o
           WHERE o.top_oid = t.entra_oid OR lower(o.top_email) = lower(t.email)))`,
    },
    {
      key: 'project-role',
      label: 'Has a project role or an open project request',
      keeps: sql`(
        EXISTS (SELECT 1 FROM project_assignment x WHERE x.teammate_id = t.id AND ${notEnded('x')})
        OR EXISTS (SELECT 1 FROM project_manager_grant x WHERE x.teammate_id = t.id AND x.revoked_at IS NULL)
        OR EXISTS (
          SELECT 1 FROM project_request x
           WHERE (x.requester_teammate_id = t.id OR x.proposed_pm_teammate_id = t.id) AND x.status = 'pending'))`,
    },
    {
      key: 'assignment',
      label: 'Has a session or usage assignment',
      keeps: sql`(
        EXISTS (SELECT 1 FROM session_assignment x WHERE x.teammate_id = t.id)
        OR EXISTS (SELECT 1 FROM session_review x WHERE x.teammate_id = t.id)
        OR EXISTS (SELECT 1 FROM person_default_project x WHERE x.teammate_id = t.id)
        OR EXISTS (SELECT 1 FROM copilot_default_project x WHERE x.teammate_id = t.id)
        OR EXISTS (SELECT 1 FROM usage_assignment_target x WHERE x.teammate_id = t.id)
        OR EXISTS (SELECT 1 FROM usage_assignment_member x WHERE x.teammate_id = t.id)
        OR EXISTS (SELECT 1 FROM usage_assignment_leave x WHERE x.teammate_id = t.id)
        OR EXISTS (SELECT 1 FROM usage_effective x WHERE x.teammate_id = t.id)
        OR EXISTS (SELECT 1 FROM m365_policy_member x WHERE x.teammate_id = t.id))`,
    },
    {
      key: 'budget',
      label: 'Has a budget or competency tier',
      keeps: sql`(
        EXISTS (SELECT 1 FROM allocation x WHERE ((x.scope_type IN ('project', 'cou') AND x.teammate_id = t.id) OR (x.scope_type = 'teammate' AND x.scope_id = t.id)) AND ${notEnded('x')})
        OR EXISTS (SELECT 1 FROM tier_assignment x WHERE x.teammate_id = t.id))`,
    },
    {
      key: 'open-request',
      label: 'Has an open request, notice or alert',
      keeps: sql`(
        EXISTS (SELECT 1 FROM quota_request x WHERE x.requester_teammate_id = t.id AND x.status = 'pending')
        OR EXISTS (SELECT 1 FROM inbox_item x WHERE x.recipient_teammate_id = t.id AND x.ack_state <> 'resolved')
        OR EXISTS (SELECT 1 FROM alert_condition x WHERE x.teammate_id = t.id AND x.cleared_at IS NULL)
        OR EXISTS (SELECT 1 FROM alert_notice x WHERE x.teammate_id = t.id AND x.gone_at IS NULL))`,
    },
    {
      key: 'live-credential',
      label: 'Has an open device or a live credential',
      keeps: sql`(
        EXISTS (SELECT 1 FROM instance_attestation x WHERE x.teammate_id = t.id AND x.ts_actual_end IS NULL)
        OR EXISTS (
          SELECT 1 FROM oauth_token x
           WHERE x.teammate_id = t.id AND x.revoked_at IS NULL
             AND (COALESCE(x.refresh_expires_at, 'infinity'::timestamptz) > now()
                  OR COALESCE(x.access_expires_at, 'infinity'::timestamptz) > now()))
        OR EXISTS (
          SELECT 1 FROM oauth_auth_code x
           WHERE x.teammate_id = t.id AND x.consumed_at IS NULL AND x.expires_at > now())
        OR EXISTS (
          SELECT 1 FROM emit_handoff x
           WHERE x.teammate_id = t.id AND x.consumed_at IS NULL AND x.expires_at > now()))`,
    },
    {
      key: 'person-record',
      label: 'Has a declared subscription, a mail or work-source setting, a delivery mark, a quarantine or a queued job',
      keeps: sql`(
        EXISTS (SELECT 1 FROM personal_subscription_declaration x WHERE x.teammate_id = t.id)
        OR EXISTS (SELECT 1 FROM insight_ack x WHERE x.teammate_id = t.id)
        OR EXISTS (SELECT 1 FROM insight_trial x WHERE x.teammate_id = t.id)
        OR EXISTS (SELECT 1 FROM session_quarantine x WHERE x.teammate_id = t.id)
        OR EXISTS (SELECT 1 FROM unaccounted_recompute_request x WHERE x.teammate_id = t.id)
        OR EXISTS (SELECT 1 FROM usage_rollup_refresh x WHERE x.teammate_id = t.id)
        OR EXISTS (SELECT 1 FROM alert_mail_preference x WHERE x.teammate_id = t.id)
        OR EXISTS (SELECT 1 FROM work_source_preference x WHERE x.teammate_id = t.id)
        OR EXISTS (SELECT 1 FROM work_item_delivery x WHERE x.teammate_id = t.id)
        OR EXISTS (SELECT 1 FROM alert_mail_outbox x WHERE x.teammate_id = t.id)
        OR EXISTS (SELECT 1 FROM alert_mail_summary x WHERE x.teammate_id = t.id)
        OR EXISTS (SELECT 1 FROM billed_unit_placement x WHERE x.teammate_id = t.id)
        -- why(invariant): a teammate who bound or removed a repository binding is its recorded author (a plain FK), so they stay until the binding is gone rather than the removal failing on it.
        OR EXISTS (SELECT 1 FROM repo_project_map x WHERE x.bound_by = t.id OR x.unbound_by = t.id)
        OR EXISTS (SELECT 1 FROM classification_rule x WHERE x.created_by = t.id)
        OR EXISTS (
          SELECT 1 FROM teammate_identity_map x
           WHERE x.teammate_id = t.id AND (x.subscription_type IS NOT NULL OR x.monthly_cost_usd IS NOT NULL)))`,
    },
    {
      key: 'waiting-bill',
      label: 'An unplaced bill is waiting for this email',
      keeps: sql`EXISTS (
        SELECT 1 FROM pending_placement p
         WHERE lower(p.identity_email) = lower(t.email) AND p.placed_at IS NULL AND p.date >= ${cutoff})`,
    },
    {
      key: 'recent-usage',
      label: 'Has usage inside the retention window',
      keeps: sql`(
        EXISTS (SELECT 1 FROM actual_spend x WHERE x.teammate_id = t.id AND x.date >= ${cutoff})
        OR EXISTS (SELECT 1 FROM attribution_record x WHERE x.teammate_id = t.id AND x.ts_event >= ${cutoffTs})
        OR EXISTS (SELECT 1 FROM usage_rollup_daily x WHERE x.teammate_id = t.id AND x.day >= ${cutoff})
        OR EXISTS (SELECT 1 FROM usage_session_daily x WHERE x.teammate_id = t.id AND x.day >= ${cutoff})
        OR EXISTS (SELECT 1 FROM spend_rollup_daily x WHERE x.teammate_id = t.id AND x.period_start >= ${cutoffTs})
        OR EXISTS (SELECT 1 FROM spend_session_daily x WHERE x.teammate_id = t.id AND x.period_start >= ${cutoffTs})
        OR EXISTS (SELECT 1 FROM unaccounted_usage x WHERE x.teammate_id = t.id AND x.day >= ${cutoff})
        OR EXISTS (SELECT 1 FROM over_emission x WHERE x.teammate_id = t.id AND x.day >= ${cutoff})
        OR EXISTS (SELECT 1 FROM m365_person_day x WHERE x.teammate_id = t.id AND x.day >= ${cutoff})
        OR EXISTS (SELECT 1 FROM m365_session x WHERE x.teammate_id = t.id AND x.day >= ${cutoff})
        OR EXISTS (SELECT 1 FROM m365_detail_fetch x WHERE x.teammate_id = t.id AND x.day >= ${cutoff})
        OR EXISTS (
          SELECT 1 FROM openai_workspace_user x
          JOIN openai_workspace_daily_usage d USING (connection_id, provider_user_id)
          WHERE x.teammate_id = t.id AND d.usage_day >= ${cutoff})
        OR EXISTS (
          SELECT 1 FROM openai_workspace_user x
          JOIN openai_workspace_bill_day b USING (connection_id, provider_user_id)
          WHERE x.teammate_id = t.id AND b.usage_day >= ${cutoff})
        OR EXISTS (SELECT 1 FROM provider_usage_fact x WHERE x.teammate_id = t.id AND x.date >= ${cutoff})
        OR EXISTS (SELECT 1 FROM reconciliation_record x WHERE x.teammate_id = t.id AND x.period_date >= ${cutoff})
        OR EXISTS (SELECT 1 FROM work_stretch x WHERE x.teammate_id = t.id AND x.ts_from >= ${cutoffTs})
        OR EXISTS (SELECT 1 FROM usage_signal_record x WHERE x.teammate_id = t.id AND x.ts_event >= ${cutoffTs}))`,
    },
  ]
}

function failSafe(c: RemovalCondition): SQL {
  return sql`COALESCE(${c.keeps}, TRUE)`
}

// why(invariant): a condition that evaluates to NULL counts as keeping the person, so an unexpected NULL can only make fewer people eligible.
export function eligiblePredicate(w: RemovalWindow): SQL {
  const parts: SQL[] = []
  for (const c of removalConditions(w)) parts.push(failSafe(c))
  // bounded-by: removalConditions, a fixed list
  return sql`(t.personal_removed_at IS NULL AND NOT (${sql.join(parts, sql` OR `)}))`
}

function firstReasonCase(w: RemovalWindow): SQL {
  const whens: SQL[] = []
  for (const c of removalConditions(w)) whens.push(sql`WHEN ${failSafe(c)} THEN ${c.key}`)
  // bounded-by: removalConditions, a fixed list
  return sql`CASE ${sql.join(whens, sql` `)} ELSE 'eligible' END`
}

export function removalCutoffSql(months: number): SQL {
  return removalWindow(months).cutoff
}

export interface PersonalRemovalStatus {
  enabled: boolean
  retentionMonths: number
  refused: 'retention-too-short' | null
  cutoff: string | null
  perRunLimit: number
  wouldRemove: number
  alreadyRemoved: number
  kept: { key: string; label: string; count: number }[]
}

export function personalRemovalEnabled(env: Record<string, string | undefined> = process.env): boolean {
  return env.PERSONAL_FIELD_REMOVAL_ENABLED === 'true'
}

async function readCutoff(db: Reader, months: number): Promise<string> {
  const rows = await db.execute<{ cutoff: string }>(sql`SELECT ${removalWindow(months).cutoff}::text AS cutoff`)
  return [...rows][0]!.cutoff
}

export const KEY_TAKEN = { key: 'key-taken', label: 'Another removed person already holds the key for this email' }
export const NO_KEY = { key: 'no-key', label: 'The person-match key is not available, so nobody can be removed' }

const KEY_CHUNK = 5000

interface Removable {
  id: string
  email: string
  key: string
}

// why(invariant): a person whose email key is already held by another row can never be removed (the key is unique), so they are counted apart and never take one of a run's slots.
async function eligiblePeople(
  db: Reader,
  w: RemovalWindow,
  keyFor: (email: string) => string,
): Promise<{ removable: Removable[]; keyTaken: number }> {
  const people = [
    ...(await db.execute<{ id: string; email: string }>(sql`
      SELECT t.id::text AS id, t.email FROM teammate t WHERE ${eligiblePredicate(w)} ORDER BY t.id`)),
  ]
  const keyed = people.map((p) => ({ id: p.id, email: p.email, key: keyFor(normaliseEmailForKey(p.email)) }))
  const taken = new Set<string>()
  for (let i = 0; i < keyed.length; i += KEY_CHUNK) {
    const chunk = keyed.slice(i, i + KEY_CHUNK).map((k) => k.key)
    const rows = await db.execute<{ email_key: string }>(sql`
      SELECT email_key FROM teammate WHERE email_key = ANY(${sql.param(chunk)}::text[])`)
    for (const r of rows) taken.add(r.email_key)
  }
  const removable: Removable[] = []
  for (const k of keyed) {
    if (taken.has(k.key)) continue
    taken.add(k.key)
    removable.push(k)
  }
  return { removable, keyTaken: keyed.length - removable.length }
}

export async function personalRemovalStatus(
  db: Reader,
  opts: { enabled?: boolean; retentionMonths?: number; emailKeyFor?: (email: string) => string } = {},
): Promise<PersonalRemovalStatus> {
  const enabled = opts.enabled ?? personalRemovalEnabled()
  const months = opts.retentionMonths !== undefined ? Math.trunc(opts.retentionMonths) : providerRetentionMonths()
  const keyFor = opts.emailKeyFor ?? ((email: string) => emailKey(email))
  const base = {
    enabled,
    retentionMonths: months,
    perRunLimit: PERSONAL_REMOVAL_PER_RUN_LIMIT,
  }
  if (months < PERSONAL_REMOVAL_MIN_MONTHS) {
    return { ...base, refused: 'retention-too-short', cutoff: null, wouldRemove: 0, alreadyRemoved: 0, kept: [] }
  }
  const w = removalWindow(months)
  const rows = await db.execute<{ reason: string; n: number }>(sql`
    SELECT CASE WHEN t.personal_removed_at IS NOT NULL THEN 'removed' ELSE ${firstReasonCase(w)} END AS reason,
           count(*)::int AS n
      FROM teammate t
     GROUP BY 1`)
  const counts = new Map([...rows].map((r) => [r.reason, Number(r.n)]))
  const extra = new Map<string, number>()
  let wouldRemove = 0
  if ((counts.get('eligible') ?? 0) > 0) {
    try {
      const { removable, keyTaken } = await eligiblePeople(db, w, keyFor)
      wouldRemove = removable.length
      if (keyTaken > 0) extra.set(KEY_TAKEN.key, keyTaken)
    } catch {
      extra.set(NO_KEY.key, counts.get('eligible') ?? 0)
    }
  }
  const kept = [...removalConditions(w), KEY_TAKEN, NO_KEY]
    .map((c) => ({ key: c.key, label: c.label, count: counts.get(c.key) ?? extra.get(c.key) ?? 0 }))
    .filter((k) => k.count > 0)
  return {
    ...base,
    refused: null,
    cutoff: await readCutoff(db, months),
    wouldRemove,
    alreadyRemoved: counts.get('removed') ?? 0,
    kept,
  }
}

export interface PersonalRemovalRun {
  enabled: boolean
  retentionMonths: number
  refused: 'retention-too-short' | null
  cutoff: string | null
  eligible: number
  removed: number
}

export async function runPersonalFieldRemoval(
  db: Db,
  opts: {
    enabled?: boolean
    retentionMonths?: number
    limit?: number
    emailKeyFor?: (email: string) => string
  } = {},
): Promise<PersonalRemovalRun> {
  const enabled = opts.enabled ?? personalRemovalEnabled()
  const months = opts.retentionMonths !== undefined ? Math.trunc(opts.retentionMonths) : providerRetentionMonths()
  const limit = opts.limit ?? PERSONAL_REMOVAL_PER_RUN_LIMIT
  const keyFor = opts.emailKeyFor ?? ((email: string) => emailKey(email))
  const run: PersonalRemovalRun = { enabled, retentionMonths: months, refused: null, cutoff: null, eligible: 0, removed: 0 }
  if (months < PERSONAL_REMOVAL_MIN_MONTHS) return { ...run, refused: 'retention-too-short' }

  const w = removalWindow(months)
  const eligible = eligiblePredicate(w)
  run.cutoff = await readCutoff(db, months)
  let removable: Removable[]
  try {
    removable = (await eligiblePeople(db, w, keyFor)).removable
  } catch (err) {
    if (enabled) throw err
    const counted = await db.execute<{ n: number }>(sql`SELECT count(*)::int AS n FROM teammate t WHERE ${eligible}`)
    return { ...run, eligible: [...counted][0]?.n ?? 0 }
  }
  run.eligible = removable.length
  if (!enabled) return run
  // why(invariant): a placement check that read the person before removal can write evidence back after it commits, so every run clears evidence of anyone already removed
  await db.execute(sql`
    DELETE FROM placement_evidence e USING teammate r
     WHERE e.teammate_id = r.id AND r.personal_removed_at IS NOT NULL`)
  if (removable.length === 0) return run

  const batch = removable.slice(0, limit)
  run.removed = await db.transaction(async (tx) => {
    await tx.execute(sql`SELECT set_config('statement_timeout', ${STATEMENT_CAP}, true)`)
    // why(invariant): a roster refresh restores returners and publishes the roster under this lock; holding it here means removal reads either the roster before that refresh, which then restores, or the one after it
    await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtext(${ROSTER_LOCK}))`)

    // why(invariant): FOR UPDATE blocks only inserts that carry a foreign key to the person; tables matched by email or directory id (roster, waiting bills, leaders) can still change before commit, a window of one statement.
    const locked = [
      ...(await tx.execute<{ id: string }>(sql`
        SELECT t.id::text AS id FROM teammate t
         WHERE t.id = ANY(${sql.param(batch.map((b) => b.id))}::uuid[])
         ORDER BY t.id FOR UPDATE SKIP LOCKED`)),
    ]
    if (locked.length === 0) return 0
    const lockedIds = new Set(locked.map((l) => l.id))
    const rows = batch.filter((b) => lockedIds.has(b.id))

    const done = await tx.execute<{ id: string }>(sql`
      UPDATE teammate t
         SET email = 'removed-' || t.id::text || '@' || ${REMOVED_EMAIL_DOMAIN}::text,
             display_name = NULL,
             metadata = CASE WHEN t.metadata IS NULL THEN NULL ELSE t.metadata - ${DIRECTORY_SNAPSHOT_KEY}::text END,
             email_key = n.key,
             personal_removed_at = now()
        FROM jsonb_to_recordset(${JSON.stringify(rows)}::jsonb) AS n(id uuid, email text, key text)
       WHERE t.id = n.id AND t.email = n.email
         AND NOT EXISTS (SELECT 1 FROM teammate o WHERE o.email_key = n.key)
         AND ${eligible}
       RETURNING t.id::text AS id`)
    const removedIds = [...done].map((r) => r.id)
    if (removedIds.length === 0) return 0
    const removed = sql`${sql.param(removedIds)}::uuid[]`

    await tx.execute(sql`DELETE FROM teammate_identity_map WHERE teammate_id = ANY(${removed})`)
    await tx.execute(sql`DELETE FROM placement_evidence WHERE teammate_id = ANY(${removed})`)
    await removeFeedbackOfPeople(tx, removedIds)
    await tx.execute(sql`
      UPDATE instance_attestation
         SET principal_email = NULL, claimed_email = NULL, display_name = NULL
       WHERE teammate_id = ANY(${removed})`)
    await recordAuditEvent(tx, {
      eventType: 'personal-fields-removed',
      actorTeammateId: null,
      actorSystem: 'soft-purge',
      subjectKind: 'system',
      subjectId: null,
      payload: { removed: removedIds.length, cutoff: run.cutoff },
    })
    return removedIds.length
  })
  return run
}
