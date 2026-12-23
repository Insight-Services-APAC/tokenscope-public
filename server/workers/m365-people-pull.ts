import { createHash } from 'node:crypto'
import { sql } from 'drizzle-orm'
import type { PostgresJsDatabase } from 'drizzle-orm/postgres-js'
import type * as schema from '../../drizzle/schema'
import { PreviewSwitchedOffError } from '../db/preview-features'
import { assertM365RunStillValid, m365RunStart, M365TenantChangedError, type M365RunToken, type M365Tenant } from '../m365/run-guard'
import { WORKER_GRAPH_RETRIES } from '../azure/directory'
import * as m365 from '../azure/m365-cost'
import { answeredState, daysToPull, M365_FAILURES_IN_A_ROW_STOP, expiredMissingDays, missingState, type DayState, type HeldDay } from '../m365/days'
import { breaksUsageDownSql } from '../db/person-facts'
import { loadDirectoryRoster, type DirectoryRoster } from '../reconciliation/directory-roster'
import { restorePerson, restoreRemovedPeople } from '../identity/removed-person'
import { createBillTeammatesAndReplay, type NewBillPerson } from '../reconciliation/placement-bulk'
import { decideBillHome } from '../reconciliation/placement-service'
import { makePlacementStore } from '../reconciliation/placement-store'
import { derivePlacement, makeChainCaches } from '../reconciliation/region-derivation'
import type { DirectoryUser } from '../azure/directory'
import { storeForRun } from './placement-sync'
import { requestRollupRebuild } from '../usage/rollup-rebuild'
import { heldSessionsOverrunSql, M365_TOOL, pairsSql, peopleSettings, writeRestOfDaySql, type M365PeopleSettings } from '../m365/people'
import { pullLimits, type LimitsOutcome } from '../m365/limits'
import { evaluateNearLimits, nearLimitsStale } from '../m365/near-limit'
import { markThrottled, readChanged, readGood, readStatus } from './m365-credits-pull'

type Db = PostgresJsDatabase<typeof schema>

export const M365_PEOPLE_BUDGET_MS = 150_000
export const M365_SESSION_READS_PER_RUN = 400
export const M365_MISSING_RETRY_DAYS = 14

export interface M365PeoplePullResult {
  skipped?: 'switch-off' | 'not-connected' | 'waiting-retry-after'
  days: { asked: number; written: number; unchanged: number; missing: number; failed: number }
  people: { named: number; created: number; notIngested: number; removed: number }
  sessions: { read: number; kept: number; overrun: number; pending: number; failed: number }
  limits: LimitsOutcome | 'not-due' | 'not-read'
  nearLimit?: { open: number; cleared: number }
  stoppedBy?: 'throttled' | 'deadline' | 'failures in a row'
}

export interface M365PeoplePullOptions {
  now?: () => number
  budgetMs?: number
  roster?: DirectoryRoster | null
}

const utcDay = (ms: number) => new Date(ms).toISOString().slice(0, 10)
class Throttled extends Error {}

export function peopleHash(rows: ReadonlyArray<{ userId: string; consumedQuantity: number; sessionCount?: number | null }>): string {
  const lines = rows.map((r) => `${r.userId}\u0000${r.consumedQuantity}\u0000${r.sessionCount ?? ''}`).sort()
  return createHash('sha256').update(lines.join('\n')).digest('hex')
}

