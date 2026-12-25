import { sql } from 'drizzle-orm'
import type { PostgresJsDatabase } from 'drizzle-orm/postgres-js'
import { alertKind, ALERT_KINDS, kindsForSwitches, type AlertKind, type ConditionKindName, type NoticeKindName, type PageKind } from './kinds'
import { ALERT_MENU_PAGES, type AlertMenu, type AlertListLine } from '../../shared/alerts/menus'
import { previewSwitches } from '../db/preview-features'
import type { PreviewSwitches } from '../../shared/preview-features'

type Db = PostgresJsDatabase<Record<string, unknown>>

export interface AlertSubject {
  key: string
  regionId?: string | null
  projectId?: string | null
  orgUnitId?: string | null
  teammateId?: string | null
}

export interface AlertFacts {
  line?: string
  href?: string
  relatedEntityKind?: string
  relatedEntityId?: string
  [key: string]: unknown
}

function inboxArgs(k: AlertKind): { titleMany: string } | null {
  return k.output === 'inbox' ? { titleMany: k.titleMany } : null
}

function requireLine(k: AlertKind, facts: AlertFacts): void {
  if (k.output === 'inbox' && (typeof facts.line !== 'string' || facts.line.trim() === '')) {
    throw new Error(`alert kind "${k.kind}" goes to the inbox: its facts need a one-line "line"`)
  }
}

export interface ReportResult {
  conditionId: string
  opened: boolean
  delivered: number
}

export async function reportCondition(
  db: Db,
  kind: ConditionKindName,
  subject: AlertSubject,
  facts: AlertFacts = {},
  opts: { mergeFacts?: boolean } = {},
): Promise<ReportResult> {
  const k = alertKind(kind)
  if (k.type !== 'condition') throw new Error(`alert kind "${kind}" is a notice, not a condition`)
  requireLine(k, facts)
  const [row] = [
    ...(await db.execute<{ id: string; opened: boolean }>(sql`
      SELECT id::text AS id, opened FROM alert_report(
        ${k.kind}, ${subject.key}, ${subject.regionId ?? null}::uuid, ${subject.projectId ?? null}::uuid,
        ${subject.orgUnitId ?? null}::uuid, ${subject.teammateId ?? null}::uuid, ${JSON.stringify(facts)}::jsonb,
        ${opts.mergeFacts === true})`)),
  ]
  if (!row) throw new Error(`alert_report returned nothing for ${kind} ${subject.key}`)
  const inbox = inboxArgs(k)
  let delivered = 0
  if (inbox) {
    delivered = await deliver(db, k, inbox.titleMany, { conditionId: row.id }, subject)
  }
  return { conditionId: row.id, opened: row.opened, delivered }
}

export async function clearCondition(db: Db, kind: ConditionKindName, subjectKey: string): Promise<number> {
  const k = alertKind(kind)
  const ids = [
    ...(await db.execute<{ id: string }>(sql`SELECT alert_clear AS id FROM alert_clear(${k.kind}, ${subjectKey})`)),
  ].map((r) => r.id)
  await undeliver(db, k, ids, 'condition')
  return ids.length
}

export async function startRun(db: Db): Promise<Date> {
  const [r] = [...(await db.execute<{ t: string }>(sql`SELECT clock_timestamp()::text AS t`))]
  return new Date(r!.t)
}

export async function clearUnseen(
  db: Db,
  kind: ConditionKindName,
  runStartedAt: Date,
  opts: { prefix?: string } = {},
): Promise<number> {
  const k = alertKind(kind)
  const ids = [
    ...(await db.execute<{ id: string }>(sql`
      SELECT alert_clear_unseen AS id FROM alert_clear_unseen(${k.kind}, ${runStartedAt.toISOString()}::timestamptz, ${opts.prefix ?? null})`)),
  ].map((r) => r.id)
  await undeliver(db, k, ids, 'condition')
  return ids.length
}

export async function clearProject(db: Db, projectId: string): Promise<number> {
  const rows = [
    ...(await db.execute<{ id: string; kind: string }>(sql`
      SELECT id::text AS id, kind FROM alert_clear_project(${projectId}::uuid)`)),
  ]
  for (const r of rows) await undeliver(db, alertKind(r.kind), [r.id], 'condition')
  return rows.length
}

export async function notify(
  db: Db,
  kind: NoticeKindName,
  teammateId: string,
  subjectKey: string,
  facts: AlertFacts,
): Promise<{ noticeId: string; created: boolean; delivered: number }> {
  const k = alertKind(kind)
  if (k.type !== 'notice') throw new Error(`alert kind "${kind}" is a condition, not a notice`)
  requireLine(k, facts)
  const [row] = [
    ...(await db.execute<{ id: string; created: boolean }>(sql`
      SELECT id::text AS id, created FROM alert_notify(${k.kind}, ${subjectKey}, ${teammateId}::uuid, ${JSON.stringify(facts)}::jsonb)`)),
  ]
  if (!row) throw new Error(`alert_notify returned nothing for ${kind} ${subjectKey}`)
  const delivered = await deliver(db, k, inboxArgs(k)!.titleMany, { noticeId: row.id }, { key: subjectKey, teammateId })
  return { noticeId: row.id, created: row.created, delivered }
}

