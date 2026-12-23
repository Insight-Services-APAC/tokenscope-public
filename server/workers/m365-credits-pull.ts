import { sql } from 'drizzle-orm'
import type { PostgresJsDatabase } from 'drizzle-orm/postgres-js'
import { PreviewSwitchedOffError } from '../db/preview-features'
import { assertM365RunStillValid, m365RunStart, M365TenantChangedError, type M365RunToken, type M365Tenant } from '../m365/run-guard'
import { clearCondition, reportCondition } from '../alerts/engine'
import { WORKER_GRAPH_RETRIES } from '../azure/directory'
import * as m365 from '../azure/m365-cost'
import { answeredState, daysToPull, M365_FAILURES_IN_A_ROW_STOP, expiredMissingDays, isSettled, missingState, rowsHash, type DayState, type HeldDay } from '../m365/days'
import { prepaidRunout, RUNOUT_ALERT_DAYS, runoutAlertKey } from '../m365/runout'

type Db = PostgresJsDatabase<Record<string, unknown>>

export const M365_PULL_BUDGET_MS = 150_000

export interface M365PullResult {
  skipped?: 'switch-off' | 'not-connected' | 'waiting-retry-after'
  days: { asked: number; written: number; unchanged: number; missing: number; failed: number }
  funding: 'ok' | 'unchanged' | M365ReadProblem | 'not-read'
  balance: 'ok' | 'already-taken' | M365ReadProblem | 'not-read'
  stoppedBy?: 'throttled' | 'deadline' | 'failures in a row'
}
type M365ReadProblem = 'missing' | 'denied' | 'throttled' | 'failed' | 'schema'

export interface M365PullOptions {
  now?: () => number
  budgetMs?: number
}

const utcDay = (ms: number) => new Date(ms).toISOString().slice(0, 10)
const utcMonth = (day: string) => day.slice(0, 7)

class Throttled extends Error {}

export async function runM365CreditsPull(db: Db, opts: M365PullOptions = {}): Promise<M365PullResult> {
  const now = opts.now ?? Date.now
  const result: M365PullResult = { days: { asked: 0, written: 0, unchanged: 0, missing: 0, failed: 0 }, funding: 'not-read', balance: 'not-read' }
  const start = await m365RunStart(db)
  if ('skipped' in start) return { ...result, skipped: start.skipped }
  const { token, tenant } = start

  const [wait] = [
    ...(await db.execute<{ until: string }>(sql`
      SELECT max(retry_after)::text AS until FROM m365_read_status WHERE retry_after > now()`)),
  ]
  if (wait?.until) return { ...result, skipped: 'waiting-retry-after' }

  const deadline = now() + (opts.budgetMs ?? M365_PULL_BUDGET_MS)
  const call = { retries: WORKER_GRAPH_RETRIES, deadline }
  const today = utcDay(now())

  try {
    await pullDays(db, token, call, today, now, deadline, tenant, result)
    if (now() < deadline) result.funding = await pullFunding(db, token, call, today)
    if (now() < deadline) result.balance = await pullBalance(db, token, call, today)
    else result.stoppedBy = 'deadline'
    await evaluateAlerts(db, token, today)
  } catch (e) {
    if (e instanceof Throttled) result.stoppedBy = 'throttled'
    else if (e instanceof PreviewSwitchedOffError) return { ...result, skipped: 'switch-off' }
    else if (e instanceof M365TenantChangedError) return { ...result, skipped: 'not-connected' }
    else throw e
  }
  return result
}