export async function runM365PeoplePull(db: Db, opts: M365PeoplePullOptions = {}): Promise<M365PeoplePullResult> {
  const now = opts.now ?? Date.now
  const result: M365PeoplePullResult = {
    days: { asked: 0, written: 0, unchanged: 0, missing: 0, failed: 0 },
    people: { named: 0, created: 0, notIngested: 0, removed: 0 },
    sessions: { read: 0, kept: 0, overrun: 0, pending: 0, failed: 0 },
    limits: 'not-read',
  }
  const start = await m365RunStart(db)
  if ('skipped' in start) return { ...result, skipped: start.skipped }
  const { token, tenant } = start

  const [wait] = [
    ...(await db.execute<{ until: string | null }>(sql`
      SELECT max(retry_after)::text AS until FROM m365_read_status
       WHERE retry_after > now() AND read IN ('people', 'sessions', 'policies', 'policy_groups')`)),
  ]
  if (wait?.until) return { ...result, skipped: 'waiting-retry-after' }

  const deadline = now() + (opts.budgetMs ?? M365_PEOPLE_BUDGET_MS)
  const call = { retries: WORKER_GRAPH_RETRIES, deadline }
  const today = utcDay(now())
  const settings = await peopleSettings(db)
  const roster = opts.roster !== undefined ? opts.roster : await loadDirectoryRoster(db, { now }).catch(() => null)

  try {
    await pullPeopleDays(db, token, tenant, call, today, now, deadline, settings, roster, result)
    if (now() < deadline) await readSessions(db, token, call, now, deadline, settings, result)
    else result.stoppedBy = 'deadline'
    if (now() < deadline) result.limits = await pullLimitsIfDue(db, token, call, today)
    else result.stoppedBy = 'deadline'
    const changed = result.days.written > 0 || result.people.removed > 0 || (result.limits !== 'not-due' && result.limits !== 'not-read')
    if (changed || (await nearLimitsStale(db, today))) {
      result.nearLimit = await db.transaction(async (tx) => {
        await assertM365RunStillValid(tx, token)
        return evaluateNearLimits(tx, today)
      })
    }
  } catch (e) {
    if (e instanceof Throttled) result.stoppedBy = 'throttled'
    else if (e instanceof PreviewSwitchedOffError) return { ...result, skipped: 'switch-off' }
    else if (e instanceof M365TenantChangedError) return { ...result, skipped: 'not-connected' }
    else throw e
  }
  const [p] = [...(await db.execute<{ n: number }>(sql`SELECT count(*)::int AS n FROM m365_detail_fetch WHERE state = 'pending'`))]
  result.sessions.pending = Number(p?.n ?? 0)
  return result
}


interface HeldUserDay extends HeldDay {
  pullHash: string | null
  agreeCount: number
  notIngested: number
}

