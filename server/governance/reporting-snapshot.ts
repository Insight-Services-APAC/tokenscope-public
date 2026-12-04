import { sql } from 'drizzle-orm'
import type { PostgresJsDatabase } from 'drizzle-orm/postgres-js'
import { advisoryXactLock } from '../db/advisory-lock'
import { withStatementLimit, ADMIN_INLINE_STATEMENT_LIMIT_MS } from '../db/statement-limit'
import { recordAuditEvent } from '../db/audit'
import type * as schema from '../../drizzle/schema'
import { liveOf } from '../usage/m365-lane'

type Tx = PostgresJsDatabase<typeof schema>

export type ReportingBasis = 'person-placed' | 'project-homed'

export const SNAPSHOT_VERSION = 2

function monthTotalsSql(periodMonth: string) {
  return sql`
    SELECT
      COALESCE((SELECT SUM(u.cost_usd) FROM ${liveOf('v_complete_usage')} u
                 WHERE u.ts_event >= ${periodMonth}::date
                   AND u.ts_event <  (${periodMonth}::date + interval '1 month')), 0)::text AS attributed,
      COALESCE((SELECT SUM(c.charge_usd) FROM v_finance_chargeback_month c
                 WHERE c.period_month = ${periodMonth}::date
                   AND (c.tool <> 'copilot-unclassified' OR c.tool IS NULL)), 0)::text AS chargeable,
      COALESCE((SELECT SUM(a.cost_usd) FROM actual_spend a
                 WHERE a.date >= ${periodMonth}::date
                   AND a.date < (${periodMonth}::date + interval '1 month')
                   AND a.chargeback_exempt), 0)::text AS exempt`
}

// why(invariant): pulled_at is when a bill row last reached TokenScope, the one receipt time both provider bill tables keep; this is a fact about the recorded month (did bill data land after it?), not a figure, so it reads the raw bill tables here beside the record rather than on the reporting path.
export async function billLandedSinceRecord(
  db: Pick<PostgresJsDatabase<Record<string, unknown>>, 'execute'>,
  monthStart: string,
): Promise<string | null> {
  const [landed] = [
    ...(await db.execute<{ landed_at: string | null }>(sql`
      SELECT to_char(GREATEST(
               (SELECT MAX(a.pulled_at) FROM actual_spend a
                 WHERE a.date >= ${monthStart}::date AND a.date < (${monthStart}::date + interval '1 month')
                   AND a.pulled_at > s.closed_at),
               (SELECT MAX(p.pulled_at) FROM copilot_pool_bill p
                 WHERE p.month = ${monthStart}::date AND p.pulled_at > s.closed_at)
             ) AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"') AS landed_at
        FROM reporting_snapshot s WHERE s.period_month = ${monthStart}::date`)),
  ]
  return landed?.landed_at ?? null
}

export interface ReportingSnapshotRow {
  periodMonth: string
  closedAt: string
  closedBy: string | null
  basis: ReportingBasis
  snapshotVersion: number
  attributedUsd: number
  chargeableUsd: number
  exemptUsd: number
}

export class ReportingSnapshotError extends Error {
  constructor(
    message: string,
    readonly code: 'already-closed',
  ) {
    super(message)
    this.name = 'ReportingSnapshotError'
  }
}

function normalisePeriodMonth(periodMonth: string): string {
  const m = /^(\d{4})-(\d{2})(?:-01)?$/.exec(periodMonth)
  if (!m) {
    throw new Error(`reporting-snapshot: period must be YYYY-MM or YYYY-MM-01, got '${periodMonth}'`)
  }
  return `${m[1]}-${m[2]}-01`
}

export async function getReportingSnapshot(
  db: Pick<Tx, 'execute'>,
  periodMonth: string,
): Promise<ReportingSnapshotRow | null> {
  const pm = normalisePeriodMonth(periodMonth)
  const rows = await db.execute<{
    period_month: string
    closed_at: string
    closed_by: string | null
    basis: ReportingBasis
    snapshot_version: number
    attributed_usd: string
    chargeable_usd: string
    exempt_usd: string
  }>(sql`
    SELECT period_month::text AS period_month, closed_at::text AS closed_at,
           closed_by::text AS closed_by, basis, snapshot_version,
           attributed_usd::text, chargeable_usd::text, exempt_usd::text
      FROM reporting_snapshot WHERE period_month = ${pm}::date`)
  const r = [...rows][0]
  if (!r) return null
  return {
    periodMonth: r.period_month,
    closedAt: r.closed_at,
    closedBy: r.closed_by,
    basis: r.basis,
    snapshotVersion: Number(r.snapshot_version),
    attributedUsd: Number(r.attributed_usd),
    chargeableUsd: Number(r.chargeable_usd),
    exemptUsd: Number(r.exempt_usd),
  }
}

export interface CloseReportingSnapshotResult {
  snapshot: ReportingSnapshotRow
}

// why(perf): the month total uses the admin-inline statement limit; the request pool's 30s default would fail a whole-estate read.
async function readMonthTotals(
  db: Pick<Tx, 'execute'>,
  pm: string,
): Promise<{ attributed: string; chargeable: string; exempt: string } | undefined> {
  return withStatementLimit(db, ADMIN_INLINE_STATEMENT_LIMIT_MS, async () => {
    const [row] = [...(await db.execute<{ attributed: string; chargeable: string; exempt: string }>(monthTotalsSql(pm)))]
    return row
  })
}