async function pullDays(
  db: Db,
  token: M365RunToken,
  call: { retries: number; deadline: number },
  today: string,
  now: () => number,
  deadline: number,
  tenant: M365Tenant,
  result: M365PullResult,
): Promise<void> {
  const heldRows = [
    ...(await db.execute<{ day: string; state: DayState; first_missing_at: string | null; pull_hash: string | null; agree_count: number }>(sql`
      SELECT day::text AS day, state, first_missing_at::text AS first_missing_at, pull_hash, agree_count FROM m365_service_day`)),
  ]
  const held = new Map<string, HeldDay & { pullHash: string | null; agreeCount: number }>(
    heldRows.map((r) => [r.day, { day: r.day, state: r.state, firstMissingAt: r.first_missing_at, pullHash: r.pull_hash, agreeCount: Number(r.agree_count) }]),
  )
  const expired = expiredMissingDays([...held.values()], now())
  if (expired.length > 0) {
    await db.transaction(async (tx) => {
      await assertM365RunStillValid(tx, token)
      await tx.execute(sql`
        UPDATE m365_service_day SET state = 'unavailable'
         WHERE state = 'missing' AND day IN (SELECT jsonb_array_elements_text(${JSON.stringify(expired)}::jsonb)::date)`)
    })
    for (const day of expired) held.set(day, { ...held.get(day)!, state: 'unavailable' })
  }
  const backfill = tenant.backfill_from && tenant.backfill_to ? { from: tenant.backfill_from, to: tenant.backfill_to } : null
  const days = daysToPull(today, [...held.values()], now(), backfill)

  let failedInARow = 0
  let failure: string | null = null
  for (const day of days) {
    if (now() >= deadline) {
      result.stoppedBy = 'deadline'
      break
    }
    result.days.asked++
    const out = await m365.serviceUsage(day, call)
    if (out.kind === 'throttled') {
      await markThrottled(db, token, 'service', now() + out.retryAfterMs)
      throw new Throttled()
    }
    if (out.kind === 'schema') {
      await readChanged(db, token, 'service', out.detail)
      return
    }
    if (out.kind === 'denied') {
      await readStatus(db, token, 'service', { permission: 'missing', error: `HTTP ${out.status}` })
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
            INSERT INTO m365_service_day (day, state, first_missing_at, last_attempt_at, pulled_at)
            VALUES (${day}::date, ${m.state}, ${m.firstMissingAt}::timestamptz, now(), now())
            ON CONFLICT (day) DO UPDATE SET state = EXCLUDED.state, first_missing_at = EXCLUDED.first_missing_at,
                                            last_attempt_at = now()`)
        } else {
          await tx.execute(sql`UPDATE m365_service_day SET last_attempt_at = now() WHERE day = ${day}::date`)
        }
      })
      continue
    }
    const stray = out.rows.find((r) => r.usageDate !== day)
    if (stray) {
      await readChanged(db, token, 'service', `asked for ${day}, a row is for ${stray.usageDate}`)
      return
    }
    const rows = out.rows
    const hash = rowsHash(rows)
    const next = answeredState(day, today, hash, h ? { pullHash: h.pullHash, agreeCount: h.agreeCount } : null)
    const changed = !h || h.pullHash !== hash
    await db.transaction(async (tx) => {
      await assertM365RunStillValid(tx, token)
      await tx.execute(sql`
        INSERT INTO m365_service_day (day, state, pull_hash, agree_count, first_missing_at, last_attempt_at, pulled_at, dup_rows_dropped)
        VALUES (${day}::date, ${next.state}, ${hash}, ${next.agreeCount}, NULL, now(), now(), ${out.duplicates})
        ON CONFLICT (day) DO UPDATE SET state = EXCLUDED.state, pull_hash = EXCLUDED.pull_hash, agree_count = EXCLUDED.agree_count,
                                        first_missing_at = NULL, last_attempt_at = now(), dup_rows_dropped = EXCLUDED.dup_rows_dropped,
                                        pulled_at = CASE WHEN m365_service_day.pull_hash IS DISTINCT FROM EXCLUDED.pull_hash
                                                         THEN now() ELSE m365_service_day.pulled_at END`)
      if (changed) {
        await tx.execute(sql`DELETE FROM m365_service_usage WHERE day = ${day}::date`)
        for (const r of rows) {
          await tx.execute(sql`
            INSERT INTO m365_service_usage (day, service_id, credits) VALUES (${day}::date, ${r.serviceId}, ${r.consumedQuantity})`)
        }
      }
    })
    if (changed) result.days.written++
    else result.days.unchanged++
    held.set(day, { day, state: next.state, firstMissingAt: null, pullHash: hash, agreeCount: next.agreeCount })
  }
  // why(invariant): the read's status keeps the day that failed, so an admin sees it although the other days arrived. A run that stopped part-way counts as good for the days it got, or a first pull would hide what it saved.
  if (days.length === 0 || result.days.asked > result.days.failed) await readGood(db, token, 'service')
  if (failure) await readStatus(db, token, 'service', { permission: 'error', error: failure })
  if (tenant.backfill_from && tenant.backfill_to) {
    const pending = daysToPull(today, [...held.values()], now(), { from: tenant.backfill_from, to: tenant.backfill_to }).filter(
      (d) => d >= tenant.backfill_from! && d <= tenant.backfill_to! && !held.has(d),
    )
    if (pending.length === 0) {
      await db.transaction(async (tx) => {
        await assertM365RunStillValid(tx, token)
        await tx.execute(sql`UPDATE m365_tenant SET backfill_from = NULL, backfill_to = NULL WHERE tenant_id = ${tenant.tenant_id}`)
      })
    }
  }
}

async function pullFunding(db: Db, token: M365RunToken, call: { retries: number; deadline: number }, today: string): Promise<M365PullResult['funding']> {
  const months = [utcMonth(today), utcMonth(lastMonthDay(today))]
  let wrote = false
  for (const month of months) {
    const out = await m365.funding(month, call)
    if (out.kind === 'throttled') {
      await markThrottled(db, token, 'funding', Date.now() + out.retryAfterMs)
      throw new Throttled()
    }
    if (out.kind === 'schema') {
      await readChanged(db, token, 'funding', out.detail)
      return 'schema'
    }
    if (out.kind === 'denied') {
      await readStatus(db, token, 'funding', { permission: 'missing', error: `HTTP ${out.status}` })
      return 'denied'
    }
    if (out.kind === 'failed') {
      await readStatus(db, token, 'funding', { permission: 'error', error: out.detail })
      return 'failed'
    }
    if (out.kind === 'missing') continue
    const stray = out.rows.find((r) => r.month !== month)
    if (stray) {
      await readChanged(db, token, 'funding', `asked for ${month}, a row is for ${stray.month}`)
      return 'schema'
    }
    const rows = out.rows
    await db.transaction(async (tx) => {
      await assertM365RunStillValid(tx, token)
      const before = [
        ...(await tx.execute<{ funding_class: string; credits: string }>(sql`
          SELECT funding_class, credits::text AS credits FROM m365_funding_month WHERE month = ${`${month}-01`}::date`)),
      ]
      const same =
        before.length === rows.length &&
        rows.every((r) => before.some((b) => b.funding_class === r.fundingClass && Number(b.credits) === r.consumedQuantity))
      if (!same) {
        wrote = true
        await tx.execute(sql`DELETE FROM m365_funding_month WHERE month = ${`${month}-01`}::date`)
        for (const r of rows) {
          await tx.execute(sql`
            INSERT INTO m365_funding_month (month, funding_class, credits) VALUES (${`${month}-01`}::date, ${r.fundingClass}, ${r.consumedQuantity})`)
        }
      }
    })
  }
  await readGood(db, token, 'funding')
  return wrote ? 'ok' : 'unchanged'
}

async function pullBalance(db: Db, token: M365RunToken, call: { retries: number; deadline: number }, today: string): Promise<M365PullResult['balance']> {
  const [taken] = [...(await db.execute<{ n: number }>(sql`SELECT count(*)::int AS n FROM m365_balance_snapshot WHERE snapshot_day = ${today}::date`))]
  if (Number(taken?.n ?? 0) > 0) return 'already-taken'
  const out = await m365.balance(call)
  if (out.kind === 'throttled') {
    await markThrottled(db, token, 'balance', Date.now() + out.retryAfterMs)
    throw new Throttled()
  }
  if (out.kind === 'schema') {
    await readChanged(db, token, 'balance', out.detail)
    return 'schema'
  }
  if (out.kind === 'denied') {
    await readStatus(db, token, 'balance', { permission: 'missing', error: `HTTP ${out.status}` })
    return 'denied'
  }
  if (out.kind === 'failed') {
    await readStatus(db, token, 'balance', { permission: 'error', error: out.detail })
    return 'failed'
  }
  if (out.kind === 'missing') return 'missing'
  await db.transaction(async (tx) => {
    await assertM365RunStillValid(tx, token)
    for (const r of out.rows) {
      await tx.execute(sql`
        INSERT INTO m365_balance_snapshot (snapshot_day, billing_method, purchased, consumed, remaining)
        VALUES (${today}::date, ${r.billingMethod}, ${r.purchasedQuantity ?? null}, ${r.consumedQuantity ?? null}, ${r.remainingQuantity ?? null})
        ON CONFLICT (snapshot_day, billing_method) DO NOTHING`)
    }
  })
  await readGood(db, token, 'balance')
  return 'ok'
}

function lastMonthDay(today: string): string {
  const d = new Date(`${today.slice(0, 7)}-01T00:00:00Z`)
  d.setUTCDate(0)
  return d.toISOString().slice(0, 10)
}

export async function readRunoutInputs(db: Db, today: string) {
  const [dayRows, fundingRows, balRows] = await Promise.all([
    db.execute<{ day: string; credits: string }>(sql`
      SELECT d.day::text AS day, coalesce(sum(u.credits), 0)::text AS credits
        FROM m365_service_day d LEFT JOIN m365_service_usage u ON u.day = d.day
       WHERE d.state IN ('provisional', 'complete')
       GROUP BY d.day ORDER BY d.day DESC LIMIT 40`),
    db.execute<{ funding_class: string; credits: string }>(sql`
      SELECT funding_class, credits::text AS credits FROM m365_funding_month WHERE month = ${`${utcMonth(today)}-01`}::date`),
    db.execute<{ remaining: string | null; snapshot_day: string }>(sql`
      SELECT remaining::text AS remaining, snapshot_day::text AS snapshot_day FROM m365_balance_snapshot
       WHERE billing_method = 'prepaid' ORDER BY snapshot_day DESC LIMIT 1`),
  ])
  const days = [...dayRows]
    .filter((r) => isSettled(r.day, today))
    .map((r) => ({ day: r.day, credits: Number(r.credits) }))
  const funding = Object.fromEntries([...fundingRows].map((r) => [r.funding_class, Number(r.credits)]))
  const [bal] = [...balRows]
  return { settledDays: days, funding, prepaidRemaining: bal?.remaining == null ? null : Number(bal.remaining), balanceDay: bal?.snapshot_day ?? null }
}

export async function evaluateAlerts(db: Db, token: M365RunToken, today: string): Promise<void> {
  const inputs = await readRunoutInputs(db, today)
  const month = utcMonth(today)
  await db.transaction(async (tx) => {
    await assertM365RunStillValid(tx, token)
    const overage = inputs.funding.overage ?? 0
    const open = [
      ...(await tx.execute<{ subject_key: string }>(sql`
        SELECT subject_key FROM alert_condition WHERE kind = 'm365-overage' AND cleared_at IS NULL`)),
    ]
    for (const o of open) if (o.subject_key !== `m365-overage:${month}` || overage <= 0) await clearCondition(tx, 'm365-overage', o.subject_key)
    if (overage > 0) {
      await reportCondition(tx, 'm365-overage', { key: `m365-overage:${month}` }, {
        line: `Microsoft 365 Copilot credits went into paid overage in ${month} (seen on ${today}): ${Math.round(overage).toLocaleString('en-US')} credits so far`,
        href: '/reporting?scope=finance',
        month,
        detectedOn: today,
        credits: overage,
      })
    }
    const r = prepaidRunout(inputs)
    // why(invariant): the single-threshold item of the first release was keyed without a suffix; close it so the two thresholds own the condition.
    await clearCondition(tx, 'm365-prepaid-runout', 'm365-prepaid-runout')
    for (const threshold of RUNOUT_ALERT_DAYS) {
      const key = runoutAlertKey(threshold)
      if (r.kind !== 'projection') continue
      if (r.days <= threshold) {
        const days = Math.max(0, Math.floor(r.days))
        await reportCondition(tx, 'm365-prepaid-runout', { key }, {
          line: `Prepaid Microsoft 365 Copilot credits run out in about ${days} day${days === 1 ? '' : 's'}, by TokenScope's projection (warning at ${threshold} days)`,
          href: '/reporting?scope=finance',
          days,
          threshold,
          remaining: r.remaining,
          dailyBurn: r.dailyBurn,
        })
      } else {
        await clearCondition(tx, 'm365-prepaid-runout', key)
      }
    }
  })
}