async function pullPeopleDays(
  db: Db,
  token: M365RunToken,
  _tenant: M365Tenant,
  call: { retries: number; deadline: number },
  today: string,
  now: () => number,
  deadline: number,
  settings: M365PeopleSettings,
  roster: DirectoryRoster | null,
  result: M365PeoplePullResult,
): Promise<void> {
  const heldRows = [
    ...(await db.execute<{ day: string; state: DayState; first_missing_at: string | null; pull_hash: string | null; agree_count: number; not_ingested: number }>(sql`
      SELECT day::text AS day, state, first_missing_at::text AS first_missing_at, pull_hash, agree_count, not_ingested FROM m365_user_day`)),
  ]
  const held = new Map<string, HeldUserDay>(
    heldRows.map((r) => [
      r.day,
      { day: r.day, state: r.state, firstMissingAt: r.first_missing_at, pullHash: r.pull_hash, agreeCount: Number(r.agree_count), notIngested: Number(r.not_ingested) },
    ]),
  )
  const expired = expiredMissingDays([...held.values()], now())
  if (expired.length > 0) {
    await db.transaction(async (tx) => {
      await assertM365RunStillValid(tx, token)
      await tx.execute(sql`
        UPDATE m365_user_day SET state = 'unavailable', updated_at = now()
         WHERE state = 'missing' AND day = ANY(${sql.param(expired)}::text[]::date[])`)
    })
    for (const day of expired) held.set(day, { ...held.get(day)!, state: 'unavailable' })
  }
  const short = [...held.values()].filter((h) => h.notIngested > 0 && (h.state === 'complete' || h.state === 'provisional')).map((h) => h.day)
  const days = [...new Set([...daysToPull(today, [...held.values()], now()), ...short])].sort().reverse()

  let failedInARow = 0
  let failure: string | null = null
  for (const day of days) {
    if (now() >= deadline) {
      result.stoppedBy = 'deadline'
      break
    }
    result.days.asked++
    const out = await m365.userUsage(day, call)
    if (out.kind === 'throttled') {
      await markThrottled(db, token, 'people', now() + out.retryAfterMs)
      throw new Throttled()
    }
    if (out.kind === 'schema') {
      await readChanged(db, token, 'people', out.detail)
      return
    }
    if (out.kind === 'denied') {
      await readStatus(db, token, 'people', { permission: 'missing', error: `HTTP ${out.status}` })
      return
    }
    if (out.kind === 'failed') {
      result.days.failed++
      failure = `${day}: ${out.detail}`
      if (++failedInARow < M365_FAILURES_IN_A_ROW_STOP) continue
      result.stoppedBy = 'failures in a row'
      break
    }
    failedInARow = 0
    const h = held.get(day)
    if (out.kind === 'missing') {
      result.days.missing++
      const m = missingState(h, now())
      await db.transaction(async (tx) => {
        await assertM365RunStillValid(tx, token)
        if (m) {
          await tx.execute(sql`
            INSERT INTO m365_user_day (day, state, first_missing_at, updated_at)
            VALUES (${day}::date, ${m.state}, ${m.firstMissingAt}::timestamptz, now())
            ON CONFLICT (day) DO UPDATE SET state = EXCLUDED.state, first_missing_at = EXCLUDED.first_missing_at, updated_at = now()`)
        }
      })
      continue
    }

    const rows = out.rows.filter((r) => r.consumedQuantity > 0)
    const hash = peopleHash(rows)
    const next = answeredState(day, today, hash, h ? { pullHash: h.pullHash, agreeCount: h.agreeCount } : null)
    if (h && h.pullHash === hash && h.notIngested === 0) {
      await db.transaction(async (tx) => {
        await assertM365RunStillValid(tx, token)
        await tx.execute(sql`
          UPDATE m365_user_day SET state = ${next.state}, agree_count = ${next.agreeCount}, updated_at = now() WHERE day = ${day}::date`)
      })
      held.set(day, { ...h, state: next.state, agreeCount: next.agreeCount })
      result.days.unchanged++
      continue
    }

    result.people.named += rows.length
    const found = await findPeople(db, rows.map((r) => r.userId), roster)
    const unknown = rows.filter((r) => !found.has(r.userId)).sort((a, b) => b.consumedQuantity - a.consumedQuantity)
    const room = settings.ingestCap === null ? unknown.length : Math.min(unknown.length, settings.ingestCap)
    const created = await createPeople(db, unknown.slice(0, room).map((r) => r.userId), roster)
    for (const [oid, id] of created) found.set(oid, id)
    result.people.created += created.size
    const notIngested = rows.filter((r) => !found.has(r.userId))
    result.people.notIngested += notIngested.length

    const perPerson = new Map<string, { credits: number; sessions: number | null; oids: string[] }>()
    for (const r of rows) {
      const id = found.get(r.userId)
      if (!id) continue
      const p = perPerson.get(id) ?? { credits: 0, sessions: null, oids: [] }
      p.credits += r.consumedQuantity
      p.sessions = r.sessionCount === undefined || r.sessionCount === null ? p.sessions : (p.sessions ?? 0) + r.sessionCount
      p.oids.push(r.userId)
      perPerson.set(id, p)
    }
    const dayRows = [...perPerson].map(([teammate_id, p]) => ({
      teammate_id,
      credits: Math.round(p.credits * 10_000) / 10_000,
      session_count: p.sessions,
      ms_user_ids: p.oids,
    }))
    const mapRows = [...found].filter(([oid]) => rows.some((r) => r.userId === oid)).map(([ms_user_id, teammate_id]) => ({ ms_user_id, teammate_id }))

    await db.transaction(async (tx) => {
      await assertM365RunStillValid(tx, token)
      await tx.execute(sql`
        INSERT INTO m365_person_map (ms_user_id, teammate_id)
        SELECT m.ms_user_id, m.teammate_id FROM jsonb_to_recordset(${JSON.stringify(mapRows)}::jsonb) AS m(ms_user_id text, teammate_id uuid)
        ON CONFLICT (ms_user_id) DO NOTHING`)
      const written = [
        ...(await tx.execute<{ teammate_id: string }>(sql`
          WITH r AS (
            SELECT * FROM jsonb_to_recordset(${JSON.stringify(dayRows)}::jsonb) AS r(teammate_id uuid, credits numeric, session_count integer)
          )
          INSERT INTO m365_person_day AS pd (teammate_id, day, credits, session_count, region_id, org_unit_id, cost_owning_unit_id, pulled_at)
          SELECT r.teammate_id, ${day}::date, r.credits, r.session_count, t.region_id, t.org_unit_id, c.cost_owning_unit_id, now()
            FROM r JOIN teammate t ON t.id = r.teammate_id
            LEFT JOIN v_org_unit_cost_owner c ON c.org_unit_id = t.org_unit_id
          ON CONFLICT (teammate_id, day) DO UPDATE
             SET credits = EXCLUDED.credits, session_count = EXCLUDED.session_count, region_id = EXCLUDED.region_id,
                 org_unit_id = EXCLUDED.org_unit_id, cost_owning_unit_id = EXCLUDED.cost_owning_unit_id, pulled_at = now()
           WHERE (pd.credits, pd.session_count) IS DISTINCT FROM (EXCLUDED.credits, EXCLUDED.session_count)
          RETURNING pd.teammate_id::text AS teammate_id`)),
      ].map((r) => r.teammate_id)
      const asserted = [...perPerson.keys()]
      const keep = notIngested.length === 0 ? asserted : null
      const removed = keep
        ? [
            ...(await tx.execute<{ teammate_id: string }>(sql`
              DELETE FROM m365_person_day pd
               WHERE pd.day = ${day}::date AND NOT (pd.teammate_id = ANY(${sql.param(keep)}::uuid[]))
              RETURNING pd.teammate_id::text AS teammate_id`)),
          ].map((r) => r.teammate_id)
        : []
      if (removed.length > 0) {
        await tx.execute(sql`
          DELETE FROM unaccounted_usage
           WHERE tool = ${M365_TOOL} AND day = ${day}::date AND teammate_id = ANY(${sql.param(removed)}::uuid[]) AND project_id IS NULL`)
        await tx.execute(sql`
          UPDATE unaccounted_usage SET credits = 0, cost_usd = 0, computed_at = now()
           WHERE tool = ${M365_TOOL} AND day = ${day}::date AND teammate_id = ANY(${sql.param(removed)}::uuid[])`)
        await tx.execute(sql`
          DELETE FROM m365_detail_fetch WHERE day = ${day}::date AND teammate_id = ANY(${sql.param(removed)}::uuid[])`)
        await tx.execute(sql`
          DELETE FROM m365_session WHERE day = ${day}::date AND teammate_id = ANY(${sql.param(removed)}::uuid[])`)
        await requestRollupRebuild(tx, {
          dedupeKey: `m365-people-removed:${day}`,
          people: removed,
          firstDay: day,
          lastDay: day,
          tool: M365_TOOL,
          reason: 'Microsoft no longer reports these people for the day',
        })
        result.people.removed += removed.length
      }
      if (written.length > 0) {
        await tx.execute(sql`
          INSERT INTO m365_detail_fetch AS df (teammate_id, day, state, day_credits, ms_user_ids)
          SELECT pd.teammate_id, pd.day, 'pending', pd.credits, m.oids
            FROM m365_person_day pd
            JOIN teammate t ON t.id = pd.teammate_id
            JOIN (SELECT r.teammate_id, r.ms_user_ids AS oids
                    FROM jsonb_to_recordset(${JSON.stringify(dayRows)}::jsonb) AS r(teammate_id uuid, ms_user_ids text[])) m
              ON m.teammate_id = pd.teammate_id
           WHERE pd.day = ${day}::date AND pd.teammate_id = ANY(${sql.param(written)}::uuid[])
             AND pd.credits >= ${settings.fetchDial} AND ${breaksUsageDownSql(sql`t`)}
          ON CONFLICT (teammate_id, day) DO UPDATE
             SET state = 'pending', day_credits = EXCLUDED.day_credits, ms_user_ids = EXCLUDED.ms_user_ids
           WHERE df.day_credits IS DISTINCT FROM EXCLUDED.day_credits OR df.ms_user_ids IS DISTINCT FROM EXCLUDED.ms_user_ids`)
        await tx.execute(heldSessionsOverrunSql(day, written))
        await tx.execute(writeRestOfDaySql(pairsSql(written.map((teammateId) => ({ teammateId, day })))))
      }
      const total = rows.reduce((s, r) => s + r.consumedQuantity, 0)
      const missed = notIngested.reduce((s, r) => s + r.consumedQuantity, 0)
      await tx.execute(sql`
        INSERT INTO m365_user_day (day, state, pull_hash, agree_count, first_missing_at, people, credits, not_ingested, not_ingested_credits, updated_at)
        VALUES (${day}::date, ${next.state}, ${hash}, ${next.agreeCount}, NULL, ${rows.length}, ${total}, ${notIngested.length}, ${missed}, now())
        ON CONFLICT (day) DO UPDATE SET state = EXCLUDED.state, pull_hash = EXCLUDED.pull_hash, agree_count = EXCLUDED.agree_count,
               first_missing_at = NULL, people = EXCLUDED.people, credits = EXCLUDED.credits,
               not_ingested = EXCLUDED.not_ingested, not_ingested_credits = EXCLUDED.not_ingested_credits, updated_at = now()`)
      if (written.length > 0 || removed.length > 0) result.days.written++
      else result.days.unchanged++
    })
    held.set(day, { day, state: next.state, firstMissingAt: null, pullHash: hash, agreeCount: next.agreeCount, notIngested: notIngested.length })
  }
  // why(invariant): the read's status keeps the day that failed, so an admin sees it although the other days arrived. A run that stopped part-way counts as good for the days it got, or a first pull would hide what it saved.
  if (days.length === 0 || result.days.asked > result.days.failed) await readGood(db, token, 'people')
  if (failure) await readStatus(db, token, 'people', { permission: 'error', error: failure })
}

