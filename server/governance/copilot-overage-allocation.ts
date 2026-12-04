// why(security): only directory/admin-bound logins home a weight on a unit; self-service logins go unallocated so a claim cannot move billed overage.
import { sql, type SQL } from 'drizzle-orm'
import type { PostgresJsDatabase } from 'drizzle-orm/postgres-js'
import { advisoryXactLock } from '../db/advisory-lock'
import { recordAuditEvent, type AuditActor } from '../db/audit'
import { allocateCents } from '../../shared/usage/allocate-cents'
import type { OverageAllocationPolicy } from '../reconciliation/provider-validation'
import {
  loadGovernanceResolutionContext,
  resolveGithubVerdict,
  type GovernanceResolutionContext,
} from './verdict'

type Tx = PostgresJsDatabase<Record<string, unknown>>

function normaliseMonth(month: string): string {
  const m = /^(\d{4})-(\d{2})(?:-01)?$/.exec(month)
  if (!m) throw new Error(`copilot-overage-allocation: month must be YYYY-MM or YYYY-MM-01, got '${month}'`)
  return `${m[1]}-${m[2]}-01`
}

export interface CopilotOverageAllocationRecipient {
  costOwningUnitId: string | null
  weight: number
  allocatedUsd: number
}

export interface PersistCopilotOverageAllocationResult {
  policy: OverageAllocationPolicy
  overageNetUsd: number
  recipients: CopilotOverageAllocationRecipient[]
  skippedZeroOverage: boolean
  unallocated: boolean
}

interface WeightArgs {
  providerEnterpriseId: string
  enterpriseExternalId: string
  month: string
  policy: OverageAllocationPolicy
  perSeatShareUsd: number
  governanceContext: GovernanceResolutionContext
}

function makeAccumulator() {
  const weights = new Map<string | null, number>()
  return {
    add: (cou: string | null, w: number) => {
      if (w === 0) return
      weights.set(cou, (weights.get(cou) ?? 0) + w)
    },
    weights,
  }
}

function enterpriseBoundSql(providerEnterpriseId: string, login: SQL, teammateId: SQL): SQL {
  return sql`EXISTS (
    SELECT 1 FROM teammate_identity_map m
    JOIN provider_enterprise pe ON pe.id = ${providerEnterpriseId}::uuid
    WHERE m.system = 'github'
      AND lower(m.enterprise_slug) = lower(pe.external_id)
      AND lower(m.identifier) = lower(${login})
      AND m.teammate_id = ${teammateId})`
}