export async function markThrottled(db: Db, token: M365RunToken, read: m365.M365Read, untilMs: number): Promise<void> {
  await db.transaction(async (tx) => {
    await assertM365RunStillValid(tx, token)
    await tx.execute(sql`
      INSERT INTO m365_read_status (read, retry_after, checked_at) VALUES (${read}, ${new Date(untilMs).toISOString()}::timestamptz, now())
      ON CONFLICT (read) DO UPDATE SET retry_after = EXCLUDED.retry_after, checked_at = now()`)
  })
}

export async function readChanged(db: Db, token: M365RunToken, read: m365.M365Read, detail: string): Promise<void> {
  await db.transaction(async (tx) => {
    await assertM365RunStillValid(tx, token)
    await tx.execute(sql`
      INSERT INTO m365_read_status (read, permission, schema_failed_at, schema_detail, checked_at)
      VALUES (${read}, 'granted', now(), ${detail}, now())
      ON CONFLICT (read) DO UPDATE SET schema_failed_at = now(), schema_detail = EXCLUDED.schema_detail, checked_at = now()`)
    await reportCondition(tx, 'm365-report-changed', { key: `m365-read:${read}` }, {
      line: `Microsoft's ${READ_LABEL[read]} changed shape; TokenScope kept the last good figures and stopped reading it`,
      href: '/admin/diagnostics',
      read,
      detail,
    })
  })
}

