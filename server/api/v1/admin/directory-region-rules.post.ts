import { getHeader } from 'h3'
import { readValidated } from '../../../utils/validated-body'
import { sql } from 'drizzle-orm'
import { requireRole } from '../../../auth/rbac'
import { assertSameOrigin } from '../../../auth/csrf'
import { withRequestRls } from '../../../db/request-rls'
import { recordAuditEvent } from '../../../db/audit'
import { advisoryXactLock } from '../../../db/advisory-lock'
import { resolveDirectoryRuleTarget } from '../../../reconciliation/directory-rule-target'
import { normalizeMatchValue } from '../../../../shared/placement/region-attributes'
import { DirectoryRegionRuleBody as Body } from '../../../../shared/schemas/directory-region-rule'
import { defineDecisionWritingHandler } from '../../../reconciliation/open-decisions-refresh'
import { clientAddress } from '../../../utils/client-address'

export default defineDecisionWritingHandler(async (event) => {
  const caller = await requireRole(event, 'platform-admin')
  assertSameOrigin(event)
  const body = await readValidated(event, Body)
  const matchValue = normalizeMatchValue(body.match_value)
  const ip = clientAddress(event) ?? null
  const ua = getHeader(event, 'user-agent') ?? null

  return await withRequestRls(event, async (tx) => {
    await tx.execute(advisoryXactLock('directoryRule', `${body.attribute}:${matchValue}`))

    const { regionId, regionCode, orgUnitId } = await resolveDirectoryRuleTarget(tx, body)

    const existingRows = await tx.execute<{ id: string; region_id: string; org_unit_id: string | null }>(sql`
      SELECT id::text AS id, region_id::text AS region_id, org_unit_id::text AS org_unit_id
      FROM directory_region_rule
      WHERE attribute = ${body.attribute} AND match_value = ${matchValue}
      LIMIT 1 FOR UPDATE
    `)
    const existing = [...existingRows][0]
    const upserted = await tx.execute<{ id: string }>(sql`
      INSERT INTO directory_region_rule (attribute, match_mode, match_value, match_value_raw, region_id, org_unit_id, created_by, created_at)
      VALUES (${body.attribute}, ${body.match_mode}, ${matchValue}, ${body.match_value.trim()}, ${regionId}::uuid, ${orgUnitId}::uuid, ${caller.teammateId}::uuid, now())
      ON CONFLICT (attribute, match_value) DO UPDATE
        SET region_id = EXCLUDED.region_id,
            org_unit_id = EXCLUDED.org_unit_id,
            match_mode = EXCLUDED.match_mode,
            match_value_raw = EXCLUDED.match_value_raw,
            updated_at = now()
      RETURNING id::text AS id
    `)
    const row = [...upserted][0]!

    await recordAuditEvent(tx, {
      eventType: 'region-rule-set',
      actorTeammateId: caller.teammateId,
      subjectKind: 'directory_region_rule',
      subjectId: row.id,
      payload: {
        attribute: body.attribute,
        match_mode: body.match_mode,
        match_value: matchValue,
        region_id: regionId,
        region_code: regionCode,
        org_unit_id: orgUnitId,
        previous_region_id: existing?.region_id ?? null,
        previous_org_unit_id: existing?.org_unit_id ?? null,
      },
      ipAddress: ip,
      userAgent: ua,
    })

    return {
      id: row.id,
      attribute: body.attribute,
      match_mode: body.match_mode,
      match_value: matchValue,
      match_value_raw: body.match_value.trim(),
      region_id: regionId,
      region_code: regionCode,
      org_unit_id: orgUnitId,
    }
  })
})
