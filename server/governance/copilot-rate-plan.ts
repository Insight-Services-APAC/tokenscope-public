import { sql } from 'drizzle-orm'
import type { PostgresJsDatabase } from 'drizzle-orm/postgres-js'
import type * as schema from '../../drizzle/schema'
import { recordAuditEvent } from '../db/audit'
import { translatePgConstraintError } from '../utils/pg-constraint-error'

type Db = PostgresJsDatabase<typeof schema>
type SqlRunner = Pick<Db, 'execute'>
type Tx = PostgresJsDatabase<Record<string, unknown>>

export interface ResolvedCopilotRatePlan {
  flatSeatPriceUsd: number | null
  includedAllowanceUsd: number | null
  source: 'rate-plan' | 'scalar-fallback'
  ratePlanId: string | null
}

function periodMonthTimestamp(periodMonth: string): string {
  const m = /^(\d{4})-(\d{2})(?:-01)?$/.exec(periodMonth)
  if (!m) throw new Error(`copilot-rate-plan: periodMonth must be YYYY-MM or YYYY-MM-01, got '${periodMonth}'`)
  return `${m[1]}-${m[2]}-01T00:00:00.000Z`
}

export async function resolveCopilotRatePlan(
  db: SqlRunner,
  args: { providerEnterpriseId: string; periodMonth: string },
): Promise<ResolvedCopilotRatePlan> {
  const ts = periodMonthTimestamp(args.periodMonth)
  const rows = await db.execute<{
    id: string
    flat_seat_price_usd: string | null
    included_allowance_usd: string | null
  }>(sql`
    SELECT id::text AS id, flat_seat_price_usd::text AS flat_seat_price_usd,
           included_allowance_usd::text AS included_allowance_usd
    FROM copilot_rate_plan
    WHERE provider_enterprise_id = ${args.providerEnterpriseId}::uuid
      AND retired_at IS NULL
      AND effective @> ${ts}::timestamptz
    ORDER BY created_at DESC
    LIMIT 1
  `)
  const plan = rows[0]
  if (plan) {
    return {
      flatSeatPriceUsd: plan.flat_seat_price_usd != null ? Number(plan.flat_seat_price_usd) : null,
      includedAllowanceUsd: plan.included_allowance_usd != null ? Number(plan.included_allowance_usd) : null,
      source: 'rate-plan',
      ratePlanId: plan.id,
    }
  }

  const fallback = await db.execute<{
    flat_seat_price_usd: string | null
    included_allowance_usd: string | null
  }>(sql`
    SELECT flat_seat_price_usd::text AS flat_seat_price_usd, included_allowance_usd::text AS included_allowance_usd
    FROM provider_enterprise WHERE id = ${args.providerEnterpriseId}::uuid
  `)
  const f = fallback[0]
  return {
    flatSeatPriceUsd: f?.flat_seat_price_usd != null ? Number(f.flat_seat_price_usd) : null,
    includedAllowanceUsd: f?.included_allowance_usd != null ? Number(f.included_allowance_usd) : null,
    source: 'scalar-fallback',
    ratePlanId: null,
  }
}

export interface CopilotRatePlanRow {
  id: string
  providerEnterpriseId: string
  validFrom: string
  validTo: string | null
  flatSeatPriceUsd: number | null
  includedAllowanceUsd: number | null
  notes: string | null
  createdBy: string | null
  createdAt: string
  retiredAt: string | null
}

export interface ListedCopilotRatePlan extends CopilotRatePlanRow {
  status: CopilotRatePlanStatus
}

export type CopilotRatePlanStatus = 'in-effect' | 'starts-later' | 'ended' | 'never-billed' | 'retired'

interface RawPlanRow extends Record<string, unknown> {
  id: string
  provider_enterprise_id: string
  valid_from: string
  valid_to: string | null
  flat_seat_price_usd: string | null
  included_allowance_usd: string | null
  notes: string | null
  created_by: string | null
  created_at: string
  retired_at: string | null
}