export async function readGood(db: Db, token: M365RunToken, read: m365.M365Read): Promise<void> {
  await db.transaction(async (tx) => {
    await assertM365RunStillValid(tx, token)
    await tx.execute(sql`
      INSERT INTO m365_read_status (read, permission, last_good_at, checked_at) VALUES (${read}, 'granted', now(), now())
      ON CONFLICT (read) DO UPDATE SET permission = 'granted', last_good_at = now(), checked_at = now(),
                                       schema_failed_at = NULL, schema_detail = NULL, last_error = NULL, retry_after = NULL`)
    await clearCondition(tx, 'm365-report-changed', `m365-read:${read}`)
  })
}

export async function readStatus(db: Db, token: M365RunToken, read: m365.M365Read, s: { permission: 'missing' | 'error'; error: string }): Promise<void> {
  await db.transaction(async (tx) => {
    await assertM365RunStillValid(tx, token)
    await tx.execute(sql`
      INSERT INTO m365_read_status (read, permission, last_error, checked_at) VALUES (${read}, ${s.permission}, ${s.error}, now())
      ON CONFLICT (read) DO UPDATE SET permission = EXCLUDED.permission, last_error = EXCLUDED.last_error, checked_at = now()`)
  })
}

export const READ_LABEL: Record<m365.M365Read, string> = {
  service: 'credits-per-service report',
  funding: 'funding report',
  balance: 'credit balance',
  seat_report: 'Copilot usage report',
  people: 'per-person usage report',
  sessions: 'per-person session report',
  person_balance: 'per-person balance',
  policies: 'spending policies',
  policy_groups: 'spending policy groups',
}
