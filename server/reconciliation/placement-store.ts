import { sql } from 'drizzle-orm'
import type { PostgresJsDatabase } from 'drizzle-orm/postgres-js'
import type * as schema from '../../drizzle/schema'
import type { PlacementStore } from './placement-service'
import type { OwnedUnit, RegionRuleSet } from './region-derivation'
import type { RegionAttributeKey } from '../../shared/placement/region-attributes'
import { unplacedOrgUnitIdForRegion as placementHomeForRegion } from '../auth/placement-home'
import {
  UNASSIGNED_REGION_CODE,
  UNPLACED_UNIT_CODE,
  HOLDING_UNIT_TYPE,
} from '../../shared/placement/holding-nodes'
import { teammateDimensionSnapshotSql, DIMENSION_SOURCE_INGEST_SNAPSHOT } from './dimension-snapshot'
import { captureDirectorySnapshot } from './directory-snapshot'
import {
  PLACED_VIA_MANAGER_CHAIN,
  PLACEMENT_AUDIT_EVENT,
  PLACEMENT_PROVENANCE_AUDIT_EVENT,
  reenrichmentCandidatePredicate,
  stripProvenanceKeys,
  type PlacementProvenance,
} from './placement-provenance'
import { rehomeSafePredicate } from './rehome-safety'
import { eligibleUnitOwnerPredicate } from './unit-owner-eligibility'
import { parseActualSpendSourceOrgRef } from './source-org-ref'
import { loadGovernanceResolutionContext, resolveAnthropicVerdict, resolveGithubVerdict } from '../governance/verdict'
import { requestPersonRefresh } from '../usage/rollup-rebuild'
import { recordAuditEvent } from '../db/audit'
import { restoreRemovedByEmail } from '../identity/removed-person'
import { followPlacement } from '../utils/device-lifecycle'

type Db = PostgresJsDatabase<typeof schema>

async function writePlacementProvenance(
  db: Pick<Db, 'execute'>,
  teammateId: string,
  prov: PlacementProvenance | null,
): Promise<void> {
  if (prov) {
    await db.execute(sql`
      UPDATE teammate
      SET metadata = (coalesce(metadata, '{}'::jsonb) ${stripProvenanceKeys()})
        || jsonb_build_object(
             'placedVia', ${prov.via}::text,
             ${prov.via === PLACED_VIA_MANAGER_CHAIN ? sql`'placedOwnerOid', ${prov.ownerOid}::text,` : sql`'placedAttribute', ${prov.attribute}::text,`}
             'placedAt', now())
      WHERE id = ${teammateId}::uuid`)
  } else {
    await db.execute(sql`
      UPDATE teammate
      SET metadata = (coalesce(metadata, '{}'::jsonb) ${stripProvenanceKeys()})
      WHERE id = ${teammateId}::uuid
        AND metadata ? 'placedVia'`)
  }
}