function toRow(r: RawPlanRow): CopilotRatePlanRow {
  return {
    id: r.id,
    providerEnterpriseId: r.provider_enterprise_id,
    validFrom: r.valid_from,
    validTo: r.valid_to,
    flatSeatPriceUsd: r.flat_seat_price_usd != null ? Number(r.flat_seat_price_usd) : null,
    includedAllowanceUsd: r.included_allowance_usd != null ? Number(r.included_allowance_usd) : null,
    notes: r.notes,
    createdBy: r.created_by,
    createdAt: r.created_at,
    retiredAt: r.retired_at,
  }
}

export async function listCopilotRatePlans(
  db: SqlRunner,
  providerEnterpriseId: string,
  asOfMonth: string,
): Promise<ListedCopilotRatePlan[]> {
  const ts = periodMonthTimestamp(asOfMonth)
  const rows = await db.execute<RawPlanRow & { status: CopilotRatePlanStatus }>(sql`
    SELECT id::text AS id, provider_enterprise_id::text AS provider_enterprise_id,
           lower(effective)::text AS valid_from, upper(effective)::text AS valid_to,
           flat_seat_price_usd::text AS flat_seat_price_usd, included_allowance_usd::text AS included_allowance_usd,
           notes, created_by::text AS created_by, created_at::text AS created_at, retired_at::text AS retired_at,
           CASE
             WHEN retired_at IS NOT NULL THEN 'retired'
             WHEN effective @> ${ts}::timestamptz THEN 'in-effect'
             WHEN lower(effective) IS NOT NULL AND upper(effective) IS NOT NULL
              AND NOT (
                    effective @> first_first.ts
                    OR effective @> ((first_first.ts AT TIME ZONE 'UTC') + interval '1 month') AT TIME ZONE 'UTC'
                  )
             THEN 'never-billed'
             WHEN lower(effective) > ${ts}::timestamptz THEN 'starts-later'
             ELSE 'ended'
           END AS status
    FROM copilot_rate_plan
    CROSS JOIN LATERAL (
      SELECT CASE
               WHEN date_trunc('month', lower(effective) AT TIME ZONE 'UTC') AT TIME ZONE 'UTC' = lower(effective)
               THEN lower(effective)
               ELSE (date_trunc('month', lower(effective) AT TIME ZONE 'UTC') + interval '1 month') AT TIME ZONE 'UTC'
             END AS ts
    ) first_first
    WHERE provider_enterprise_id = ${providerEnterpriseId}::uuid
    ORDER BY lower(effective) DESC NULLS FIRST, created_at DESC
  `)
  return rows.map((r) => ({ ...toRow(r), status: r.status }))
}

export class CopilotRatePlanError extends Error {
  constructor(
    message: string,
    public readonly code: 'invalid-range',
  ) {
    super(message)
    this.name = 'CopilotRatePlanError'
  }
}

export interface CreateCopilotRatePlanArgs {
  providerEnterpriseId: string
  validFrom: string
  validTo?: string | null
  flatSeatPriceUsd?: number | null
  includedAllowanceUsd?: number | null
  notes?: string | null
  actorTeammateId: string
  ipAddress?: string | null
  userAgent?: string | null
}

export interface CreateCopilotRatePlanResult {
  plan: CopilotRatePlanRow
  truncatedPreviousPlanId: string | null
}

