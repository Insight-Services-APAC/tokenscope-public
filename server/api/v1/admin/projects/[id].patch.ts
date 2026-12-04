import { defineEventHandler, createError, getRouterParam, getHeader } from 'h3'
import { readValidated } from '../../../../utils/validated-body'
import { sql, type SQL } from 'drizzle-orm'
import { z } from 'zod'
import { requireRole, requireRegionScope } from '../../../../auth/rbac'
import { assertSameOrigin } from '../../../../auth/csrf'
import { withRequestRls } from '../../../../db/request-rls'
import { recordAuditEvent } from '../../../../db/audit'
import { assertOrgUnitInRegion } from '../../../../db/org-units'
import { applyRehome, RehomePlanStale, type RehomeRange } from '../../../../governance/rehome-spend'
import { resetReportCache } from '../../../../reporting/report-cache'
import { isRealUtcDay } from '#shared/schemas/activity'
import { displayText, PROJECT_NAME_MAX } from '#shared/schemas/display-text'
import { ProjectEndDateSchema } from '#shared/schemas/project-budget'
import { assertEndDateChangeNotArchived, lockArchiveFloor } from '../../../../usage/archive-guard'
import { endDateAssignment } from '../../../../projects/end-date'
import { withStatementLimit, ADMIN_INLINE_STATEMENT_LIMIT_MS } from '../../../../db/statement-limit'
import { clientAddress } from '../../../../utils/client-address'

const MUTABLE_FIELDS = [
  'display_name',
  'client_facing_name',
  'type',
  'cost_owning_unit_id',
  'wbs_code',
  'is_authorised',
  'end_date',
] as const

const Body = z
  .object({
    display_name: displayText(PROJECT_NAME_MAX).optional(),
    client_facing_name: displayText(PROJECT_NAME_MAX).optional(),
    type: z.enum(['billable', 'pursuit', 'internal']).optional(),
    cost_owning_unit_id: z.string().uuid().optional(),
    migrate_spend: z
      .union([
        z.object({
          from: z.string().refine(isRealUtcDay, 'not a real calendar day'),
        }),
        z.object({ from: z.literal('all'), confirm_unbounded: z.literal(true) }),
      ])
      .optional(),
    migrate_expect_token: z.string().optional(),
    wbs_code: z
      .union([
        z.string().trim().max(64).regex(/^[A-Za-z0-9][A-Za-z0-9._/-]*$/, 'invalid WBS code'),
        z.literal(''),
        z.null(),
      ])
      .optional(),
    is_authorised: z.boolean().optional(),
    end_date: ProjectEndDateSchema.optional(),
  })
  .refine((d) => MUTABLE_FIELDS.some((k) => d[k] !== undefined), {
    message: 'At least one project field must be provided',
  })
  .refine((d) => d.migrate_spend === undefined || d.migrate_expect_token !== undefined, {
    message: 'migrate_spend requires migrate_expect_token from a preview',
    path: ['migrate_expect_token'],
  })