async function computeCopilotOverageAllocationWeights(tx: Tx, args: WeightArgs): Promise<Map<string | null, number>> {
  const { add, weights } = makeAccumulator()

  if (args.policy === 'seat-share') {
    const rows = await tx.execute<{ teammate_id: string; cost_owning_unit_id: string | null }>(sql`
      SELECT DISTINCT ON (s.teammate_id) s.teammate_id::text AS teammate_id,
             CASE WHEN ${enterpriseBoundSql(args.providerEnterpriseId, sql`s.raw_payload->>'login'`, sql`s.teammate_id`)}
                  THEN c.cost_owning_unit_id::text END AS cost_owning_unit_id
      FROM actual_spend s
      JOIN teammate t ON t.id = s.teammate_id
      LEFT JOIN v_org_unit_cost_owner c ON c.org_unit_id = t.org_unit_id
      WHERE s.category = 'seat-license'
        AND s.provider_enterprise_id = ${args.providerEnterpriseId}::uuid
        AND date_trunc('month', s.date)::date = ${args.month}::date
        AND NOT s.chargeback_exempt
      ORDER BY s.teammate_id, s.pulled_at DESC
    `)
    for (const r of rows) add(r.cost_owning_unit_id, 1)
    return weights
  }

  const rows = await tx.execute<{
    teammate_id: string
    cost_owning_unit_id: string | null
    license_org: string | null
    category: string
    actual_usd: string
  }>(sql`
    SELECT teammate_id::text AS teammate_id, cost_owning_unit_id::text AS cost_owning_unit_id,
           license_org, category, SUM(actual_usd)::text AS actual_usd
    FROM (
      SELECT dedup.teammate_id, dedup.license_org, dedup.category, dedup.actual_usd,
             CASE WHEN NOT EXISTS (
                    SELECT 1
                    FROM jsonb_array_elements(
                      CASE jsonb_typeof(dedup.raw) WHEN 'array' THEN dedup.raw ELSE jsonb_build_array(dedup.raw) END
                    ) AS line(v)
                    WHERE NOT ${enterpriseBoundSql(args.providerEnterpriseId, sql`line.v->>'login'`, sql`dedup.teammate_id`)}
                  )
                  THEN c.cost_owning_unit_id END AS cost_owning_unit_id
      FROM (
        SELECT DISTINCT ON (r.provider, r.enterprise_ref, r.period_date, r.category, r.scope, r.teammate_id)
          r.teammate_id, r.license_org, r.category, r.actual_usd, r.raw
        FROM reconciliation_record r
        WHERE r.provider = 'github' AND r.scope = 'teammate' AND r.teammate_id IS NOT NULL
          AND r.provider_enterprise_id = ${args.providerEnterpriseId}::uuid
          AND date_trunc('month', r.period_date)::date = ${args.month}::date
          AND r.status NOT IN ('rejected', 'superseded')
        ORDER BY r.provider, r.enterprise_ref, r.period_date, r.category, r.scope, r.teammate_id,
                 CASE r.status WHEN 'applied' THEN 0 WHEN 'proposed' THEN 1 ELSE 2 END, r.computed_at DESC
      ) dedup
      JOIN teammate t ON t.id = dedup.teammate_id
      LEFT JOIN v_org_unit_cost_owner c ON c.org_unit_id = t.org_unit_id
    ) homed
    GROUP BY teammate_id, cost_owning_unit_id, license_org, category
  `)

  for (const r of rows) {
    const verdict = resolveGithubVerdict(args.governanceContext, {
      providerEnterpriseId: args.providerEnterpriseId,
      enterpriseSlug: args.enterpriseExternalId,
      licenseOrg: r.license_org,
    })
    if (verdict.exempt) continue

    const usage = Number(r.actual_usd)
    if (args.policy === 'consumption-share') {
      add(r.cost_owning_unit_id, usage)
    } else if (args.policy === 'excess-share') {
      add(r.cost_owning_unit_id, Math.max(0, usage - args.perSeatShareUsd))
    } else {
      if (usage > args.perSeatShareUsd) add(r.cost_owning_unit_id, 1)
    }
  }
  return weights
}

export interface PersistCopilotOverageAllocationArgs {
  providerEnterpriseId: string
  enterpriseExternalId: string
  month: string
  governanceContext?: GovernanceResolutionContext
  actorTeammateId?: string | null
  actorSystem?: string | null
  ipAddress?: string | null
  userAgent?: string | null
}

