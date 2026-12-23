import { createHash } from 'node:crypto'
import { createError } from 'h3'
import { sql } from 'drizzle-orm'
import type { PostgresJsDatabase } from 'drizzle-orm/postgres-js'
import type * as schema from '../../drizzle/schema'
import { allocation, project } from '../../drizzle/schema'
import { recordAuditEvent, type AuditActor } from '../db/audit'
import { ensureRealIdentity, isUntiedOid } from '../auth/ensure-real-identity'
import { assertOrgUnitInRegion } from '../db/org-units'
import { translatePgConstraintError } from '../utils/pg-constraint-error'
import type { ProjectCreatorActor } from '../auth/org-roles'
import { z } from 'zod'
import {
  BudgetInputSchema,
  IsoInstantSchema,
  ProjectCodeSchema,
  ProjectNameSchema,
  ProjectTypeSchema,
  WbsCodeSchema,
  type BudgetInput,
} from './schemas'

export const CreateProjectBodySchema = z.object({
  code: ProjectCodeSchema,
  display_name: ProjectNameSchema,
  type: ProjectTypeSchema,
  region_id: z.string().uuid(),
  cost_owning_unit_id: z.string().uuid(),
  wbs_code: WbsCodeSchema.optional(),
  end_date: IsoInstantSchema.optional(),
  pm_teammate_id: z.string().uuid().optional(),
  budget: BudgetInputSchema.optional(),
  allow_burned_code: z.boolean().optional(),
})

type Tx = PostgresJsDatabase<typeof schema>

export type CreateProjectSource = 'admin' | 'pmo' | 'mcp' | `request:${string}` | `connector:${string}`

export interface CreateProjectInput {
  code: string
  display_name: string
  type: 'billable' | 'pursuit' | 'internal'
  region_id: string
  cost_owning_unit_id: string
  wbs_code?: string | null
  end_date?: string | null
  pm_teammate_id?: string | null
  budget?: BudgetInput | null
  allow_burned_code?: boolean
}

export interface CreateProjectContext {
  source: CreateProjectSource
  ipAddress?: string | null
  userAgent?: string | null
}

export interface CreateProjectResult {
  project: { id: string; code: string; isOnboarded: boolean }
  allocation: { id: string } | null
  pmAssignmentId: string | null
  pmTeammateId: string | null
}

function problem(statusCode: number, title: string, detail: string): never {
  throw createError({
    statusCode,
    statusMessage: title,
    data: {
      type: `https://tokenscope.example.com/errors/${statusCode === 409 ? 'conflict' : 'unprocessable'}`,
      title,
      status: statusCode,
      detail,
    },
  })
}

function auditActor(actor: ProjectCreatorActor): AuditActor {
  return actor.kind === 'teammate'
    ? { actorTeammateId: actor.teammateId }
    : { actorSystem: `connector:${actor.connectorId}` }
}

// why(security): a project given to a bare address would pass to whoever holds that address at the first sign-in, so an admin's pick is tied to a directory account; anyone else can only pick a person who has one.
async function assignableManager(
  tx: Tx,
  teammateId: string,
  actor: ProjectCreatorActor,
  source: CreateProjectSource,
): Promise<{ id: string; email: string }> {
  const rows = await tx.execute<{ email: string; is_active: boolean; provisional: boolean; entra_oid: string }>(sql`
    SELECT email, is_active, provisional, entra_oid FROM teammate WHERE id = ${teammateId}::uuid LIMIT 1
  `)
  const row = [...rows][0]
  if (!row || !row.is_active || row.provisional) {
    problem(422, 'Invalid project manager', 'The project manager must be an existing, active teammate.')
  }
  if (!isUntiedOid(row.entra_oid)) return { id: teammateId, email: row.email }
  if (source === 'pmo' || actor.kind !== 'teammate') {
    problem(422, 'Invalid project manager', 'This person has not signed in to TokenScope yet. Pick someone who has, or ask an admin to add them.')
  }
  const real = await ensureRealIdentity(tx, teammateId, actor.teammateId, 'project-create')
  return { id: real.teammateId, email: real.email }
}