export default defineEventHandler(async (event) => {
  const caller = await requireRole(event, 'admin')
  assertSameOrigin(event)

  const parsedId = z.string().uuid().safeParse(getRouterParam(event, 'id'))
  if (!parsedId.success) {
    throw createError({
      statusCode: 400,
      statusMessage: 'Invalid project id',
      data: {
        type: 'https://tokenscope.example.com/errors/invalid-input',
        title: 'Invalid project id',
        status: 400,
        detail: 'Expected a canonical UUID in the URL path.',
      },
    })
  }
  const projectId = parsedId.data

  const body = await readValidated(event, Body)
  const ip = clientAddress(event) ?? null
  const ua = getHeader(event, 'user-agent') ?? null

  let migratedRows = 0

  const result = await withRequestRls(event, async (tx) => {
    await lockArchiveFloor(tx)
    const existing = await tx.execute<{ id: string; region_id: string; cost_owning_unit_id: string | null }>(sql`
      SELECT id::text AS id, region_id::text AS region_id,
             cost_owning_unit_id::text AS cost_owning_unit_id
      FROM project WHERE id = ${projectId}::uuid LIMIT 1
    `)
    const projectRow = [...existing][0]
    if (!projectRow) {
      throw createError({
        statusCode: 404,
        statusMessage: 'Project not found',
        data: {
          type: 'https://tokenscope.example.com/errors/not-found',
          title: 'Project not found',
          status: 404,
          detail: 'No project matches the supplied id (or RLS denied access).',
        },
      })
    }

    await requireRegionScope(event, projectRow.region_id)

    if (body.migrate_spend !== undefined && body.cost_owning_unit_id === undefined) {
      throw createError({
        statusCode: 400,
        statusMessage: 'migrate_spend requires cost_owning_unit_id',
        data: {
          type: 'https://tokenscope.example.com/errors/invalid-input',
          title: 'Nothing to migrate to',
          status: 400,
          detail:
            'migrate_spend re-homes recorded usage onto the project\'s NEW Business Unit, so cost_owning_unit_id must be supplied in the same request.',
        },
      })
    }

    if (body.cost_owning_unit_id !== undefined) {
      await assertOrgUnitInRegion(tx, {
        orgUnitId: body.cost_owning_unit_id,
        regionId: projectRow.region_id,
        mustBeActive: true,
        mustBeCostOwning: true,
        statusMessage: 'cost_owning_unit_id is not an active Business Unit in this region',
        data: {
          type: 'https://tokenscope.example.com/errors/unprocessable',
          title: 'Invalid Business Unit',
          status: 422,
          detail:
            'cost_owning_unit_id must reference an active (not retired) org unit in the project\'s region.',
        },
      })
    }

    if (body.end_date !== undefined) await assertEndDateChangeNotArchived(tx, projectId, body.end_date)

    const sets: SQL[] = []
    const changed: Record<string, unknown> = {}
    if (body.display_name !== undefined) {
      sets.push(sql`display_name = ${body.display_name}`)
      changed.display_name = body.display_name
    }
    if (body.client_facing_name !== undefined) {
      sets.push(sql`client_facing_name = ${body.client_facing_name}`)
      changed.client_facing_name = body.client_facing_name
    }
    if (body.wbs_code !== undefined) {
      const wbs = body.wbs_code ? body.wbs_code : null
      sets.push(wbs === null ? sql`wbs_code = NULL` : sql`wbs_code = ${wbs}`)
      changed.wbs_code = wbs
    }
    if (body.type !== undefined) {
      sets.push(sql`type = ${body.type}`)
      changed.type = body.type
    }
    if (body.cost_owning_unit_id !== undefined) {
      sets.push(sql`cost_owning_unit_id = ${body.cost_owning_unit_id}::uuid`)
      changed.cost_owning_unit_id = body.cost_owning_unit_id
    }
    if (body.is_authorised !== undefined) {
      sets.push(sql`is_authorised = ${body.is_authorised}`)
      changed.is_authorised = body.is_authorised
    }
    if (body.end_date !== undefined) {
      sets.push(endDateAssignment(body.end_date))
      changed.end_date = body.end_date
    }

    const updated = await tx.execute<{
      id: string
      code: string
      display_name: string
      type: string
      cost_owning_unit_id: string
      is_authorised: boolean
      end_date: string | null
    }>(sql`
      UPDATE project
      SET ${sql.join(sets, sql`, `)}
      WHERE id = ${projectId}::uuid
      RETURNING id::text AS id, code, display_name, type,
                cost_owning_unit_id::text AS cost_owning_unit_id, is_authorised,
                end_date::text AS end_date
    `)
    const updatedRow = [...updated][0]!

    let migrated: Awaited<ReturnType<typeof applyRehome>> | null = null
    if (body.migrate_spend !== undefined) {
      try {
        migrated = await withStatementLimit(tx, ADMIN_INLINE_STATEMENT_LIMIT_MS, () =>
          applyRehome(tx, {
            projectId,
            toCostOwningUnitId: body.cost_owning_unit_id!,
            range: body.migrate_spend as RehomeRange,
            expectToken: body.migrate_expect_token,
          }),
        )
      } catch (e) {
        if (e instanceof RehomePlanStale) {
          const alreadyThere = e.current.totalRows === 0 && e.current.refused.length === 0
          throw createError({
            statusCode: 409,
            statusMessage: 'Migration preview is stale',
            data: {
              type: 'https://tokenscope.example.com/errors/conflict',
              title: alreadyThere ? 'That spend has already moved' : 'The spend to migrate changed',
              status: 409,
              detail: alreadyThere
                ? 'Every record in that range is already on the new Business Unit, so there was nothing left to move and nothing was applied. If an earlier attempt appeared to time out, it did land.'
                : 'Usage was recorded, moved or closed since the preview, so the migration was not applied. Re-check the figures and confirm again.',
              current_plan: e.current,
            },
          })
        }
        throw e
      }
      migratedRows = migrated?.updated ?? 0
    }

    await recordAuditEvent(tx, {
      eventType: 'project-updated',
      actorTeammateId: caller.teammateId,
      subjectKind: 'project',
      subjectId: projectId,
      payload: {
        region_id: projectRow.region_id,
        changed,
        ...(migrated
          ? {
              migrate_spend: {
                from_cost_owning_units: migrated.fromCostOwningUnits,
                project_from_cost_owning_unit_id: projectRow.cost_owning_unit_id,
                to_cost_owning_unit_id: body.cost_owning_unit_id,
                range: body.migrate_spend,
                rows_updated: migrated.updated,
                usd_moved: migrated.appliedUsd,
                usd_planned: migrated.totalUsd,
                periods_affected: migrated.affected.map((p) => p.periodMonth),
                periods_refused: migrated.refused,
                days_affected: migrated.affectedDays,
              },
            }
          : {}),
      },
      ipAddress: ip,
      userAgent: ua,
    })

    return {
      id: updatedRow.id,
      code: updatedRow.code,
      display_name: updatedRow.display_name,
      type: updatedRow.type,
      cost_owning_unit_id: updatedRow.cost_owning_unit_id,
      is_authorised: updatedRow.is_authorised,
      end_date: updatedRow.end_date,
      ...(migrated
        ? {
            migrated: {
              rows_updated: migrated.updated,
              usd_moved: migrated.appliedUsd,
              periods_affected: migrated.affected,
              periods_refused: migrated.refused,
            },
          }
        : {}),
    }
  })

  if (migratedRows > 0) resetReportCache()

  return result
})
