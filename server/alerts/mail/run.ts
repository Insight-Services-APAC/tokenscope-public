import { sql } from 'drizzle-orm'
import { describeError } from '../../utils/redact-probe-error'
import { consola } from 'consola'
import type { PostgresJsDatabase } from 'drizzle-orm/postgres-js'
import { listForViewer, countsForViewer, visibleConditionIds, expireNotices, sweepOldAlerts } from '../engine'
import { ALERT_MENUS, type AlertListLine, type AlertMenu } from '../../../shared/alerts/menus'
import { AT_ONCE_CHOICES, AT_ONCE_DAILY_CAP, atOnceChoicesFor, type AtOnceKey, type StopWhat } from '../../../shared/alerts/mail'
import type { MailRouteName, MailSchedule, MailStatus, OutgoingMail } from './route'
import { resolveMailStatus } from './settings'
import { composeAtOnce, composeSummary, type SummarySection } from './compose'
import { loadReaderFigures, type ReaderFigures } from './figures'
import { stopApiUrl, stopToken, stopUrl } from './stop-link'
import { setsTheMailAside, stopsTheRun, type MailRefusalReason } from './refusal'

type Db = PostgresJsDatabase<Record<string, unknown>>

const SEND_BATCH = 50
const MAX_ATTEMPTS = 3
const DAY_MS = 86_400_000
const SUMMARY_WINDOW_MS = 2 * 3_600_000
const LEASE_MINUTES = 10
const MAX_WAIT = '2 days'
// why(provider): a relay's own sending limit also answers "not now" per recipient, so this many in a row with nothing sent between them is read as the relay, and the run stops.
const ASIDE_IN_A_ROW_STOPS = 5

export interface AlertMailResult {
  mail: MailStatus['status']
  missing?: string[]
  people: number
  queuedAtOnce: number
  queuedSummaries: number
  sent: number
  failed: number
  heldByCap: number
  heldByDailyLimit: number
  deferred: number
  setAside: number
  peopleSkipped: number
  stoppedBy?: { reason: MailRefusalReason; detail: string; route: MailRouteName }
  expired: number
  noticesExpired: number
  sweptOld: number
}

interface Person extends Record<string, unknown> {
  teammate_id: string
  email: string
  role: string
  region_id: string
  summary: 'off' | 'daily' | 'weekly'
  summary_since: string | null
  at_once: string[]
  at_once_since: Record<string, string>
}

export function summaryPeriod(now: Date, kind: 'daily' | 'weekly', s: MailSchedule): { key: string; at: Date } | null {
  const today = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate())
  if (kind === 'daily') {
    let at = today + s.summaryHourUtc * 3_600_000
    if (at > now.getTime()) at -= DAY_MS
    return { key: new Date(at).toISOString().slice(0, 10), at: new Date(at) }
  }
  const back = (new Date(today).getUTCDay() - s.weeklyDay + 7) % 7
  let at = today - back * DAY_MS + s.summaryHourUtc * 3_600_000
  if (at > now.getTime()) at -= 7 * DAY_MS
  return { key: `week-${new Date(at).toISOString().slice(0, 10)}`, at: new Date(at) }
}

export function dueSummaryPeriod(now: Date, kind: 'daily' | 'weekly', s: MailSchedule): { key: string; at: Date } | null {
  const p = summaryPeriod(now, kind, s)
  return p && now.getTime() - p.at.getTime() <= SUMMARY_WINDOW_MS ? p : null
}

async function people(db: Db): Promise<Person[]> {
  return [
    ...(await db.execute<Person>(sql`
      SELECT p.teammate_id::text AS teammate_id, t.email, t.role, t.region_id::text AS region_id,
             p.summary, p.summary_since::text AS summary_since, p.at_once, p.at_once_since
        FROM alert_mail_preference p JOIN teammate t ON t.id = p.teammate_id
       WHERE t.is_active AND t.signed_in_at IS NOT NULL AND t.email IS NOT NULL
         AND (p.summary <> 'off' OR cardinality(p.at_once) > 0)`)),
  ]
}