export async function createProject(
  tx: Tx,
  actor: ProjectCreatorActor,
  input: CreateProjectInput,
  ctx: CreateProjectContext,
): Promise<CreateProjectResult> {
  const actorTeammateId = actor.kind === 'teammate' ? actor.teammateId : null
  const audit = { ...auditActor(actor), ipAddress: ctx.ipAddress ?? null, userAgent: ctx.userAgent ?? null }

  await assertOrgUnitInRegion(tx, {
    orgUnitId: input.cost_owning_unit_id,
    regionId: input.region_id,
    mustBeActive: true,
    mustBeCostOwning: true,
    statusMessage: 'cost_owning_unit_id is not an active Business Unit in this region',
    data: {
      type: 'https://tokenscope.example.com/errors/unprocessable',
      title: 'Invalid Business Unit',
      status: 422,
      detail: 'cost_owning_unit_id must reference an active Business Unit in the project\'s region.',
    },
  })

  const dupe = await tx.execute<{ id: string }>(sql`
    SELECT id::text AS id FROM project WHERE code = ${input.code} LIMIT 1
  `)
  if ([...dupe][0]) {
    throw createError({ statusCode: 409, statusMessage: `Project code '${input.code}' already exists` })
  }

  if (!input.allow_burned_code) {
    const burned = await tx.execute<{ id: string }>(sql`
      SELECT id::text AS id FROM audit_event
       WHERE event_type = 'project-deleted'
         AND payload->>'code' = ${input.code}
         AND (payload->>'had_attribution') = 'true'
       LIMIT 1
    `)
    if ([...burned][0]) {
      problem(
        409,
        'Project code is burned',
        `Code '${input.code}' previously belonged to a project that accrued attributed spend; reusing it would silently re-attribute that history. Choose a new code, or set allow_burned_code to override (typo recovery).`,
      )
    }
  }

  const pm = input.pm_teammate_id ? await assignableManager(tx, input.pm_teammate_id, actor, ctx.source) : null

  let created: { id: string; code: string } | undefined
  try {
    ;[created] = await tx
      .insert(project)
      .values({
        code: input.code,
        codeHash: createHash('sha256').update(input.code).digest('hex'),
        displayName: input.display_name,
        type: input.type,
        regionId: input.region_id,
        costOwningUnitId: input.cost_owning_unit_id,
        wbsCode: input.wbs_code ? input.wbs_code : null,
        endDate: input.end_date ? new Date(input.end_date) : null,
        isAuthorised: true,
        isOnboarded: !!input.budget,
        allocationMode: 'shared_pool',
        source: 'manual',
      })
      .returning({ id: project.id, code: project.code })
  } catch (err: unknown) {
    translatePgConstraintError(err, {
      '23505': {
        title: `Project code '${input.code}' already exists`,
        detail: 'A project with this code was created concurrently. Choose another code.',
      },
    })
  }
  const projectId = created!.id

  await recordAuditEvent(tx, {
    ...audit,
    eventType: 'project-created',
    subjectKind: 'project',
    subjectId: projectId,
    payload: {
      code: input.code,
      display_name: input.display_name,
      type: input.type,
      region_id: input.region_id,
      cost_owning_unit_id: input.cost_owning_unit_id,
      source: ctx.source,
      ...(pm ? { pm_teammate_id: pm.id } : {}),
      ...(input.end_date ? { end_date: input.end_date } : {}),
      ...(input.allow_burned_code ? { allow_burned_code: true } : {}),
    },
  })

  let pmAssignmentId: string | null = null
  if (pm) {
    const rows = await tx.execute<{ id: string }>(sql`
      INSERT INTO project_assignment (project_id, teammate_id, effective, role, source)
      VALUES (${projectId}::uuid, ${pm.id}::uuid, tstzrange(now(), NULL, '[)'), 'manager', 'manual')
      RETURNING id::text AS id
    `)
    pmAssignmentId = [...rows][0]!.id
    await recordAuditEvent(tx, {
      ...audit,
      eventType: 'project-member-added',
      subjectKind: 'project',
      subjectId: projectId,
      payload: { teammate_id: pm.id, email: pm.email, role: 'manager', source: ctx.source },
    })
  }

  let baseline: { id: string } | null = null
  if (input.budget) {
    const effective = `[${input.budget.from},${input.budget.to})`
    const evt = await recordAuditEvent(tx, {
      ...audit,
      eventType: 'allocation-created',
      subjectKind: 'project',
      subjectId: projectId,
      payload: { budget_usd: input.budget.amount_usd, effective, scope: 'project-pool', source: ctx.source },
    })
    const [row] = await tx
      .insert(allocation)
      .values({
        scopeType: 'project',
        scopeId: projectId,
        teammateId: null,
        budgetUsd: input.budget.amount_usd,
        effective,
        allocationKind: 'baseline',
        createdBy: actorTeammateId,
        auditEventId: evt.id,
        createdEventId: evt.id,
        source: 'manual',
      })
      .returning({ id: allocation.id })
    baseline = { id: row!.id }
  }

  return {
    project: { id: projectId, code: created!.code, isOnboarded: !!input.budget },
    allocation: baseline,
    pmAssignmentId,
    pmTeammateId: pm?.id ?? null,
  }
}
