import { defineEventHandler, createError, getQuery } from 'h3'
import { z } from 'zod'
import { sql } from 'drizzle-orm'
import { isRealUtcDay } from '#shared/schemas/activity'
import { requireSystemClient, withSystemClientRls, auditSystemCall, auditFailedSystemCall, requestSource } from '../../../system-access/credential'
import { buildProjectCostFeed } from '../../../system-access/project-costs'
import { requestClock } from '../../../utils/request-clock'
import { FEED_DEFAULT_PAGE, FEED_MAX_PAGE, FEED_MAX_WINDOW_DAYS } from '../../../../shared/system-access/types'

const UtcDay = z
  .string()
  .regex(/^\d{4}-\d{2}-\d{2}$/)
  .refine(isRealUtcDay, { message: 'not a real calendar day' })

const Query = z.object({
  from: UtcDay,
  to: UtcDay,
  after: z.string().min(1).max(120).optional(),
  project: z.string().min(1).max(120).optional(),
  limit: z.coerce.number().int().min(1).max(FEED_MAX_PAGE).default(FEED_DEFAULT_PAGE),
})

const DAY_MS = 86_400_000

function invalid(detail: string): never {
  throw createError({
    statusCode: 400,
    statusMessage: detail,
    data: { type: 'https://tokenscope.example.com/errors/validation', title: 'Invalid request', status: 400, detail },
  })
}

export default defineEventHandler(async (event) => {
  const client = await requireSystemClient(event)
  const { ip, ua } = requestSource(event)
  const clock = requestClock(event)

  const parsed = Query.safeParse(getQuery(event))
  if (!parsed.success) {
    const issue = parsed.error.issues[0]
    const detail = `${issue?.path.join('.') ?? 'query'}: ${issue?.message ?? 'invalid'}`
    await auditSystemCall(client, { eventType: 'system-client-denied', payload: { reason: 'bad-request', detail }, ip, ua })
    invalid(detail)
  }
  const q = parsed.data
  const days = (Date.parse(`${q.to}T00:00:00.000Z`) - Date.parse(`${q.from}T00:00:00.000Z`)) / DAY_MS
  if (days < 1 || days > FEED_MAX_WINDOW_DAYS) {
    const detail = `to must be after from, at most ${FEED_MAX_WINDOW_DAYS} days apart (to is the first day left out).`
    await auditSystemCall(client, { eventType: 'system-client-denied', payload: { reason: 'bad-window', from: q.from, to: q.to }, ip, ua })
    invalid(detail)
  }

  // why(invariant): the feed reads several tables in several statements; one repeatable-read snapshot keeps the billed, attributed and settled figures from straddling a rollup or bill commit. The last_used_at write is its own transaction below: a repeatable-read UPDATE of a row a concurrent call just touched would fail to serialise.
  const body = await auditFailedSystemCall(
    client,
    { payload: { path: event.path.split('?')[0], from: q.from, to: q.to, project: q.project ?? null }, ip, ua },
    async () => {
      const feed = await withSystemClientRls(
        client,
        (tx) =>
          buildProjectCostFeed(tx, client.scope, {
            from: q.from,
            to: q.to,
            after: q.after ?? null,
            limit: q.limit,
            project: q.project ?? null,
            now: new Date(clock.now),
          }),
        { isolationLevel: 'repeatable read' },
      )
      // why(invariant): calls can finish out of order; last_used_at only ever moves forward.
      await withSystemClientRls(client, (tx) =>
        tx.execute(
          sql`UPDATE system_client SET last_used_at = GREATEST(COALESCE(last_used_at, ${clock.now}::timestamptz), ${clock.now}::timestamptz) WHERE id = ${client.id}::uuid`,
        ),
      )
      return feed
    },
  )

  await auditSystemCall(client, {
    eventType: 'system-client-read',
    payload: {
      path: event.path.split('?')[0],
      from: q.from,
      to: q.to,
      project: q.project ?? null,
      after: q.after ?? null,
      projects_returned: body.projects.length,
    },
    ip,
    ua,
  })
  return body
})