// why(invariant): a failed figures read must not cost the person their alert summary; it runs in its own savepoint because a failed statement poisons the whole transaction, and the summary then goes without the block.
async function readerFigures(tx: Pick<Db, 'transaction'>, teammateId: string, now: Date): Promise<ReaderFigures | null> {
  try {
    return await tx.transaction((sp) => loadReaderFigures(sp as unknown as Db, teammateId, now))
  } catch (err) {
    consola.warn('[alert-mail] opening figures skipped', err instanceof Error ? err.name : '')
    return null
  }
}

async function queueFor(
  db: Db,
  p: Person,
  status: Extract<MailStatus, { status: 'configured' }>,
  now: Date,
): Promise<{ atOnce: number; summary: number; held: number }> {
  return db.transaction(
    async (tx) => {
      await tx.execute(sql`SELECT set_config('app.user_teammate_id', ${p.teammate_id}, true)`)
      await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtextextended(${'alert-mail:' + p.teammate_id}, 0))`)
      const lists = new Map<AlertMenu, AlertListLine[]>()
      const listOf = async (m: AlertMenu) => {
        if (!lists.has(m)) lists.set(m, await listForViewer(tx, m))
        return lists.get(m)!
      }
      let atOnce = 0
      let held = 0
      const day = now.toISOString().slice(0, 10)
      const [{ n: sentToday }] = [
        ...(await tx.execute<{ n: number }>(sql`
          SELECT COUNT(*)::int AS n FROM alert_mail_outbox
           WHERE teammate_id = ${p.teammate_id}::uuid AND mail = 'at-once'
             AND (period = ${day} OR sent_at >= ${day}::date OR (sent_at IS NULL AND failed_at IS NULL))`)),
      ] as [{ n: number }]
      let room = AT_ONCE_DAILY_CAP - sentToday

      const allowed = new Set(atOnceChoicesFor(p.role).map((c) => c.key))
      const startOfToday = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate())
      for (const choice of AT_ONCE_CHOICES) {
        if (!p.at_once.includes(choice.key) || !allowed.has(choice.key)) continue
        const sinceAt = Date.parse(p.at_once_since?.[choice.key] ?? '')
        if (!Number.isFinite(sinceAt)) continue
        for (const menu of choice.menus) {
          for (const line of await listOf(menu)) {
            if (line.clearedAt || !choice.kinds.includes(line.kind)) continue
            const opened = Date.parse(line.openedAt)
            const due = opened + choice.minOpenMinutes * 60_000
            if (opened < sinceAt || due > now.getTime()) continue
            if (p.summary !== 'off' && due < startOfToday) continue
            const [exists] = [
              ...(await tx.execute<{ one: number }>(sql`
                SELECT 1 AS one FROM alert_mail_outbox
                 WHERE teammate_id = ${p.teammate_id}::uuid AND mail = 'at-once'
                   AND alert_condition_id = ${line.conditionId}::uuid`)),
            ]
            if (exists) continue
            if (room <= 0) {
              held += 1
              continue
            }
            const token = stopToken(status.stopSecret, p.teammate_id, choice.key as AtOnceKey, new Date(sinceAt), now)
            const stop = stopUrl(status.origin, token)
            const m = composeAtOnce({ origin: status.origin, menu, line, what: choice.key as AtOnceKey, stopUrl: stop })
            const ins = await tx.execute(sql`
              INSERT INTO alert_mail_outbox (teammate_id, mail, alert_condition_id, period, subject, body_text, body_html, stop_what, unsubscribe_url)
              VALUES (${p.teammate_id}::uuid, 'at-once', ${line.conditionId}::uuid, ${day}, ${m.subject}, ${m.text}, ${m.html}, ${choice.key}, ${stopApiUrl(status.origin, token)})
              ON CONFLICT DO NOTHING
              RETURNING id`)
            if ([...ins].length) {
              atOnce += 1
              room -= 1
            }
          }
        }
      }

      let summary = 0
      const summarySince = p.summary_since ? Date.parse(p.summary_since) : NaN
      if (p.summary !== 'off' && Number.isFinite(summarySince)) {
        const period = dueSummaryPeriod(now, p.summary, status.schedule)
        if (period) {
          const [already] = [
            ...(await tx.execute<{ one: number }>(sql`
              SELECT 1 AS one FROM alert_mail_outbox
               WHERE teammate_id = ${p.teammate_id}::uuid AND mail = 'summary' AND period = ${period.key}`)),
          ]
          if (!already) {
            const counts = await countsForViewer(tx)
            const sections: SummarySection[] = []
            const things: string[] = []
            for (const menu of ALERT_MENUS) {
              if (!counts[menu]) continue
              const open = (await listOf(menu)).filter((l) => !l.clearedAt)
              sections.push({ menu, count: counts[menu]!, lines: open })
              for (const l of open) things.push(l.conditionId)
            }
            const [last] = [
              ...(await tx.execute<{ things: string[] }>(sql`
                SELECT things FROM alert_mail_summary WHERE teammate_id = ${p.teammate_id}::uuid`)),
            ]
            const before = new Set(last?.things ?? [])
            if (things.some((t) => !before.has(t))) {
              await tx.execute(sql`
                UPDATE alert_mail_outbox SET failed_at = now(), last_error = 'not sent: replaced by a newer summary'
                 WHERE teammate_id = ${p.teammate_id}::uuid AND mail = 'summary' AND sent_at IS NULL AND failed_at IS NULL
                   AND (claimed_until IS NULL OR claimed_until < now())`)
              const [{ inFlight }] = [
                ...(await tx.execute<{ inFlight: number }>(sql`
                  SELECT COUNT(*)::int AS "inFlight" FROM alert_mail_outbox
                   WHERE teammate_id = ${p.teammate_id}::uuid AND mail = 'summary' AND sent_at IS NULL AND failed_at IS NULL`)),
              ] as [{ inFlight: number }]
              if (inFlight === 0) {
                const token = stopToken(status.stopSecret, p.teammate_id, 'summary', new Date(summarySince), now)
                const stop = stopUrl(status.origin, token)
                const figures = await readerFigures(tx, p.teammate_id, now)
                const m = composeSummary({ origin: status.origin, sections, stopUrl: stop, period: p.summary, figures })
                const ins = await tx.execute(sql`
                  INSERT INTO alert_mail_outbox (teammate_id, mail, period, subject, body_text, body_html, stop_what, unsubscribe_url, summary_things)
                  VALUES (${p.teammate_id}::uuid, 'summary', ${period.key}, ${m.subject}, ${m.text}, ${m.html}, 'summary',
                          ${stopApiUrl(status.origin, token)}, ${sql.param(things)}::text[])
                  ON CONFLICT DO NOTHING
                  RETURNING id`)
                summary = [...ins].length
              }
            }
          }
        }
      }
      return { atOnce, summary, held }
    },
  )
}

interface SendOutcome {
  sent: number
  failed: number
  deferred: number
  setAside: number
  expired: number
  heldByDailyLimit: number
  stoppedBy?: { reason: MailRefusalReason; detail: string; route: MailRouteName }
}

export function resignStopLink(
  m: { email: string; subject: string; body_text: string; body_html: string; unsubscribe_url: string; mail: 'at-once' | 'summary'
       stop_what: string; teammate_id: string; summary_since: string | null; at_once_since: Record<string, string> | null },
  stopSecret: string,
  now: Date,
): OutgoingMail {
  const keep = { to: m.email, subject: m.subject, text: m.body_text, html: m.body_html, unsubscribeUrl: m.unsubscribe_url }
  const sinceRaw = m.mail === 'summary' ? m.summary_since : (m.at_once_since?.[m.stop_what] ?? null)
  const since = sinceRaw ? Date.parse(sinceRaw) : NaN
  if (!Number.isFinite(since)) return keep
  let old: string | null
  try {
    old = new URL(m.unsubscribe_url).searchParams.get('t')
  } catch {
    return keep
  }
  if (!old) return keep
  const fresh = stopToken(stopSecret, m.teammate_id, m.stop_what as StopWhat, new Date(since), now)
  const was = encodeURIComponent(old)
  const now_ = encodeURIComponent(fresh)
  return {
    to: m.email,
    subject: m.subject,
    text: m.body_text.split(was).join(now_),
    html: m.body_html.split(was).join(now_),
    unsubscribeUrl: m.unsubscribe_url.split(was).join(now_),
  }
}

async function heldByLimit(db: Db, status: Extract<MailStatus, { status: 'configured' }>, dayStart: string): Promise<number> {
  if (status.dailyLimit === null) return 0
  const [{ used }] = [
    ...(await db.execute<{ used: number }>(sql`
      SELECT COUNT(*)::int AS used FROM alert_mail_outbox
       WHERE sent_at >= ${dayStart}::timestamptz
          OR (sent_at IS NULL AND failed_at IS NULL AND claimed_until IS NOT NULL AND claimed_until > now())`)),
  ] as [{ used: number }]
  if (used < status.dailyLimit) return 0
  const [{ waiting }] = [
    ...(await db.execute<{ waiting: number }>(sql`
      SELECT COUNT(*)::int AS waiting FROM alert_mail_outbox
       WHERE sent_at IS NULL AND failed_at IS NULL AND (claimed_until IS NULL OR claimed_until < now())
         AND (retry_after IS NULL OR retry_after < now())`)),
  ] as [{ waiting: number }]
  return waiting
}

const NOT_VERIFIABLE = 'not sent: the summary records no items, so its access cannot be checked'
const NOT_ENTITLED = 'not sent: the person no longer has access to this (their role or region changed since it was queued)'

interface QueuedMail {
  mail: 'at-once' | 'summary'
  stop_what: string
  role: string
  teammate_id: string
  alert_condition_id: string | null
  summary_things: string[] | null
}

// why(security): the queue records who and why but not the role it was queued under, so send time re-runs the queue-time visibility checks for the person's current role and region.
async function stillEntitled(db: Db, m: QueuedMail): Promise<string | null> {
  if (m.mail === 'summary' && !(m.summary_things ?? []).length) return NOT_VERIFIABLE
  return (await entitled(db, m)) ? null : NOT_ENTITLED
}

async function entitled(db: Db, m: QueuedMail): Promise<boolean> {
  if (m.mail === 'at-once') {
    const choice = atOnceChoicesFor(m.role).find((c) => c.key === m.stop_what)
    if (!choice || !m.alert_condition_id) return false
    return db.transaction(async (tx) => {
      await tx.execute(sql`SELECT set_config('app.user_teammate_id', ${m.teammate_id}, true)`)
      for (const menu of choice.menus) {
        if ((await listForViewer(tx, menu)).some((l) => l.conditionId === m.alert_condition_id)) return true
      }
      return false
    })
  }
  const things = m.summary_things ?? []
  if (!things.length) return false
  return db.transaction(async (tx) => {
    await tx.execute(sql`SELECT set_config('app.user_teammate_id', ${m.teammate_id}, true)`)
    const visible = await visibleConditionIds(tx, things)
    return things.every((id) => visible.has(id))
  })
}

async function sendQueue(db: Db, status: Extract<MailStatus, { status: 'configured' }>, now: Date): Promise<SendOutcome> {
  let sent = 0
  let failed = 0
  let setAside = 0
  let asideInARow = 0
  let checkFault: unknown
  const dayStart = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate())).toISOString()
  const expired = [
    ...(await db.execute(sql`
      UPDATE alert_mail_outbox
         SET failed_at = now(), last_error = ${`not sent: waited more than ${MAX_WAIT} (the mail route kept refusing)`}
       WHERE sent_at IS NULL AND failed_at IS NULL AND created_at < now() - ${MAX_WAIT}::interval
         AND (claimed_until IS NULL OR claimed_until < now())
      RETURNING id`)),
  ].length
  for (;;) {
    const claim = await db.transaction(async (tx) => {
      await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtextextended('alert-mail:daily-limit', 0))`)
      let take = SEND_BATCH
      if (status.dailyLimit !== null) {
        const [{ used }] = [
          ...(await tx.execute<{ used: number }>(sql`
            SELECT COUNT(*)::int AS used FROM alert_mail_outbox
             WHERE sent_at >= ${dayStart}::timestamptz
                OR (sent_at IS NULL AND failed_at IS NULL AND claimed_until IS NOT NULL AND claimed_until > now())`)),
        ] as [{ used: number }]
        take = Math.min(SEND_BATCH, Math.max(0, status.dailyLimit - used))
        if (take === 0) return { rows: [], take }
      }
      const rows = [
        ...(await tx.execute<{
          id: string; mail: 'at-once' | 'summary'; email: string; subject: string; body_text: string; body_html: string
          unsubscribe_url: string; stop_what: string; attempts: number; still_wanted: boolean; summary_things: string[] | null
          teammate_id: string; role: string; alert_condition_id: string | null; lease: string; summary_since: string | null; at_once_since: Record<string, string> | null
        }>(sql`
        WITH claimed AS (
          UPDATE alert_mail_outbox o SET claimed_until = now() + make_interval(mins => ${LEASE_MINUTES})
           WHERE o.id IN (SELECT id FROM alert_mail_outbox
                           WHERE sent_at IS NULL AND failed_at IS NULL
                             AND (claimed_until IS NULL OR claimed_until < now())
                             AND (retry_after IS NULL OR retry_after < now())
                           ORDER BY created_at LIMIT ${take} FOR UPDATE SKIP LOCKED)
          RETURNING o.*
        )
        SELECT c.id::text AS id, c.mail, t.email, c.subject, c.body_text, c.body_html, c.unsubscribe_url, c.attempts,
               c.stop_what,
               c.claimed_until::text AS lease,
               c.summary_things, c.teammate_id::text AS teammate_id, t.role, c.alert_condition_id::text AS alert_condition_id,
               p.summary_since::text AS summary_since, p.at_once_since AS at_once_since,
               (t.is_active AND t.signed_in_at IS NOT NULL AND COALESCE(
                  CASE WHEN c.mail = 'summary' THEN p.summary <> 'off'
                       ELSE c.stop_what = ANY (p.at_once)
                            AND c.alert_condition_id IN (SELECT alert_conditions_open(ARRAY[c.alert_condition_id])) END,
                  false)) AS still_wanted
          FROM claimed c
          JOIN teammate t ON t.id = c.teammate_id
          LEFT JOIN alert_mail_preference p ON p.teammate_id = c.teammate_id
         ORDER BY c.created_at, c.id`)),
      ]
      return { rows, take }
    })
    const batch = claim.rows
    if (!batch.length) break
    for (const [i, m] of batch.entries()) {
      if (!m.still_wanted) {
        await db.execute(sql`
          UPDATE alert_mail_outbox SET failed_at = now(), last_error = 'not sent: no longer wanted (stopped, closed or dealt with)'
           WHERE id = ${m.id}::uuid`)
        continue
      }
      let refusal: string | null
      try {
        refusal = await stillEntitled(db, m)
      } catch (e) {
        // why(invariant): a check that breaks is not the mail's fault, so it keeps its tries and waits an hour; when it breaks for one after another, or nothing went out, the run fails.
        checkFault ??= e
        await db.execute(sql`
          UPDATE alert_mail_outbox SET last_error = 'waiting: the access check did not finish', claimed_until = NULL, retry_after = now() + interval '1 hour'
           WHERE id = ${m.id}::uuid AND claimed_until = ${m.lease}::timestamptz`)
        setAside += 1
        if (++asideInARow >= ASIDE_IN_A_ROW_STOPS) throw e
        continue
      }
      try {
        if (refusal) {
          await db.execute(sql`
            UPDATE alert_mail_outbox SET failed_at = now(), last_error = ${refusal}
             WHERE id = ${m.id}::uuid`)
          failed += 1
          continue
        }
        const mail = resignStopLink(m, status.stopSecret, now)
        const id = await status.route.send(mail)
        await db.transaction(async (tx) => {
          await tx.execute(sql`UPDATE alert_mail_outbox SET sent_at = now(), message_id = ${id}, last_error = NULL WHERE id = ${m.id}::uuid`)
          if (m.mail === 'summary') {
            await tx.execute(sql`
              INSERT INTO alert_mail_summary (teammate_id, things, sent_at)
              VALUES (${m.teammate_id}::uuid, ${sql.param(m.summary_things ?? [])}::text[], now())
              ON CONFLICT (teammate_id) DO UPDATE SET things = EXCLUDED.things, sent_at = EXCLUDED.sent_at`)
          }
        })
        sent += 1
        asideInARow = 0
      } catch (e) {
        const msg = (e instanceof Error ? e.message : String(e)).slice(0, 300)
        const aside = setsTheMailAside(e) ? e : null
        if (aside) {
          // why(invariant): the mail keeps its tries and waits an hour, so the next run starts with somebody else's.
          await db.execute(sql`
            UPDATE alert_mail_outbox SET last_error = ${msg}, claimed_until = NULL, retry_after = now() + interval '1 hour'
             WHERE id = ${m.id}::uuid AND claimed_until = ${m.lease}::timestamptz`)
          setAside += 1
          asideInARow += 1
          if (asideInARow < ASIDE_IN_A_ROW_STOPS) continue
        }
        const stop = aside ?? (stopsTheRun(e) ? e : null)
        if (stop) {
          const back = batch.slice(aside ? i + 1 : i).map((r) => r.id)
          await db.execute(sql`
            UPDATE alert_mail_outbox SET last_error = ${msg}
             WHERE id = ${m.id}::uuid AND claimed_until = ${m.lease}::timestamptz`)
          const released = [
            ...(await db.execute(sql`
              UPDATE alert_mail_outbox SET claimed_until = NULL
               WHERE id = ANY (${sql.param(back)}::uuid[]) AND claimed_until = ${m.lease}::timestamptz
                 AND sent_at IS NULL AND failed_at IS NULL
              RETURNING id`)),
          ].length
          return { sent, failed, deferred: released, setAside, expired, heldByDailyLimit: await heldByLimit(db, status, dayStart), stoppedBy: { reason: stop.reason, detail: stop.detail, route: status.route.name } }
        }
        const attempts = m.attempts + 1
        const held = [...(await db.execute(sql`
          UPDATE alert_mail_outbox
             SET attempts = ${attempts}, last_error = ${msg}, claimed_until = NULL, retry_after = now() + interval '15 minutes',
                 failed_at = CASE WHEN ${attempts} >= ${MAX_ATTEMPTS} THEN now() END
           WHERE id = ${m.id}::uuid AND claimed_until = ${m.lease}::timestamptz
          RETURNING id`))]
        if (attempts >= MAX_ATTEMPTS && held.length) failed += 1
      }
    }
    if (batch.length < claim.take) break
  }
  if (checkFault !== undefined && sent === 0) throw checkFault
  return { sent, failed, deferred: 0, setAside, expired, heldByDailyLimit: await heldByLimit(db, status, dayStart) }
}