async function findPeople(db: Db, oids: readonly string[], roster: DirectoryRoster | null): Promise<Map<string, string>> {
  const found = new Map<string, string>()
  if (oids.length === 0) return found
  const ids = sql`${sql.param([...oids])}::text[]`
  for (const r of await db.execute<{ oid: string; id: string }>(sql`
    SELECT ms_user_id AS oid, teammate_id::text AS id FROM m365_person_map WHERE ms_user_id = ANY(${ids})
    UNION ALL
    SELECT t.entra_oid AS oid, t.id::text AS id FROM teammate t
     WHERE t.entra_oid = ANY(${ids}) AND NOT t.provisional
       AND NOT EXISTS (SELECT 1 FROM m365_person_map m WHERE m.ms_user_id = t.entra_oid)`)) {
    found.set(r.oid, r.id)
  }
  if (!roster) return found
  if (found.size > 0) {
    const removedIds = new Set(
      (
        await db.execute<{ id: string }>(sql`
          SELECT id::text AS id FROM teammate
           WHERE id = ANY(${sql.param([...new Set(found.values())])}::uuid[]) AND personal_removed_at IS NOT NULL`)
      ).map((r) => r.id),
    )
    if (removedIds.size > 0) {
      for (const [oid, id] of found) {
        const dir = removedIds.has(id) ? roster.byOid(oid) : undefined
        if (dir?.email) await restorePerson(db, id, { email: dir.email, displayName: dir.displayName })
      }
    }
  }
  const byEmail = new Map<string, string>()
  for (const oid of oids) {
    if (found.has(oid)) continue
    const email = roster.byOid(oid)?.email?.trim().toLowerCase()
    if (email) byEmail.set(email, oid)
  }
  if (byEmail.size === 0) return found
  const returning = [...byEmail].map(([email, oid]) => ({ email, displayName: roster.byOid(oid)?.displayName ?? null, oid }))
  await restoreRemovedPeople(db, returning)
  for (const r of await db.execute<{ email: string; id: string }>(sql`
    SELECT lower(t.email) AS email, t.id::text AS id FROM teammate t
     WHERE NOT t.provisional AND lower(t.email) = ANY(${sql.param([...byEmail.keys()])}::text[])`)) {
    const oid = byEmail.get(r.email)
    if (oid) found.set(oid, r.id)
  }
  return found
}

