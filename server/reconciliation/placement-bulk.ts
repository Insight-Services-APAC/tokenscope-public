import { sql } from 'drizzle-orm'
import type { PostgresJsDatabase } from 'drizzle-orm/postgres-js'
import type * as schema from '../../drizzle/schema'
import type { DirectoryUser } from '../azure/directory'
import type { BillHome } from './placement-service'
import { PLACED_VIA_MANAGER_CHAIN } from './placement-provenance'
import { DIRECTORY_SNAPSHOT_KEY } from './directory-snapshot'
import { teammateDimensionSnapshotSql, DIMENSION_SOURCE_INGEST_SNAPSHOT } from './dimension-snapshot'
import { parseActualSpendSourceOrgRef } from './source-org-ref'
import { restoreRemovedPeople } from '../identity/removed-person'
import { loadGovernanceResolutionContext, resolveAnthropicVerdict, resolveGithubVerdict } from '../governance/verdict'
import { requestPersonRefresh } from '../usage/rollup-rebuild'

type Db = PostgresJsDatabase<typeof schema>

export interface NewBillPerson {
  email: string
  dir: DirectoryUser | null
  home: BillHome
}

export interface BulkPlacementResult {
  created: Map<string, string>
  skipped: string[]
  replayedBills: number
  ms: { create: number; replay: number }
}