export async function runAlertMail(db: Db, opts: { now?: Date; status?: MailStatus } = {}): Promise<AlertMailResult> {
  const now = opts.now ?? new Date()
  const upkeep = { noticesExpired: await expireNotices(db, now), sweptOld: await sweepOldAlerts(db, now) }
  const status = opts.status ?? (await resolveMailStatus(db))
  const empty = { people: 0, queuedAtOnce: 0, queuedSummaries: 0, sent: 0, failed: 0, heldByCap: 0, heldByDailyLimit: 0, deferred: 0, setAside: 0, peopleSkipped: 0, expired: 0, ...upkeep }
  if (status.status !== 'configured') {
    return { mail: status.status, ...(status.status === 'incomplete' ? { missing: status.missing } : {}), ...empty }
  }
  const ps = await people(db)
  let queuedAtOnce = 0
  let queuedSummaries = 0
  let heldByCap = 0
  let peopleSkipped = 0
  let firstError: unknown
  for (const p of ps) {
    try {
      const r = await queueFor(db, p, status, now)
      queuedAtOnce += r.atOnce
      queuedSummaries += r.summary
      heldByCap += r.held
    } catch (e) {
      peopleSkipped += 1
      firstError ??= e
      consola.warn(`[alert-mail] could not write the mail for teammate ${p.teammate_id}: ${describeError(e)}`)
    }
  }
  let out: SendOutcome
  try {
    out = await sendQueue(db, status, now)
  } finally {
    await status.route.close?.()
  }
  // why(invariant): one person's fault is skipped and counted; when nobody's mail could be written nothing else would show it, so the run fails, after what already waited is sent.
  if (peopleSkipped > 0 && peopleSkipped === ps.length)
    throw new Error(`no alert mail could be written for ${ps.length} people; ${out.sent} already waiting were sent, ${out.setAside} set aside`, { cause: firstError })
  return { mail: 'configured', people: ps.length, queuedAtOnce, queuedSummaries, heldByCap, peopleSkipped, ...out, ...upkeep }
}