export function makePlacementStore(db: Db): PlacementStore {
  return {
    async findTeammateByEmail(email, displayName, oid) {
      const query = () => db.execute<{ id: string; on_unplaced: boolean; rehome_safe: boolean }>(sql`
        SELECT t.id::text AS id,
               (ou.unit_type = ${HOLDING_UNIT_TYPE}) AS on_unplaced,
               (t.entra_oid LIKE 'bill:%'
                AND NOT EXISTS (
                  SELECT 1 FROM instance_attestation ia
                  WHERE ia.teammate_id = t.id AND ia.ts_actual_end IS NULL
                )
                AND NOT EXISTS (
                  SELECT 1 FROM oauth_token o
                  WHERE o.teammate_id = t.id AND o.revoked_at IS NULL
                )) AS rehome_safe
        FROM teammate t JOIN org_unit ou ON ou.id = t.org_unit_id
        WHERE lower(t.email) = lower(${email}) AND NOT t.provisional
        ORDER BY t.id LIMIT 1`)
      let rows = await query()
      if (rows.length === 0 && (await restoreRemovedByEmail(db, { email, displayName: displayName ?? null, oid: oid ?? null }))) rows = await query()
      const r = rows[0]
      return r ? { id: r.id, onUnplaced: r.on_unplaced, rehomeSafe: r.rehome_safe } : null
    },

    async loadCostOwningCandidates() {
      const rows = await db.execute<{ org_unit_id: string; region_id: string; cost_centre_code: string }>(sql`
        SELECT id::text AS org_unit_id, region_id::text AS region_id, cost_centre_code
        FROM org_unit
        WHERE is_cost_owning_unit AND retired_at IS NULL AND cost_centre_code IS NOT NULL`)
      return rows.map((r) => ({ orgUnitId: r.org_unit_id, regionId: r.region_id, costCentreCode: r.cost_centre_code }))
    },

    async unplacedOrgUnitId() {
      await db.execute(sql`
        INSERT INTO region (id, code, display_name)
        VALUES (gen_random_uuid(), ${UNASSIGNED_REGION_CODE}, 'Unassigned')
        ON CONFLICT (code) DO NOTHING`)
      await db.execute(sql`
        INSERT INTO org_unit (id, region_id, path, code, display_name, unit_type, is_cost_owning_unit)
        SELECT gen_random_uuid(), r.id, 'unassigned'::ltree, ${UNPLACED_UNIT_CODE}, 'Unplaced', ${HOLDING_UNIT_TYPE}, false
        FROM region r WHERE r.code = ${UNASSIGNED_REGION_CODE}
        ON CONFLICT (region_id, code) DO NOTHING`)
      const rows = await db.execute<{ id: string }>(sql`
        SELECT ou.id::text AS id
        FROM org_unit ou JOIN region r ON r.id = ou.region_id
        WHERE r.code = ${UNASSIGNED_REGION_CODE} AND ou.code = ${UNPLACED_UNIT_CODE} LIMIT 1`)
      const id = rows[0]?.id
      if (!id) throw new Error(`placement: failed to create ${UNPLACED_UNIT_CODE} holding node`)
      return id
    },

    async unplacedOrgUnitIdForRegion(regionId) {
      return placementHomeForRegion(db as unknown as PostgresJsDatabase<Record<string, unknown>>, regionId)
    },

    async loadDirectoryRegionRules(): Promise<RegionRuleSet> {
      const rows = await db.execute<{
        attribute: string
        match_value: string
        match_mode: string
        region_id: string
        org_unit_id: string | null
        target_dead: boolean
      }>(sql`
        SELECT d.attribute, d.match_value, d.match_mode, d.region_id::text AS region_id,
               CASE WHEN ou.id IS NOT NULL THEN ou.id::text END AS org_unit_id,
               (d.org_unit_id IS NOT NULL AND ou.id IS NULL) AS target_dead
        FROM directory_region_rule d
        LEFT JOIN org_unit ou
          ON ou.id = d.org_unit_id AND ou.retired_at IS NULL AND ou.is_cost_owning_unit`)
      const exact: RegionRuleSet['exact'] = new Map()
      const prefix: RegionRuleSet['prefix'] = []
      for (const r of rows) {
        // why(rbac): A unit rule whose target is no longer valid is dropped, not degraded to a region rule, which a region admin may not author.
        if (r.target_dead) continue
        const attr = r.attribute as RegionAttributeKey
        const target = { regionId: r.region_id, orgUnitId: r.org_unit_id }
        if (r.match_mode === 'prefix') {
          prefix.push({ attribute: attr, value: r.match_value, target })
        } else {
          let m = exact.get(attr)
          if (!m) {
            m = new Map()
            exact.set(attr, m)
          }
          m.set(r.match_value, target)
        }
      }
      prefix.sort((a, b) => b.value.length - a.value.length)
      return { exact, prefix }
    },

    async loadActiveRegionLeaders() {
      const rows = await db.execute<{ leader_oid: string; region_id: string }>(sql`
        SELECT leader_oid, region_id::text AS region_id
        FROM region_leader WHERE revoked_at IS NULL`)
      return new Map(rows.map((r) => [r.leader_oid, r.region_id]))
    },

    async loadActiveUnitOwners() {
      const rows = await db.execute<{ owner_oid: string; org_unit_id: string; region_id: string }>(sql`
        SELECT t.entra_oid AS owner_oid, ou.id::text AS org_unit_id, ou.region_id::text AS region_id
        FROM cou_owner co
        JOIN teammate t ON t.id = co.teammate_id
        JOIN org_unit ou ON ou.id = co.org_unit_id
        WHERE ${eligibleUnitOwnerPredicate(sql`co`, sql`t`, sql`ou`)}`)
      const map = new Map<string, OwnedUnit[]>()
      for (const r of rows) {
        const arr = map.get(r.owner_oid) ?? []
        arr.push({ orgUnitId: r.org_unit_id, regionId: r.region_id })
        map.set(r.owner_oid, arr)
      }
      return map
    },

    async createBillTeammate({ email, displayName, orgUnitId }) {
      const rows = await db.execute<{ id: string }>(sql`
        INSERT INTO teammate (entra_oid, email, display_name, org_unit_id, region_id, source, provisional, signed_in_at)
        VALUES ('bill:' || gen_random_uuid(), lower(${email}), ${displayName},
                ${orgUnitId}::uuid,
                (SELECT region_id FROM org_unit WHERE id = ${orgUnitId}::uuid),
                'bill', false, NULL)
        RETURNING id::text AS id`)
      return rows[0]!.id
    },

    async homeTeammate(teammateId, orgUnitId) {
      return await db.transaction(async (tx) => {
        await tx.execute(sql`SELECT 1 FROM teammate WHERE id = ${teammateId}::uuid FOR UPDATE`)
        const moved = await tx.execute<{ id: string }>(sql`
          UPDATE teammate t SET org_unit_id = ${orgUnitId}::uuid, last_sync_at = now()
          WHERE t.id = ${teammateId}::uuid AND ${rehomeSafePredicate(sql`t`)}
            AND EXISTS (SELECT 1 FROM org_unit cur WHERE cur.id = t.org_unit_id AND cur.unit_type = ${HOLDING_UNIT_TYPE})
          RETURNING t.id::text AS id`)
        if ([...moved].length === 0) return false
        await followPlacement(tx as never, teammateId)
        return true
      })
    },

    async homeTeammateIfStillDerivable(teammateId, orgUnitId, regionId) {
      return await db.transaction(async (tx) => {
        // why(security): FOR UPDATE conflicts with a credential INSERT's FOR KEY SHARE, so a session created mid-await is seen; same lock order as place-teammate.ts.
        await tx.execute(sql`SELECT 1 FROM teammate WHERE id = ${teammateId}::uuid FOR UPDATE`)
        await tx.execute(sql`SELECT 1 FROM org_unit WHERE id = ${orgUnitId}::uuid FOR SHARE`)
        const moved = await tx.execute<{ id: string }>(sql`
          UPDATE teammate t
          SET org_unit_id = ${orgUnitId}::uuid, last_sync_at = now()
          WHERE t.id = ${teammateId}::uuid
            AND t.is_active = TRUE
            AND t.region_id = ${regionId}::uuid
            AND t.org_unit_id <> ${orgUnitId}::uuid
            AND ${rehomeSafePredicate(sql`t`)}
            AND EXISTS (
              SELECT 1 FROM org_unit ou
              WHERE ou.id = ${orgUnitId}::uuid
                AND ou.region_id = ${regionId}::uuid
                AND ou.retired_at IS NULL
                AND ou.is_cost_owning_unit
            )
          RETURNING t.id::text AS id`)
        if ([...moved].length === 0) return false
        await followPlacement(tx as never, teammateId)
        return true
      })
    },

    async placeTeammateIfStillSelected({ teammateId, selectedOrgUnitId, target, provenance, actorSystem }) {
      return await db.transaction(async (tx) => {
        await tx.execute(sql`SELECT 1 FROM teammate WHERE id = ${teammateId}::uuid FOR UPDATE`)
        await tx.execute(sql`SELECT 1 FROM org_unit WHERE id = ${target.orgUnitId}::uuid FOR SHARE`)
        const targetStillValid =
          target.kind === 'unit'
            ? sql`ou.retired_at IS NULL AND ou.is_cost_owning_unit AND ou.region_id = ${target.regionId}::uuid`
            : sql`ou.unit_type = ${HOLDING_UNIT_TYPE} AND ou.code = ${UNPLACED_UNIT_CODE}
                  AND ou.region_id = ${
                    target.regionId === null
                      ? sql`(SELECT r.id FROM region r WHERE r.code = ${UNASSIGNED_REGION_CODE})`
                      : sql`${target.regionId}::uuid`
                  }`
        const still = await tx.execute<{ via: string | null; owner_oid: string | null; attribute: string | null }>(sql`
          SELECT t.metadata->>'placedVia' AS via,
                 t.metadata->>'placedOwnerOid' AS owner_oid,
                 t.metadata->>'placedAttribute' AS attribute
          FROM teammate t
          JOIN org_unit cur ON cur.id = t.org_unit_id
          WHERE t.id = ${teammateId}::uuid
            AND t.org_unit_id = ${selectedOrgUnitId}::uuid
            AND ${reenrichmentCandidatePredicate(sql`t`, sql`cur`)}
            AND EXISTS (
              SELECT 1 FROM org_unit ou
              WHERE ou.id = ${target.orgUnitId}::uuid AND ${targetStillValid}
            )`)
        const before = [...still][0]
        if (!before) return 'refused'

        const moving = target.orgUnitId !== selectedOrgUnitId
        await tx.execute(
          moving
            ? sql`UPDATE teammate SET org_unit_id = ${target.orgUnitId}::uuid, last_sync_at = now()
                  WHERE id = ${teammateId}::uuid`
            : sql`UPDATE teammate SET last_sync_at = now() WHERE id = ${teammateId}::uuid`,
        )
        await writePlacementProvenance(tx, teammateId, provenance)
        if (moving) {
          await followPlacement(tx as never, teammateId)
          await recordAuditEvent(tx as unknown as PostgresJsDatabase<Record<string, unknown>>, {
            eventType: PLACEMENT_AUDIT_EVENT,
            actorSystem,
            subjectKind: 'teammate',
            subjectId: teammateId,
            payload: {
              previousOrgUnitId: selectedOrgUnitId,
              newOrgUnitId: target.orgUnitId,
              targetKind: target.kind,
              placedVia: provenance?.via ?? null,
              sessionsRevoked: false,
            },
          })
        }
        if (!moving) {
          const after = {
            via: provenance?.via ?? null,
            owner_oid: provenance?.via === PLACED_VIA_MANAGER_CHAIN ? provenance.ownerOid : null,
            attribute: provenance && provenance.via !== PLACED_VIA_MANAGER_CHAIN ? provenance.attribute : null,
          }
          const prior = { via: before.via, owner_oid: before.owner_oid, attribute: before.attribute }
          if (prior.via !== after.via || prior.owner_oid !== after.owner_oid || prior.attribute !== after.attribute) {
            await recordAuditEvent(tx as unknown as PostgresJsDatabase<Record<string, unknown>>, {
              eventType: PLACEMENT_PROVENANCE_AUDIT_EVENT,
              actorSystem,
              subjectKind: 'teammate',
              subjectId: teammateId,
              payload: {
                orgUnitId: selectedOrgUnitId,
                before: { placedVia: prior.via, placedOwnerOid: prior.owner_oid, placedAttribute: prior.attribute },
                after: { placedVia: after.via, placedOwnerOid: after.owner_oid, placedAttribute: after.attribute },
              },
            })
          }
        }
        return moving ? 'moved' : 'provenance-only'
      })
    },

    async stampPlacementAttempt(teammateIds) {
      if (teammateIds.length === 0) return
      await db.execute(sql`
        UPDATE teammate SET last_sync_at = now()
        WHERE id IN (${sql.join(teammateIds.map((id) => sql`${id}::uuid`), sql`, `)})`)
    },

    async setPlacementProvenance(teammateId, prov) {
      await writePlacementProvenance(db, teammateId, prov)
    },

    async captureDirectorySnapshot(teammateId, snap) {
      await captureDirectorySnapshot(
        db as unknown as PostgresJsDatabase<Record<string, never>>,
        teammateId,
        snap,
      )
    },

    async replayOwedBills(teammateId, email) {
      const teammateIdSql = sql`${teammateId}::uuid`
      const dims = teammateDimensionSnapshotSql(teammateIdSql)

      return await db.transaction(async (tx) => {
        const owed = await tx.execute<{
          id: string
          actual_source: string
          tool: string
          date: string
          cost_usd: string
          input_tokens: string
          output_tokens: string
          raw_payload: unknown
          provider: string
          provider_org_id: string | null
          provider_enterprise_id: string | null
        }>(sql`
          SELECT id::text AS id, actual_source, tool, date::text AS date, cost_usd::text AS cost_usd,
                 input_tokens::text AS input_tokens, output_tokens::text AS output_tokens, raw_payload,
                 provider, provider_org_id::text AS provider_org_id, provider_enterprise_id::text AS provider_enterprise_id
          FROM pending_placement
          WHERE lower(identity_email) = lower(${email}) AND placed_at IS NULL
          FOR UPDATE
        `)
        if (owed.length === 0) return 0

        const ctx = await loadGovernanceResolutionContext(tx)
        for (const o of owed) {
          const verdict =
            o.provider === 'anthropic'
              ? resolveAnthropicVerdict(ctx, { providerOrgId: o.provider_org_id })
              : resolveGithubVerdict(ctx, {
                  providerEnterpriseId: o.provider_enterprise_id,
                  enterpriseSlug: '',
                  licenseOrg: parseActualSpendSourceOrgRef(o.actual_source).externalOrgId,
                })

          await tx.execute(sql`
            INSERT INTO actual_spend (teammate_id, date, tool, input_tokens, output_tokens, cost_usd, source, raw_payload,
              region_id, org_unit_id, cost_owning_unit_id, dimension_source,
              provider_org_id, provider_enterprise_id, governance_key_status,
              chargeback_exempt, governance_verdict_source)
            VALUES (${teammateId}::uuid, ${o.date}::date, ${o.tool}, ${o.input_tokens}::bigint, ${o.output_tokens}::bigint,
              ${o.cost_usd}::numeric, ${o.actual_source}, ${JSON.stringify(o.raw_payload)}::jsonb,
              ${dims.regionId}, ${dims.orgUnitId}, ${dims.costOwningUnitId}, ${DIMENSION_SOURCE_INGEST_SNAPSHOT},
              ${o.provider_org_id}::uuid, ${o.provider_enterprise_id}::uuid,
              ${o.provider_org_id || o.provider_enterprise_id ? 'resolved' : 'unresolved'},
              ${verdict.exempt}, ${verdict.source})
            ON CONFLICT (teammate_id, date, tool, source) DO UPDATE SET
              cost_usd = EXCLUDED.cost_usd, input_tokens = EXCLUDED.input_tokens,
              output_tokens = EXCLUDED.output_tokens, raw_payload = EXCLUDED.raw_payload, pulled_at = now(),
              provider_org_id = EXCLUDED.provider_org_id, provider_enterprise_id = EXCLUDED.provider_enterprise_id,
              governance_key_status = EXCLUDED.governance_key_status,
              chargeback_exempt = EXCLUDED.chargeback_exempt,
              governance_verdict_source = EXCLUDED.governance_verdict_source
          `)
        }

        await tx.execute(sql`
          UPDATE pending_placement SET placed_at = now()
          WHERE id IN (${sql.join(owed.map((o) => sql`${o.id}::uuid`), sql`, `)})
        `)
        // why(invariant): the replayed bills carry pulled_at = now() from transaction start; queueing the person keeps the rollup gate closed until the worker rebuilds them from a snapshot that sees this commit.
        await requestPersonRefresh(tx, [teammateId])
        return owed.length
      })
    },
  }
}