async function createPeople(db: Db, oids: readonly string[], roster: DirectoryRoster | null): Promise<Map<string, string>> {
  const out = new Map<string, string>()
  if (!roster || oids.length === 0) return out
  const store = storeForRun(makePlacementStore(db))
  const [rules, leaderMap, unitOwnerMap] = await Promise.all([
    store.loadDirectoryRegionRules(),
    store.loadActiveRegionLeaders(),
    store.loadActiveUnitOwners(),
  ])
  const caches = makeChainCaches()
  const derive = (dir: DirectoryUser) => derivePlacement(dir, { rules, unitOwnerMap, leaderMap, getManager: roster.getManager, caches })
  const people: NewBillPerson[] = []
  const oidByEmail = new Map<string, string>()
  for (const oid of oids) {
    const dir = roster.byOid(oid)
    const email = dir?.email?.trim().toLowerCase()
    if (!dir || !email || oidByEmail.has(email)) continue
    oidByEmail.set(email, oid)
    people.push({ email, dir, home: await decideBillHome(dir, { store, derivePlacement: derive }) })
  }
  if (people.length === 0) return out
  const done = await createBillTeammatesAndReplay(db, people, { source: 'm365' })
  for (const [email, id] of done.created) {
    const oid = oidByEmail.get(email)
    if (oid) out.set(oid, id)
  }
  return out
}