export async function createCopilotRatePlan(
  tx: Tx,
  args: CreateCopilotRatePlanArgs,
): Promise<CreateCopilotRatePlanResult> {
  if (args.validTo != null && new Date(args.validTo).getTime() <= new Date(args.validFrom).getTime()) {
    throw new CopilotRatePlanError('validTo must be after validFrom', 'invalid-range')
  }

  const openEnded = await tx.execute<{ id: string; valid_from: string }>(sql`
    SELECT id::text AS id, lower(effective)::text AS valid_from
    FROM copilot_rate_plan
    WHERE provider_enterprise_id = ${args.providerEnterpriseId}::uuid
      AND retired_at IS NULL
      AND upper(effective) IS NULL
      AND lower(effective) < ${args.validFrom}::timestamptz
    LIMIT 1
  `)
  let truncatedPreviousPlanId: string | null = null
  if (openEnded[0]) {
    await tx.execute(sql`
      UPDATE copilot_rate_plan
      SET effective = tstzrange(lower(effective), ${args.validFrom}::timestamptz)
      WHERE id = ${openEnded[0].id}::uuid
    `)
    truncatedPreviousPlanId = openEnded[0].id
  }

  let created: RawPlanRow | undefined
  try {
    const rows = await tx.execute<RawPlanRow>(sql`
      INSERT INTO copilot_rate_plan
        (provider_enterprise_id, effective, flat_seat_price_usd, included_allowance_usd, notes, created_by)
      VALUES (
        ${args.providerEnterpriseId}::uuid,
        tstzrange(${args.validFrom}::timestamptz, ${args.validTo ?? null}::timestamptz),
        ${args.flatSeatPriceUsd != null ? args.flatSeatPriceUsd.toFixed(6) : null}::numeric,
        ${args.includedAllowanceUsd != null ? args.includedAllowanceUsd.toFixed(6) : null}::numeric,
        ${args.notes ?? null}, ${args.actorTeammateId}::uuid
      )
      RETURNING id::text AS id, provider_enterprise_id::text AS provider_enterprise_id,
                lower(effective)::text AS valid_from, upper(effective)::text AS valid_to,
                flat_seat_price_usd::text AS flat_seat_price_usd, included_allowance_usd::text AS included_allowance_usd,
                notes, created_by::text AS created_by, created_at::text AS created_at, retired_at::text AS retired_at
    `)
    created = rows[0]
  } catch (err: unknown) {
    translatePgConstraintError(err, {
      '23P01': {
        title: 'Copilot rate plan overlaps an existing plan',
        detail: 'The requested effective range overlaps another live rate plan for this enterprise. Retire or adjust the conflicting plan first.',
      },
    })
  }
  if (!created) throw new Error('createCopilotRatePlan: insert returned no row')

  await recordAuditEvent(tx, {
    eventType: 'copilot-rate-plan-created',
    actorTeammateId: args.actorTeammateId,
    subjectKind: 'provider-enterprise',
    subjectId: args.providerEnterpriseId,
    payload: {
      rate_plan_id: created.id,
      valid_from: args.validFrom,
      valid_to: args.validTo ?? null,
      flat_seat_price_usd: args.flatSeatPriceUsd ?? null,
      included_allowance_usd: args.includedAllowanceUsd ?? null,
      notes: args.notes ?? null,
      truncated_previous_plan_id: truncatedPreviousPlanId,
    },
    ipAddress: args.ipAddress,
    userAgent: args.userAgent,
  })

  return { plan: toRow(created), truncatedPreviousPlanId }
}

export async function seedInitialCopilotRatePlan(
  tx: Tx,
  args: {
    providerEnterpriseId: string
    flatSeatPriceUsd: number | null
    includedAllowanceUsd: number | null
    actorTeammateId: string
    ipAddress?: string | null
    userAgent?: string | null
  },
): Promise<CopilotRatePlanRow | null> {
  if (args.flatSeatPriceUsd == null && args.includedAllowanceUsd == null) return null
  const result = await createCopilotRatePlan(tx, {
    providerEnterpriseId: args.providerEnterpriseId,
    validFrom: '1970-01-01T00:00:00.000Z',
    validTo: null,
    flatSeatPriceUsd: args.flatSeatPriceUsd,
    includedAllowanceUsd: args.includedAllowanceUsd,
    notes: 'Seeded from the enterprise creation form.',
    actorTeammateId: args.actorTeammateId,
    ipAddress: args.ipAddress,
    userAgent: args.userAgent,
  })
  return result.plan
}