export async function enqueueOwedBill(
  db: Db,
  o: {
    provider: string
    actualSource: string
    email: string
    tool: string
    date: string
    costUsd: number
    inputTokens?: number
    outputTokens?: number
    raw?: unknown
    providerOrgId?: string | null
    providerEnterpriseId?: string | null
  },
): Promise<void> {
  await db.execute(sql`
    INSERT INTO pending_placement
      (provider, actual_source, identity_email, tool, date, cost_usd, input_tokens, output_tokens, raw_payload,
       provider_org_id, provider_enterprise_id)
    VALUES (${o.provider}, ${o.actualSource}, lower(${o.email}), ${o.tool}, ${o.date}::date,
            ${o.costUsd.toFixed(6)}::numeric, ${o.inputTokens ?? 0}::bigint, ${o.outputTokens ?? 0}::bigint,
            ${o.raw === undefined ? null : JSON.stringify(o.raw)}::jsonb,
            ${o.providerOrgId ?? null}::uuid, ${o.providerEnterpriseId ?? null}::uuid)
    ON CONFLICT (provider, actual_source, identity_email, tool, date) DO UPDATE SET
      cost_usd = EXCLUDED.cost_usd, input_tokens = EXCLUDED.input_tokens,
      output_tokens = EXCLUDED.output_tokens, raw_payload = EXCLUDED.raw_payload, last_seen_at = now(),
      provider_org_id = EXCLUDED.provider_org_id, provider_enterprise_id = EXCLUDED.provider_enterprise_id`)
}