async function readSessions(
  db: Db,
  token: M365RunToken,
  call: { retries: number; deadline: number },
  now: () => number,
  deadline: number,
  settings: M365PeopleSettings,
  result: M365PeoplePullResult,
): Promise<void> {
  const retryFrom = utcDay(now() - M365_MISSING_RETRY_DAYS * 86_400_000)
  const queue = [
    ...(await db.execute<{ teammate_id: string; day: string; day_credits: string; ms_user_ids: string[] }>(sql`
      (SELECT teammate_id::text AS teammate_id, day::text AS day, day_credits::text AS day_credits, ms_user_ids
         FROM m365_detail_fetch WHERE state = 'pending'
        ORDER BY day_credits DESC, day DESC LIMIT ${M365_SESSION_READS_PER_RUN})
      UNION ALL
      (SELECT teammate_id::text, day::text, day_credits::text, ms_user_ids
         FROM m365_detail_fetch
        WHERE state = 'missing' AND day >= ${retryFrom}::date
          AND (fetched_at IS NULL OR fetched_at < ${new Date(now() - 86_400_000).toISOString()}::timestamptz)
        ORDER BY day DESC LIMIT ${M365_SESSION_READS_PER_RUN})`)),
  ].slice(0, M365_SESSION_READS_PER_RUN)
  let anyGood = false
  let failedInARow = 0
  let failure: string | null = null
  // why(invariant): the heaviest days come first and are often one person's, so a person who fails is asked once per run and counts once; five of their days are not five failures in a row.
  const failedPeople = new Set<string>()
  for (const q of queue) {
    if (failedPeople.has(q.teammate_id)) continue
    if (now() >= deadline) {
      result.stoppedBy = 'deadline'
      break
    }
    const services: Record<string, number> = {}
    const sessions: m365.UserSessionRow[] = []
    let missing = false
    let failed = false
    for (const oid of q.ms_user_ids) {
      const svc = await m365.userServices(oid, q.day, call)
      const ses = svc.kind === 'ok' ? await m365.userSessions(oid, q.day, call) : svc
      for (const o of [svc, ses]) {
        if (o.kind === 'throttled') {
          await markThrottled(db, token, 'sessions', now() + o.retryAfterMs)
          throw new Throttled()
        }
        if (o.kind === 'schema') {
          await readChanged(db, token, 'sessions', o.detail)
          return
        }
        if (o.kind === 'denied') {
          await readStatus(db, token, 'sessions', { permission: 'missing', error: `HTTP ${o.status}` })
          return
        }
        if (o.kind === 'failed') {
          failed = true
          failure = `one person on ${q.day}: ${o.detail}`
        }
      }
      if (failed) break
      if (svc.kind === 'missing' || ses.kind === 'missing') {
        missing = true
        continue
      }
      if (svc.kind === 'ok') for (const s of svc.rows) services[s.id] = (services[s.id] ?? 0) + s.consumedQuantity
      if (ses.kind === 'ok') sessions.push(...ses.rows)
    }
    if (failed) {
      failedPeople.add(q.teammate_id)
      result.sessions.failed++
      if (++failedInARow < M365_FAILURES_IN_A_ROW_STOP) continue
      result.stoppedBy = 'failures in a row'
      break
    }
    failedInARow = 0
    anyGood = true
    result.sessions.read++
    const kept = sessions.filter((s) => s.consumedQuantity >= settings.askDial)
    const keptSum = kept.reduce((s, r) => s + r.consumedQuantity, 0)
    const overrun = keptSum > Number(q.day_credits) + 1e-9
    if (overrun) result.sessions.overrun++
    result.sessions.kept += overrun ? 0 : kept.length
    const keptRows = kept.map((s) => ({
      ms_row_id: s.id,
      source_session_id: s.sourceSessionId ?? null,
      credits: s.consumedQuantity,
      first_at: s.firstActivityDateTime ?? null,
      last_at: s.lastActivityDateTime ?? null,
    }))
    const hash = createHash('sha256')
      .update(JSON.stringify({ k: keptRows.map((r) => [r.ms_row_id, r.credits, r.first_at, r.last_at]).sort(), s: Object.entries(services).sort(), overrun, missing }))
      .digest('hex')
    await db.transaction(async (tx) => {
      await assertM365RunStillValid(tx, token)
      const [prev] = [
        ...(await tx.execute<{ detail_hash: string | null; day_credits: string }>(sql`
          SELECT detail_hash, day_credits::text AS day_credits FROM m365_detail_fetch
           WHERE teammate_id = ${q.teammate_id}::uuid AND day = ${q.day}::date FOR UPDATE`)),
      ]
      if (!prev || prev.day_credits !== q.day_credits) return
      if (missing) {
        await tx.execute(sql`
          UPDATE m365_detail_fetch SET state = 'missing', fetched_at = now()
           WHERE teammate_id = ${q.teammate_id}::uuid AND day = ${q.day}::date`)
        return
      }
      if (prev.detail_hash === hash) {
        await tx.execute(sql`
          UPDATE m365_detail_fetch SET state = 'done'
           WHERE teammate_id = ${q.teammate_id}::uuid AND day = ${q.day}::date`)
        return
      }
      await tx.execute(sql`
        DELETE FROM m365_session ms
         WHERE ms.teammate_id = ${q.teammate_id}::uuid AND ms.day = ${q.day}::date
           AND NOT (ms.ms_row_id = ANY(${sql.param(keptRows.map((r) => r.ms_row_id))}::text[]))`)
      await tx.execute(sql`
        INSERT INTO m365_session AS ms (teammate_id, day, ms_row_id, source_session_id, credits, first_at, last_at, updated_at)
        SELECT ${q.teammate_id}::uuid, ${q.day}::date, k.ms_row_id, k.source_session_id, k.credits, k.first_at, k.last_at, now()
          FROM jsonb_to_recordset(${JSON.stringify(keptRows)}::jsonb)
               AS k(ms_row_id text, source_session_id text, credits numeric, first_at timestamptz, last_at timestamptz)
        ON CONFLICT (teammate_id, day, ms_row_id) DO UPDATE
           SET source_session_id = EXCLUDED.source_session_id, credits = EXCLUDED.credits,
               first_at = EXCLUDED.first_at, last_at = EXCLUDED.last_at, updated_at = now()
         WHERE (ms.credits, ms.first_at, ms.last_at, ms.source_session_id)
               IS DISTINCT FROM (EXCLUDED.credits, EXCLUDED.first_at, EXCLUDED.last_at, EXCLUDED.source_session_id)`)
      await tx.execute(sql`
        UPDATE m365_detail_fetch
           SET state = 'done', overrun = ${overrun}, services = ${JSON.stringify(services)}::jsonb,
               detail_hash = ${hash}, fetched_at = now()
         WHERE teammate_id = ${q.teammate_id}::uuid AND day = ${q.day}::date`)
      await tx.execute(writeRestOfDaySql(pairsSql([{ teammateId: q.teammate_id, day: q.day }])))
      await requestRollupRebuild(tx, {
        dedupeKey: `m365-sessions:${q.day}`,
        people: [q.teammate_id],
        firstDay: q.day,
        lastDay: q.day,
        tool: M365_TOOL,
        reason: 'Microsoft sessions read again',
      })
    })
  }
  if (anyGood) await readGood(db, token, 'sessions')
  if (failure) await readStatus(db, token, 'sessions', { permission: 'error', error: failure })
}


async function pullLimitsIfDue(db: Db, token: M365RunToken, call: { retries: number; deadline: number }, today: string): Promise<LimitsOutcome | 'not-due'> {
  const [r] = [...(await db.execute<{ read_day: string | null }>(sql`SELECT (read_at AT TIME ZONE 'UTC')::date::text AS read_day FROM m365_policy_read`))]
  if (r?.read_day === today) return 'not-due'
  const out = await pullLimits(db, token, call)
  if (out === 'throttled') throw new Throttled()
  return out
}
