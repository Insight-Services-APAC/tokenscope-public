import { sql } from 'drizzle-orm'
import type { PostgresJsDatabase } from 'drizzle-orm/postgres-js'
import type * as schema from '../../drizzle/schema'
import { ANTHROPIC_SOURCE_PREFIX, GITHUB_SEAT_SOURCE_PREFIX } from '../reconciliation/source-org-ref'

type Db = PostgresJsDatabase<typeof schema>
type SqlRunner = Pick<Db, 'execute'>

export const GOVERNANCE_KEY_BACKFILL_BATCH = 2000

export interface GovernanceKeyBackfillResult extends Record<string, unknown> {
  actualSpend: { resolved: number; parkedUnresolved: number }
  reconciliationRecord: { resolved: number; parkedUnresolved: number }
  pendingPlacement: { resolved: number }
  hasMore: boolean
}

export async function runGovernanceKeyBackfill(
  db: SqlRunner,
  opts?: { batchSize?: number },
): Promise<GovernanceKeyBackfillResult> {
  const limit = opts?.batchSize ?? GOVERNANCE_KEY_BACKFILL_BATCH

  const actualSpendCandidates = await db.execute<{ id: string }>(sql`
    SELECT id::text AS id FROM actual_spend WHERE governance_key_status IS NULL ORDER BY id LIMIT ${limit}
  `)
  const actualSpendCandidateIds = actualSpendCandidates.map((r) => r.id)

  let actualSpendResolved: { id: string }[] = []
  let actualSpendParked: { id: string }[] = []
  if (actualSpendCandidateIds.length > 0) {
    const idList = sql.join(actualSpendCandidateIds.map((id) => sql`${id}::uuid`), sql`, `)
    actualSpendResolved = await db.execute<{ id: string }>(sql`
      UPDATE actual_spend a
      SET provider_org_id = po.id, provider_enterprise_id = po.provider_enterprise_id, governance_key_status = 'resolved'
      FROM provider_org po
      WHERE a.id IN (${idList})
        AND (
          (po.provider = 'anthropic' AND a.source LIKE ${ANTHROPIC_SOURCE_PREFIX + ':%'}
            AND lower(po.external_org_id) = lower(split_part(a.source, ':', 2)))
          OR
          (po.provider = 'github' AND a.source LIKE ${GITHUB_SEAT_SOURCE_PREFIX + ':%'}
            AND a.source <> ${GITHUB_SEAT_SOURCE_PREFIX + ':unknown'}
            AND lower(po.external_org_id) = lower(split_part(a.source, ':', 2)))
        )
      RETURNING a.id::text AS id
    `)
    actualSpendParked = await db.execute<{ id: string }>(sql`
      UPDATE actual_spend
      SET governance_key_status = 'unresolved'
      WHERE id IN (${idList}) AND governance_key_status IS NULL
      RETURNING id::text AS id
    `)
  }

  const reconRecordCandidates = await db.execute<{ id: string }>(sql`
    SELECT id::text AS id FROM reconciliation_record WHERE governance_key_status IS NULL ORDER BY id LIMIT ${limit}
  `)
  const reconRecordCandidateIds = reconRecordCandidates.map((r) => r.id)

  let reconRecordResolvedCount = 0
  let reconRecordParked: { id: string }[] = []
  if (reconRecordCandidateIds.length > 0) {
    const reconIdList = sql.join(reconRecordCandidateIds.map((id) => sql`${id}::uuid`), sql`, `)
    const reconRecordEnterpriseResolved = await db.execute<{ id: string }>(sql`
      UPDATE reconciliation_record r
      SET provider_enterprise_id = pe.id
      FROM provider_enterprise pe
      WHERE r.id IN (${reconIdList})
        AND pe.provider = 'github' AND r.provider = 'github' AND lower(pe.external_id) = lower(r.enterprise_ref)
      RETURNING r.id::text AS id
    `)
    await db.execute(sql`
      UPDATE reconciliation_record r
      SET provider_org_id = po.id
      FROM provider_org po
      WHERE r.id IN (${reconIdList})
        AND r.provider = 'github' AND r.provider_enterprise_id IS NOT NULL AND r.provider_org_id IS NULL
        AND r.license_org IS NOT NULL AND po.provider_enterprise_id = r.provider_enterprise_id
        AND (lower(po.external_org_id) = lower(r.license_org) OR lower(po.display_name) = lower(r.license_org))
    `)
    const reconRecordOrgResolved = await db.execute<{ id: string }>(sql`
      UPDATE reconciliation_record r
      SET provider_org_id = po.id, governance_key_status = 'resolved'
      FROM provider_org po
      WHERE r.id IN (${reconIdList})
        AND po.provider = 'anthropic' AND r.provider = 'anthropic' AND lower(po.external_org_id) = lower(r.enterprise_ref)
      RETURNING r.id::text AS id
    `)
    const reconRecordGithubMarked = await db.execute<{ id: string }>(sql`
      UPDATE reconciliation_record
      SET governance_key_status = 'resolved'
      WHERE id IN (${reconIdList}) AND provider = 'github' AND provider_enterprise_id IS NOT NULL
      RETURNING id::text AS id
    `)
    reconRecordResolvedCount = reconRecordEnterpriseResolved.length + reconRecordOrgResolved.length + reconRecordGithubMarked.length
    reconRecordParked = await db.execute<{ id: string }>(sql`
      UPDATE reconciliation_record
      SET governance_key_status = 'unresolved'
      WHERE id IN (${reconIdList}) AND governance_key_status IS NULL
      RETURNING id::text AS id
    `)
  }

  const pendingPlacementResolved = await db.execute<{ id: string }>(sql`
    UPDATE pending_placement p
    SET provider_org_id = po.id, provider_enterprise_id = po.provider_enterprise_id
    FROM provider_org po
    WHERE p.placed_at IS NULL AND p.provider_org_id IS NULL
      AND (
        (po.provider = 'anthropic' AND p.provider = 'anthropic' AND lower(po.external_org_id) = lower(split_part(p.actual_source, ':', 2)))
        OR
        (po.provider = 'github' AND p.provider = 'github' AND lower(po.external_org_id) = lower(split_part(p.actual_source, ':', 2)))
      )
    RETURNING p.id::text AS id
  `)

  return {
    actualSpend: { resolved: actualSpendResolved.length, parkedUnresolved: actualSpendParked.length },
    reconciliationRecord: {
      resolved: reconRecordResolvedCount,
      parkedUnresolved: reconRecordParked.length,
    },
    pendingPlacement: { resolved: pendingPlacementResolved.length },
    hasMore: actualSpendCandidateIds.length === limit || reconRecordCandidateIds.length === limit,
  }
}