export async function persistCopilotOverageAllocation(
  tx: Tx,
  args: PersistCopilotOverageAllocationArgs,
): Promise<PersistCopilotOverageAllocationResult> {
  const month = normaliseMonth(args.month)

  await tx.execute(advisoryXactLock('reportingSnapshot', month))
  await tx.execute(advisoryXactLock('copilotOverageAllocation', `${args.providerEnterpriseId}:${month}`))

  const [entRows, billRows] = await Promise.all([
    tx.execute<{ policy: OverageAllocationPolicy }>(sql`
      SELECT overage_allocation_policy AS policy FROM provider_enterprise WHERE id = ${args.providerEnterpriseId}::uuid
    `),
    tx.execute<{ overage: string; included: string; seats: string }>(sql`
      SELECT COALESCE(SUM(overage_net_usd), 0)::text AS overage,
             COALESCE(SUM(included_allowance_usd), 0)::text AS included,
             COALESCE(SUM(seats), 0)::text AS seats
      FROM copilot_pool_bill WHERE provider_enterprise_id = ${args.providerEnterpriseId}::uuid AND month = ${month}::date
    `),
  ])
  const policy = entRows[0]?.policy ?? 'consumption-share'
  const overageNetUsd = Number(billRows[0]?.overage ?? '0')
  const includedAllowanceUsd = Number(billRows[0]?.included ?? '0')
  const seats = Number(billRows[0]?.seats ?? '0')
  const perSeatShareUsd = seats > 0 ? includedAllowanceUsd / seats : 0

  const deleted = await tx.execute<{ id: string }>(sql`
    DELETE FROM copilot_overage_allocation
    WHERE provider_enterprise_id = ${args.providerEnterpriseId}::uuid AND month = ${month}::date
    RETURNING id::text AS id
  `)

  const overageNetCents = Math.round(overageNetUsd * 100)
  if (overageNetCents <= 0) {
    if (deleted.length > 0) {
      const auditActor: AuditActor = args.actorTeammateId
        ? { actorTeammateId: args.actorTeammateId }
        : { actorSystem: args.actorSystem ?? 'worker:copilot-pool-bill' }
      await recordAuditEvent(tx, {
        ...auditActor,
        eventType: 'copilot-overage-allocation-computed',
        subjectKind: 'provider-enterprise',
        subjectId: args.providerEnterpriseId,
        payload: {
          month,
          policy,
          overage_net_usd: 0,
          recipients: 0,
          cleared_recipients: deleted.length,
          unallocated: false,
        },
        ipAddress: args.ipAddress,
        userAgent: args.userAgent,
      })
    }
    return { policy, overageNetUsd: 0, recipients: [], skippedZeroOverage: true, unallocated: false }
  }

  const govCtx = args.governanceContext ?? (await loadGovernanceResolutionContext(tx))
  const weights = await computeCopilotOverageAllocationWeights(tx, {
    providerEnterpriseId: args.providerEnterpriseId,
    enterpriseExternalId: args.enterpriseExternalId,
    month,
    policy,
    perSeatShareUsd,
    governanceContext: govCtx,
  })

  const totalWeight = [...weights.values()].reduce((a, b) => a + b, 0)
  let recipients: CopilotOverageAllocationRecipient[]
  let unallocated = false
  if (totalWeight <= 0) {
    recipients = [
      { costOwningUnitId: null, weight: 0, allocatedUsd: allocateCents([overageNetUsd], overageNetUsd)[0]! },
    ]
    unallocated = true
  } else {
    const ordered = [...weights.entries()].sort(([a], [b]) => {
      if (a === b) return 0
      if (a === null) return 1
      if (b === null) return -1
      return a < b ? -1 : 1
    })
    const parts = ordered.map(([, w]) => (w / totalWeight) * overageNetUsd)
    const allocated = allocateCents(parts, overageNetUsd)
    recipients = ordered.map(([costOwningUnitId, weight], i) => ({
      costOwningUnitId,
      weight,
      allocatedUsd: allocated[i]!,
    }))
  }

  const values = recipients.map(
    (r) =>
      sql`(${args.providerEnterpriseId}::uuid, ${month}::date, ${r.costOwningUnitId}::uuid, ${policy}, ${r.weight.toFixed(6)}::numeric, ${r.allocatedUsd.toFixed(2)}::numeric, ${overageNetUsd.toFixed(6)}::numeric)`,
  )
  await tx.execute(sql`
    INSERT INTO copilot_overage_allocation
      (provider_enterprise_id, month, cost_owning_unit_id, policy, weight, allocated_usd, overage_net_usd)
    VALUES ${sql.join(values, sql`, `)}
  `)

  const check = await tx.execute<{ s: string }>(sql`
    SELECT COALESCE(SUM(allocated_usd), 0)::text AS s FROM copilot_overage_allocation
    WHERE provider_enterprise_id = ${args.providerEnterpriseId}::uuid AND month = ${month}::date
  `)
  const allocatedTotalCents = Math.round(Number(check[0]?.s ?? '0') * 100)
  if (allocatedTotalCents !== overageNetCents) {
    throw new Error(
      `copilot-overage-allocation: conservation broken for enterprise ${args.providerEnterpriseId} month ${month} — allocated ${allocatedTotalCents}c != overage net ${overageNetCents}c`,
    )
  }

  const auditActor: AuditActor = args.actorTeammateId
    ? { actorTeammateId: args.actorTeammateId }
    : { actorSystem: args.actorSystem ?? 'worker:copilot-pool-bill' }
  await recordAuditEvent(tx, {
    ...auditActor,
    eventType: 'copilot-overage-allocation-computed',
    subjectKind: 'provider-enterprise',
    subjectId: args.providerEnterpriseId,
    payload: {
      month,
      policy,
      overage_net_usd: overageNetUsd,
      recipients: recipients.length,
      unallocated,
    },
    ipAddress: args.ipAddress,
    userAgent: args.userAgent,
  })

  return { policy, overageNetUsd, recipients, skippedZeroOverage: false, unallocated }
}