export async function createBillTeammatesAndReplay(
  db: Db,
  people: readonly NewBillPerson[],
  opts: {
    source?: 'bill' | 'm365'
  } = {},
): Promise<BulkPlacementResult> {
  const source = opts.source ?? 'bill'
  if (people.length === 0) return { created: new Map(), skipped: [], replayedBills: 0, ms: { create: 0, replay: 0 } }
  const rows = people.map((p) => {
    const prov = p.home.provenance
    return {
      email: p.email,
      display_name: p.dir?.displayName ?? null,
      org_unit_id: p.home.orgUnitId,
      placed_via: prov?.via ?? null,
      placed_owner_oid: prov?.via === PLACED_VIA_MANAGER_CHAIN ? prov.ownerOid : null,
      placed_attribute: prov && prov.via !== PLACED_VIA_MANAGER_CHAIN ? prov.attribute : null,
      in_directory: p.dir !== null,
      department: p.dir?.department ?? null,
      company_name: p.dir?.companyName ?? null,
      manager_known: p.dir !== null && p.home.derivedManager !== undefined,
      manager_oid: p.home.derivedManager?.oid ?? null,
      manager_email: p.home.derivedManager?.email ?? null,
    }
  })

  return await db.transaction(async (tx) => {
    const startedAt = performance.now()
    await restoreRemovedPeople(tx, people.map((p) => ({ email: p.email, displayName: p.dir?.displayName ?? null, oid: p.dir?.oid ?? null })))
    const created = await tx.execute<{ id: string; email: string }>(sql`
      INSERT INTO teammate (entra_oid, email, display_name, org_unit_id, region_id, source, provisional, signed_in_at, metadata)
      SELECT 'bill:' || gen_random_uuid(), n.email, n.display_name, n.org_unit_id, ou.region_id, ${source}, false, NULL,
             NULLIF(
               CASE
                 WHEN n.placed_via IS NULL THEN '{}'::jsonb
                 WHEN n.placed_via = ${PLACED_VIA_MANAGER_CHAIN} THEN
                   jsonb_build_object('placedVia', n.placed_via, 'placedOwnerOid', n.placed_owner_oid, 'placedAt', now())
                 ELSE
                   jsonb_build_object('placedVia', n.placed_via, 'placedAttribute', n.placed_attribute, 'placedAt', now())
               END
               || CASE
                 WHEN n.in_directory THEN jsonb_build_object(
                   ${DIRECTORY_SNAPSHOT_KEY}::text,
                   jsonb_build_object('department', n.department, 'companyName', n.company_name, 'capturedAt', now())
                   || CASE WHEN n.manager_known
                           THEN jsonb_build_object('managerOid', n.manager_oid, 'managerEmail', n.manager_email)
                           ELSE '{}'::jsonb END)
                 ELSE '{}'::jsonb
               END,
               '{}'::jsonb)
        FROM jsonb_to_recordset(${JSON.stringify(rows)}::jsonb) AS n(
             email text, display_name text, org_unit_id uuid, placed_via text, placed_owner_oid text,
             placed_attribute text, in_directory boolean, department text, company_name text,
             manager_known boolean, manager_oid text, manager_email text)
        JOIN org_unit ou ON ou.id = n.org_unit_id
       WHERE NOT EXISTS (
         SELECT 1 FROM teammate t WHERE lower(t.email) = n.email AND NOT t.provisional
       )
      RETURNING id::text AS id, email`)
    const byEmail = new Map([...created].map((r) => [r.email, r.id]))
    const skipped = people.filter((p) => !byEmail.has(p.email)).map((p) => p.email)
    const createdAt = performance.now()
    const ms = () => ({
      create: Math.round(createdAt - startedAt),
      replay: Math.round(performance.now() - createdAt),
    })
    if (byEmail.size === 0) return { created: byEmail, skipped, replayedBills: 0, ms: ms() }

    const emails = sql`${sql.param([...byEmail.keys()])}::text[]`
    const ids = sql`${sql.param([...byEmail.values()])}::uuid[]`
    const keys = await tx.execute<{
      provider: string
      provider_org_id: string | null
      provider_enterprise_id: string | null
      actual_source: string
    }>(sql`
      SELECT DISTINCT pp.provider, pp.provider_org_id::text AS provider_org_id,
             pp.provider_enterprise_id::text AS provider_enterprise_id, pp.actual_source
        FROM pending_placement pp
       WHERE pp.placed_at IS NULL AND lower(pp.identity_email) = ANY(${emails})`)
    if ([...keys].length === 0) return { created: byEmail, skipped, replayedBills: 0, ms: ms() }
    const ctx = await loadGovernanceResolutionContext(tx)
    const verdicts = [...keys].map((k) => {
      const verdict =
        k.provider === 'anthropic'
          ? resolveAnthropicVerdict(ctx, { providerOrgId: k.provider_org_id })
          : resolveGithubVerdict(ctx, {
              providerEnterpriseId: k.provider_enterprise_id,
              enterpriseSlug: '',
              licenseOrg: parseActualSpendSourceOrgRef(k.actual_source).externalOrgId,
            })
      return { ...k, exempt: verdict.exempt, verdict_source: verdict.source }
    })
    const dims = teammateDimensionSnapshotSql(sql`o.teammate_id`)
    const [res] = [
      ...(await tx.execute<{ replayed: number; people: string[] }>(sql`
        WITH v AS (
          SELECT * FROM jsonb_to_recordset(${JSON.stringify(verdicts)}::jsonb) AS v(
            provider text, provider_org_id uuid, provider_enterprise_id uuid, actual_source text,
            exempt boolean, verdict_source text)
        ), owed AS (
          SELECT pp.id, nt.id AS teammate_id, pp.actual_source, pp.tool, pp.date, pp.cost_usd,
                 pp.input_tokens, pp.output_tokens, pp.raw_payload, pp.provider_org_id,
                 pp.provider_enterprise_id, v.exempt, v.verdict_source
            -- why(perf): owed rows are asked for by address via the unplaced-rows index, not joined to the list of new people (no planner statistics).
            FROM pending_placement pp
            JOIN teammate nt ON lower(nt.email) = lower(pp.identity_email) AND NOT nt.provisional
                            AND nt.id = ANY(${ids})
            JOIN v ON v.provider = pp.provider
                  AND v.actual_source = pp.actual_source
                  AND v.provider_org_id IS NOT DISTINCT FROM pp.provider_org_id
                  AND v.provider_enterprise_id IS NOT DISTINCT FROM pp.provider_enterprise_id
           WHERE pp.placed_at IS NULL AND lower(pp.identity_email) = ANY(${emails})
             FOR UPDATE OF pp
        ), written AS (
          INSERT INTO actual_spend (teammate_id, date, tool, input_tokens, output_tokens, cost_usd, source, raw_payload,
            region_id, org_unit_id, cost_owning_unit_id, dimension_source,
            provider_org_id, provider_enterprise_id, governance_key_status,
            chargeback_exempt, governance_verdict_source)
          SELECT o.teammate_id, o.date, o.tool, o.input_tokens, o.output_tokens, o.cost_usd, o.actual_source,
            COALESCE(o.raw_payload, 'null'::jsonb),
            ${dims.regionId}, ${dims.orgUnitId}, ${dims.costOwningUnitId}, ${DIMENSION_SOURCE_INGEST_SNAPSHOT},
            o.provider_org_id, o.provider_enterprise_id,
            CASE WHEN o.provider_org_id IS NOT NULL OR o.provider_enterprise_id IS NOT NULL
                 THEN 'resolved' ELSE 'unresolved' END,
            o.exempt, o.verdict_source
            FROM owed o
          ON CONFLICT (teammate_id, date, tool, source) DO UPDATE SET
            cost_usd = EXCLUDED.cost_usd, input_tokens = EXCLUDED.input_tokens,
            output_tokens = EXCLUDED.output_tokens, raw_payload = EXCLUDED.raw_payload, pulled_at = now(),
            provider_org_id = EXCLUDED.provider_org_id, provider_enterprise_id = EXCLUDED.provider_enterprise_id,
            governance_key_status = EXCLUDED.governance_key_status,
            chargeback_exempt = EXCLUDED.chargeback_exempt,
            governance_verdict_source = EXCLUDED.governance_verdict_source
          RETURNING teammate_id
        ), marked AS (
          UPDATE pending_placement p SET placed_at = now() FROM owed o WHERE p.id = o.id RETURNING 1
        )
        SELECT (SELECT COUNT(*) FROM marked)::int AS replayed, (SELECT COUNT(*) FROM written)::int AS written,
               (SELECT COALESCE(array_agg(DISTINCT teammate_id::text), '{}') FROM written) AS people`)),
    ]
    // why(invariant): replayed bills are stamped pulled_at = now() at transaction start, and a bulk placement can stay open past the rollup gate's one-minute margin; queueing the people here keeps the gate closed until the worker rebuilds them.
    await requestPersonRefresh(tx, res?.people ?? [])
    return { created: byEmail, skipped, replayedBills: Number(res?.replayed ?? 0), ms: ms() }
  })
}