export async function resweepProviderOrgReferences(
  db: SqlRunner,
  args: { providerOrgId: string; provider: 'anthropic' | 'github'; externalOrgId: string; providerEnterpriseId: string | null },
): Promise<{ actualSpendResolved: number; reconciliationRecordResolved: number }> {
  const sourcePrefix = args.provider === 'anthropic' ? ANTHROPIC_SOURCE_PREFIX : GITHUB_SEAT_SOURCE_PREFIX
  const actualSpendResolved = await db.execute<{ id: string }>(sql`
    UPDATE actual_spend
    SET provider_org_id = ${args.providerOrgId}::uuid, provider_enterprise_id = ${args.providerEnterpriseId}::uuid,
        governance_key_status = 'resolved'
    WHERE governance_key_status IS DISTINCT FROM 'resolved'
      AND source = ${sourcePrefix + ':' + args.externalOrgId.toLowerCase()}
    RETURNING id::text AS id
  `)
  const reconciliationRecordResolved = await db.execute<{ id: string }>(sql`
    UPDATE reconciliation_record
    SET provider_org_id = ${args.providerOrgId}::uuid,
        provider_enterprise_id = COALESCE(provider_enterprise_id, ${args.providerEnterpriseId}::uuid),
        governance_key_status = 'resolved'
    WHERE provider = ${args.provider} AND governance_key_status IS DISTINCT FROM 'resolved'
      AND (
        (provider = 'anthropic' AND lower(enterprise_ref) = lower(${args.externalOrgId}))
        OR (provider = 'github' AND lower(license_org) = lower(${args.externalOrgId}))
      )
    RETURNING id::text AS id
  `)
  return { actualSpendResolved: actualSpendResolved.length, reconciliationRecordResolved: reconciliationRecordResolved.length }
}

export async function resweepProviderEnterpriseReferences(
  db: SqlRunner,
  args: { providerEnterpriseId: string; externalId: string },
): Promise<{ reconciliationRecordResolved: number }> {
  const reconciliationRecordResolved = await db.execute<{ id: string }>(sql`
    UPDATE reconciliation_record
    SET provider_enterprise_id = ${args.providerEnterpriseId}::uuid,
        governance_key_status = 'resolved'
    WHERE provider = 'github' AND governance_key_status IS DISTINCT FROM 'resolved'
      AND lower(enterprise_ref) = lower(${args.externalId})
    RETURNING id::text AS id
  `)
  return { reconciliationRecordResolved: reconciliationRecordResolved.length }
}
