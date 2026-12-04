import { createError, getHeader } from 'h3'
import { sql } from 'drizzle-orm'
import { requireRole } from '../../../../auth/rbac'
import { assertSameOrigin } from '../../../../auth/csrf'
import { withRequestRls } from '../../../../db/request-rls'
import { recordAuditEvent } from '../../../../db/audit'
import { requireUuidParam } from '../../../../utils/require-uuid-param'
import { translatePgConstraintError } from '../../../../utils/pg-constraint-error'
import { pgErrorTable } from '../../../../db/pg-error'
import { UNPLACED_UNIT_CODE } from '../../../../../shared/placement/holding-nodes'
import { defineDecisionWritingHandler } from '../../../../reconciliation/open-decisions-refresh'
import { clientAddress } from '../../../../utils/client-address'

export default defineDecisionWritingHandler(async (event) => {
  const caller = await requireRole(event, 'platform-admin')
  assertSameOrigin(event)

  const regionId = requireUuidParam(event, 'id', 'region id')

  const ip = clientAddress(event) ?? null
  const ua = getHeader(event, 'user-agent') ?? null

  return await withRequestRls(event, async (tx) => {
    const existing = await tx.execute<{ id: string; code: string }>(sql`
      SELECT id::text AS id, code FROM region WHERE id = ${regionId}::uuid LIMIT 1
    `)
    const regionRow = [...existing][0]
    if (!regionRow) {
      throw createError({
        statusCode: 404,
        statusMessage: 'Region not found',
        data: {
          type: 'https://tokenscope.example.com/errors/not-found',
          title: 'Region not found',
          status: 404,
          detail: 'No region matches the supplied id.',
        },
      })
    }

    const counts = await tx.execute<{
      org_units: string
      teammates: string
      projects: string
      activity_types: string
      attribution_records: string
      instance_attestations: string
      region_rules: string
      region_leaders: string
      allocations: string
    }>(sql`
      SELECT
        (SELECT COUNT(*) FROM org_unit WHERE region_id = ${regionId}::uuid
           AND NOT (code = ${UNPLACED_UNIT_CODE} OR (code = 'default' AND parent_id IS NULL)))::text AS org_units,
        (SELECT COUNT(*) FROM teammate WHERE region_id = ${regionId}::uuid)::text AS teammates,
        (SELECT COUNT(*) FROM project WHERE region_id = ${regionId}::uuid)::text AS projects,
        (SELECT COUNT(*) FROM activity_type WHERE region_id = ${regionId}::uuid)::text AS activity_types,
        (SELECT COUNT(*) FROM attribution_record WHERE region_id = ${regionId}::uuid)::text AS attribution_records,
        (SELECT COUNT(*) FROM instance_attestation WHERE region_id = ${regionId}::uuid)::text AS instance_attestations,
        (SELECT COUNT(*) FROM directory_region_rule WHERE region_id = ${regionId}::uuid)::text AS region_rules,
        (SELECT COUNT(*) FROM region_leader WHERE region_id = ${regionId}::uuid)::text AS region_leaders,
        (SELECT COUNT(*) FROM allocation
          WHERE (scope_type = 'region' AND scope_id = ${regionId}::uuid)
             OR (scope_type = 'cou' AND scope_id IN (SELECT id FROM org_unit WHERE region_id = ${regionId}::uuid)))::text AS allocations
    `)
    const c = [...counts][0]!
    const orgUnits = Number(c.org_units)
    const teammates = Number(c.teammates)
    const projects = Number(c.projects)
    const activityTypes = Number(c.activity_types)
    const attributionRecords = Number(c.attribution_records)
    const instanceAttestations = Number(c.instance_attestations)
    const regionRules = Number(c.region_rules)
    const regionLeaders = Number(c.region_leaders)
    const allocations = Number(c.allocations)
    const total =
      orgUnits +
      teammates +
      projects +
      activityTypes +
      attributionRecords +
      instanceAttestations +
      regionRules +
      regionLeaders +
      allocations

    if (total > 0) {
      throw createError({
        statusCode: 409,
        statusMessage: 'Region is not empty',
        data: {
          type: 'https://tokenscope.example.com/errors/conflict',
          title: 'Region is not empty',
          status: 409,
          detail:
            `Region has ${orgUnits} org units, ${teammates} teammates, ${projects} projects, ` +
            `${activityTypes} activity types, ${attributionRecords} attribution records, ` +
            `${instanceAttestations} instances, ${regionRules} region rules, ` +
            `${regionLeaders} region leaders, ${allocations} budgets — reassign or remove them first.`,
        },
      })
    }

    try {
      await tx.execute(sql`DELETE FROM org_unit WHERE region_id = ${regionId}::uuid AND parent_id IS NOT NULL`)
      await tx.execute(sql`DELETE FROM org_unit WHERE region_id = ${regionId}::uuid`)
      await tx.execute(sql`DELETE FROM region WHERE id = ${regionId}::uuid`)
    } catch (err: unknown) {
      const table = pgErrorTable(err)
      translatePgConstraintError(err, {
        '23503': {
          title: 'Region is still referenced',
          detail: `${table ? `A ${table} row` : 'Something'} still points at this region or one of its own units. Reassign or remove it first, then retry.`,
        },
      })
    }

    await recordAuditEvent(tx, {
      eventType: 'region-deleted',
      actorTeammateId: caller.teammateId,
      subjectKind: 'region',
      subjectId: regionId,
      payload: {
        code: regionRow.code,
      },
      ipAddress: ip,
      userAgent: ua,
    })

    return { id: regionId, deleted: true }
  })
})
