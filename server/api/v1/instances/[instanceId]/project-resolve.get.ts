import { createError, defineEventHandler, getRouterParam, getQuery } from 'h3'
import { eq } from 'drizzle-orm'
import { z } from 'zod'
import { getDb, schema } from '../../../../db'
import { withMachineRls } from '../../../../db/machine-rls'
import { requireOAuthBearer } from '../../../../auth/oauth-bearer'
import { resolveRepoProject, getMyProjects } from '../../../../utils/me-queries'

const SidSchema = z.string().uuid()
const CodeHashSchema = z.string().regex(/^[0-9a-f]{64}$/, 'code_hash must be 64 lowercase hex chars')

export default defineEventHandler(async (event) => {
  const parsedSid = SidSchema.safeParse(getRouterParam(event, 'instanceId'))
  if (!parsedSid.success) {
    throw createError({ statusCode: 400, statusMessage: 'Invalid instance id' })
  }
  const sid = parsedSid.data

  const parsedHash = CodeHashSchema.safeParse(getQuery(event).code_hash)
  if (!parsedHash.success) {
    throw createError({ statusCode: 400, statusMessage: 'Invalid code_hash' })
  }
  const codeHash = parsedHash.data

  // why(security): authenticate before any instance lookup so an unknown id is not told apart from a foreign one.
  const teammate = await requireOAuthBearer(event, 'tokenscope.emit', getDb() as never, sid)

  return await withMachineRls(teammate, async (tx) => {
    const [row] = await tx
      .select({
        instanceId: schema.instanceAttestation.instanceId,
        teammateId: schema.instanceAttestation.teammateId,
      })
      .from(schema.instanceAttestation)
      .where(eq(schema.instanceAttestation.instanceId, sid))
      .limit(1)

    if (!row || !row.teammateId || row.teammateId !== teammate.teammateId) {
      throw createError({ statusCode: 404, statusMessage: 'Instance not found' })
    }

    const project = await resolveRepoProject(tx as never, teammate.teammateId, { codeHash })
    if (project) {
      return {
        instance_id: sid,
        code_hash: codeHash,
        billable: true,
        project: { id: project.id, code: project.code, display_name: project.display_name, type: project.type },
      }
    }

    const yourProjects = await getMyProjects(tx as never, teammate.teammateId)
    return {
      instance_id: sid,
      code_hash: codeHash,
      billable: false,
      your_projects: yourProjects.map((p) => ({ id: p.id, code: p.code, display_name: p.display_name, type: p.type })),
    }
  })
})