export async function closeReportingSnapshot(
  tx: Tx,
  args: {
    periodMonth: string
    actorTeammateId: string
    basis?: ReportingBasis
    ipAddress?: string | null
    userAgent?: string | null
  },
): Promise<CloseReportingSnapshotResult> {
  const pm = normalisePeriodMonth(args.periodMonth)
  await tx.execute(advisoryXactLock('reportingSnapshot', pm))

  const existing = [
    ...(await tx.execute<{ period_month: string }>(sql`
      SELECT period_month::text AS period_month FROM reporting_snapshot
       WHERE period_month = ${pm}::date FOR UPDATE`)),
  ][0]
  if (existing) {
    throw new ReportingSnapshotError(`reporting snapshot for ${pm} already exists`, 'already-closed')
  }

  const basis: ReportingBasis = args.basis ?? 'project-homed'

  // why(invariant): the header totals and the per-unit charges are written by one statement, so both read one snapshot: a bill poll committing mid-close (pollers do not take this lock) lands in both or neither. The per-unit rows come from the view Finance reads, so the record and the live figures share a source.
  await withStatementLimit(tx, ADMIN_INLINE_STATEMENT_LIMIT_MS, async () => {
    await tx.execute(sql`
      WITH totals AS (${monthTotalsSql(pm)}),
      header AS (
        INSERT INTO reporting_snapshot
          (period_month, closed_at, closed_by, basis, snapshot_version,
           attributed_usd, chargeable_usd, exempt_usd, units_recorded)
        SELECT ${pm}::date, now(), ${args.actorTeammateId}::uuid, ${basis}, ${SNAPSHOT_VERSION},
               t.attributed::numeric, t.chargeable::numeric, t.exempt::numeric, true
          FROM totals t
        RETURNING period_month
      )
      INSERT INTO reporting_snapshot_charge (period_month, cost_owning_unit_id, region_id, tool, charge_usd)
      SELECT h.period_month, c.cost_owning_unit_id, c.region_id, c.tool, SUM(c.charge_usd)
        FROM header h
        JOIN v_finance_chargeback_month c ON c.period_month = h.period_month
       GROUP BY h.period_month, c.cost_owning_unit_id, c.region_id, c.tool`)
  })

  const snapshot = await getReportingSnapshot(tx, pm)

  await recordAuditEvent(tx, {
    eventType: 'reporting-snapshot-closed',
    actorTeammateId: args.actorTeammateId,
    subjectKind: 'reporting-snapshot',
    subjectId: null,
    payload: {
      period_month: pm,
      basis,
      snapshot_version: SNAPSHOT_VERSION,
      attributed_usd: snapshot?.attributedUsd ?? 0,
      chargeable_usd: snapshot?.chargeableUsd ?? 0,
      exempt_usd: snapshot?.exemptUsd ?? 0,
    },
    ipAddress: args.ipAddress ?? null,
    userAgent: args.userAgent ?? null,
  })

  return { snapshot: snapshot! }
}

export interface ReportingSnapshotDelta {
  periodMonth: string
  closedAt: string
  basis: ReportingBasis
  chargeableUnchanged: boolean
  attributedMoved: boolean
  incomparableReason: 'basis-changed' | 'version-changed' | null
  snapshotVersion: number
  snapshot: { attributedUsd: number; chargeableUsd: number; exemptUsd: number }
  current: { attributedUsd: number; chargeableUsd: number; exemptUsd: number }
  deltaUsd: { attributed: number; chargeable: number; exempt: number } | null
}

export async function reportingSnapshotDelta(
  db: Pick<Tx, 'execute'>,
  periodMonth: string,
  opts: { currentBasis?: ReportingBasis } = {},
): Promise<ReportingSnapshotDelta | null> {
  const pm = normalisePeriodMonth(periodMonth)
  const snap = await getReportingSnapshot(db, pm)
  if (!snap) return null

  const now = await readMonthTotals(db, pm)
  const current = {
    attributedUsd: Number(now?.attributed ?? 0),
    chargeableUsd: Number(now?.chargeable ?? 0),
    exemptUsd: Number(now?.exempt ?? 0),
  }
  const snapshot = {
    attributedUsd: snap.attributedUsd,
    chargeableUsd: snap.chargeableUsd,
    exemptUsd: snap.exemptUsd,
  }

  const currentBasis = opts.currentBasis ?? snap.basis
  const incomparableReason: ReportingSnapshotDelta['incomparableReason'] =
    snap.snapshotVersion !== SNAPSHOT_VERSION
      ? 'version-changed'
      : currentBasis !== snap.basis
        ? 'basis-changed'
        : null

  const deltaUsd = incomparableReason
    ? null
    : {
        attributed: current.attributedUsd - snapshot.attributedUsd,
        chargeable: current.chargeableUsd - snapshot.chargeableUsd,
        exempt: current.exemptUsd - snapshot.exemptUsd,
      }

  return {
    periodMonth: pm,
    closedAt: snap.closedAt,
    basis: snap.basis,
    snapshotVersion: snap.snapshotVersion,
    chargeableUnchanged: deltaUsd
      ? Math.abs(deltaUsd.chargeable) < 0.005 && Math.abs(deltaUsd.exempt) < 0.005
      : false,
    attributedMoved: deltaUsd ? Math.abs(deltaUsd.attributed) >= 0.005 : false,
    incomparableReason,
    snapshot,
    current,
    deltaUsd,
  }
}