// why(invariant): recipients are locked in id order so two concurrent batches cannot deadlock.
// why(perf): the same notice to many people in two statements whatever the count (one notify per person is two statements each); the conflict rule is notify's own, so a person with a live notice of this key gets none new.
export async function notifyMany(
  db: Db,
  kind: NoticeKindName,
  teammateIds: readonly string[],
  subjectKey: string,
  facts: AlertFacts,
): Promise<{ created: number; existing: number }> {
  const k = alertKind(kind)
  if (k.type !== 'notice') throw new Error(`alert kind "${kind}" is a condition, not a notice`)
  requireLine(k, facts)
  if (teammateIds.length === 0) return { created: 0, existing: 0 }
  const rows = [
    ...(await db.execute<{ id: string; created: boolean; teammate_id: string }>(sql`
      SELECT n.id::text AS id, n.created, t.tid::text AS teammate_id
        FROM (SELECT DISTINCT tid FROM unnest(${sql.param([...teammateIds])}::uuid[]) AS u(tid) ORDER BY tid) AS t(tid)
        CROSS JOIN LATERAL alert_notify(${k.kind}, ${subjectKey}, t.tid, ${JSON.stringify(facts)}::jsonb) n`)),
  ]
  if (rows.length > 0) {
    await db.execute(sql`
      SELECT sum(alert_deliver(${k.kind}, ${k.severity}, ${k.audience}, ${inboxArgs(k)!.titleMany}, NULL, d.nid, d.tid, NULL)) AS n
        FROM (SELECT nid, tid FROM unnest(${sql.param(rows.map((r) => r.id))}::uuid[], ${sql.param(rows.map((r) => r.teammate_id))}::uuid[]) AS x(nid, tid) ORDER BY tid) AS d`)
  }
  const created = rows.filter((r) => r.created).length
  return { created, existing: rows.length - created }
}

export async function expireNotices(db: Db, now: Date = new Date()): Promise<number> {
  const rows = [
    ...(await db.execute<{ id: string; kind: string }>(sql`
      SELECT id::text AS id, kind FROM alert_expire_notices(${now.toISOString()}::timestamptz)`)),
  ]
  for (const r of rows) await undeliver(db, alertKind(r.kind), [r.id], 'notice')
  return rows.length
}

export async function withdrawNotices(db: Db, kind: NoticeKindName): Promise<number> {
  const k = alertKind(kind)
  if (k.type !== 'notice') throw new Error(`alert kind "${kind}" is a condition, not a notice`)
  const ids = [
    ...(await db.execute<{ id: string }>(sql`SELECT alert_withdraw_notices AS id FROM alert_withdraw_notices(${k.kind})`)),
  ].map((r) => r.id)
  await undeliver(db, k, ids, 'notice')
  return ids.length
}

// why(security): unlike undeliver, this leaves none of the notice's words in the person's inbox, closed items included.
export async function removeNotice(
  db: Db,
  kind: NoticeKindName,
  teammateId: string,
  subjectKey: string,
  entityId: string,
): Promise<void> {
  const k = alertKind(kind)
  if (k.type !== 'notice') throw new Error(`alert kind "${kind}" is a condition, not a notice`)
  await db.execute(sql`
    SELECT alert_remove_notice(${k.kind}, ${teammateId}::uuid, ${subjectKey}, ${entityId}::uuid, ${inboxArgs(k)!.titleMany})`)
}

export async function sweepOldAlerts(db: Db, now: Date = new Date(), limit = 5_000): Promise<number> {
  const [r] = [
    ...(await db.execute<{ n: number }>(sql`
      SELECT alert_sweep(${now.toISOString()}::timestamptz - interval '90 days', ${limit}) AS n`)),
  ]
  return Number(r?.n ?? 0)
}

export async function markRead(db: Db, inboxItemIds: string | string[]): Promise<void> {
  const ids = Array.isArray(inboxItemIds) ? inboxItemIds : [inboxItemIds]
  if (ids.length === 0) return
  await db.execute(sql`SELECT alert_mark_read(${sql.param(ids)}::uuid[])`)
}

async function deliver(
  db: Db,
  k: AlertKind,
  titleMany: string,
  src: { conditionId?: string; noticeId?: string },
  subject: AlertSubject,
): Promise<number> {
  const [r] = [
    ...(await db.execute<{ n: number }>(sql`
      SELECT alert_deliver(${k.kind}, ${k.severity}, ${k.audience}, ${titleMany},
                           ${src.conditionId ?? null}::uuid, ${src.noticeId ?? null}::uuid,
                           ${subject.teammateId ?? null}::uuid, ${subject.projectId ?? null}::uuid) AS n`)),
  ]
  return Number(r?.n ?? 0)
}

