import { createError, defineEventHandler, getRouterParam, readValidatedBody, setResponseStatus } from 'h3'
import { and, eq, gt, sql } from 'drizzle-orm'
import { z } from 'zod'
import { getDb, schema } from '../../../../db'
import { withMachineRls } from '../../../../db/machine-rls'
import { requireOAuthBearer } from '../../../../auth/oauth-bearer'
import { assertInstanceLive, loadInstance } from '../../../../auth/instance-lifecycle'

const SidSchema = z.string().uuid()

const Body = z.object({
  claudeSessionId: z
    .string()
    .trim()
    .toLowerCase()
    .regex(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/),
})

export const REPORTS_PER_HOUR = 60

export default defineEventHandler(async (event) => {
  const parsed = SidSchema.safeParse(getRouterParam(event, 'instanceId'))
  if (!parsed.success) {
    throw createError({ statusCode: 400, statusMessage: 'Invalid instance id' })
  }
  const sid = parsed.data

  // why(security): authenticate before any instance lookup so an unknown id is not told apart from a foreign one.
  const teammate = await requireOAuthBearer(event, 'tokenscope.emit', getDb() as never, sid)

  const body = await readValidatedBody(event, (d) => Body.safeParse(d))
  if (!body.success) {
    throw createError({ statusCode: 400, statusMessage: 'Invalid claudeSessionId' })
  }
  const claudeSessionId = body.data.claudeSessionId

  await withMachineRls(teammate, async (tx) => {
    const row = await loadInstance(tx, sid, { lock: true })
    if (!row || !row.teammateId || row.teammateId !== teammate.teammateId) {
      throw createError({ statusCode: 404, statusMessage: 'Instance not found' })
    }
    assertInstanceLive(row)

    const [existing] = await tx
      .select({ one: sql<number>`1` })
      .from(schema.sessionInstanceReport)
      .where(
        and(
          eq(schema.sessionInstanceReport.instanceId, sid),
          eq(schema.sessionInstanceReport.claudeSessionId, claudeSessionId),
        ),
      )
      .limit(1)
    if (existing) return

    const [recent] = await tx
      .select({ n: sql<number>`count(*)::int` })
      .from(schema.sessionInstanceReport)
      .where(
        and(
          eq(schema.sessionInstanceReport.instanceId, sid),
          gt(schema.sessionInstanceReport.reportedAt, sql`now() - interval '1 hour'`),
        ),
      )
    if ((recent?.n ?? 0) >= REPORTS_PER_HOUR) {
      throw createError({ statusCode: 429, statusMessage: 'Too many session reports' })
    }

    await tx
      .insert(schema.sessionInstanceReport)
      .values({ claudeSessionId, instanceId: sid })
      .onConflictDoNothing()
  })

  setResponseStatus(event, 204)
  return null
})