async function undeliver(db: Db, k: AlertKind, ids: string[], what: 'condition' | 'notice'): Promise<void> {
  const inbox = inboxArgs(k)
  if (!inbox) return
  for (const id of ids) {
    await db.execute(sql`
      SELECT alert_undeliver(${what === 'condition' ? id : null}::uuid, ${what === 'notice' ? id : null}::uuid, ${inbox.titleMany})`)
  }
}

function pageKindsJson(on: PreviewSwitches): string {
  return JSON.stringify(
    kindsForSwitches(ALERT_KINDS, on)
      .filter((k): k is PageKind & (typeof ALERT_KINDS)[number] => k.output === 'page')
      .map((k) => ({
        kind: k.kind,
        audience: k.audience,
        menu: k.menu,
        ownerMenu: 'ownerMenu' in k ? k.ownerMenu : undefined,
        countBy: 'countBy' in k ? k.countBy : undefined,
        adminMenu: 'adminMenu' in k ? k.adminMenu : undefined,
      })),
  )
}

async function pageKindsFor(db: Db): Promise<string> {
  return pageKindsJson(await previewSwitches(db))
}

export async function countsForViewer(db: Db): Promise<Record<string, number>> {
  const kindsJson = await pageKindsFor(db)
  const rows = [
    ...(await db.execute<{ menu: string; n: number }>(sql`
      SELECT menu, n::int AS n FROM alert_counts_for(${kindsJson}::jsonb)`)),
  ]
  return Object.fromEntries(rows.filter((r) => Number(r.n) > 0).map((r) => [r.menu, Number(r.n)]))
}

export async function visibleConditionIds(db: Db, ids: string[]): Promise<Set<string>> {
  if (!ids.length) return new Set()
  const kindsJson = await pageKindsFor(db)
  const rows = [
    ...(await db.execute<{ id: string }>(sql`
      SELECT alert_conditions_visible(${kindsJson}::jsonb, ${sql.param(ids)}::uuid[])::text AS id`)),
  ]
  return new Set(rows.map((r) => r.id))
}

export async function listForViewer(db: Db, menu: AlertMenu): Promise<AlertListLine[]> {
  const page = ALERT_MENU_PAGES[menu]
  const kindsJson = await pageKindsFor(db)
  const rows = [
    ...(await db.execute<{
      kind: string
      subject_key: string
      condition_id: string
      project_id: string | null
      region_id: string | null
      teammate_id: string | null
      facts: Record<string, unknown> | null
      opened_at: string
      last_seen_at: string
      cleared_at: string | null
      episodes: number | string
      sent: Array<{ to: string; by: string | null; at: string }> | null
    }>(sql`
      SELECT kind, subject_key, condition_id::text AS condition_id, project_id::text AS project_id, region_id::text AS region_id,
             teammate_id::text AS teammate_id, facts,
             to_char(opened_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS opened_at,
             to_char(last_seen_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS last_seen_at,
             to_char(cleared_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS cleared_at,
             episodes, sent
        FROM alert_list_for(${kindsJson}::jsonb, ${menu},
                            ${page.history ? sql`(now() - interval '7 days')` : sql`NULL::timestamptz`})`)),
  ]
  return rows.map((r) => {
    const facts = r.facts ?? {}
    const k = alertKind(r.kind)
    return {
      kind: r.kind,
      label: k.label,
      subjectKey: r.subject_key,
      conditionId: r.condition_id,
      projectId: r.project_id,
      regionId: r.region_id,
      teammateId: r.teammate_id,
      line: typeof facts.line === 'string' && facts.line !== '' ? facts.line : k.label,
      href: typeof facts.href === 'string' && facts.href.startsWith('/') ? facts.href : null,
      facts,
      openedAt: r.opened_at,
      lastSeenAt: r.last_seen_at,
      clearedAt: r.cleared_at,
      episodes: Math.max(1, Number(r.episodes)),
      countKey:
        k.output === 'page' && 'countBy' in k && k.countBy === 'person' && r.teammate_id ? `person:${r.teammate_id}` : `${r.kind}:${r.subject_key}`,
      sent: (r.sent ?? []).map((x) => ({ to: x.to, by: x.by ?? null, at: x.at })),
    }
  })
}

export async function visibleCondition(
  db: Db,
  kind: string,
  subjectKey: string,
): Promise<{ conditionId: string; regionId: string | null; facts: AlertFacts; clearedAt: string | null } | null> {
  const kindsJson = await pageKindsFor(db)
  const [r] = [
    ...(await db.execute<{ condition_id: string; region_id: string | null; facts: AlertFacts | null; cleared_at: string | null }>(sql`
      SELECT condition_id::text AS condition_id, region_id::text AS region_id, facts, cleared_at::text AS cleared_at
        FROM alert_visible_one(${kindsJson}::jsonb, ${kind}, ${subjectKey})`)),
  ]
  return r ? { conditionId: r.condition_id, regionId: r.region_id, facts: r.facts ?? {}, clearedAt: r.cleared_at } : null
}
