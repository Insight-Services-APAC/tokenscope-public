import { createError, defineEventHandler, getValidatedQuery } from 'h3'
import { sql } from 'drizzle-orm'
import { z } from 'zod'
import { requireRole } from '../../../auth/rbac'
import { isPlatformAdmin } from '../../../../shared/auth/roles'
import { withRequestRls } from '../../../db/request-rls'
import { LIKE_ESCAPE, escapeLikeLiteral } from '../../../utils/sql-like'
import { OVER_EMISSION_REASON_API_UNCORROBORATED } from '../../../usage/over-emission-detection'

const Query = z.object({
  limit: z.coerce.number().int().min(1).max(50).default(25),
  after: z.string().regex(/^\d{1,6}$/).optional(),
  q: z.string().trim().max(120).optional(),
})

export interface UsageFlagSession {
  conversation_id: string
  cost_usd: string
  tokens: number
  first_event: string
  last_event: string
}
export interface UsageFlag {
  id: string
  day: string
  tool: string
  otel_usd: string
  api_usd: string
  over_usd: string
  escalated_by: 'teammate' | 'system'
  escalated_at: string
  region: string | null
  sessions: UsageFlagSession[]
}
export interface UsageFlagPerson {
  key: string
  teammate_id: string
  name: string
  email: string
  over_usd: string
  flags: UsageFlag[]
}

export default defineEventHandler(async (event) => {
  const session = await requireRole(event, 'admin')
  const scope = isPlatformAdmin(session.role) ? sql`TRUE` : sql`oe.region_id = ${session.regionId}::uuid`
  const query = await getValidatedQuery(event, (d) => {
    const r = Query.safeParse(d)
    if (!r.success) throw createError({ statusCode: 400, statusMessage: 'Invalid query' })
    return r.data
  })
  const offset = query.after ? Number(query.after) : 0
  const like = query.q ? `%${escapeLikeLiteral(query.q)}%` : null

  return await withRequestRls(event, async (tx) => {
    const people = [
      ...(await tx.execute<{
        page: boolean; teammate_id: string; name: string; email: string; over_usd: string
        latest: string; total: number; matched: number; total_usd: string
      }>(sql`
        WITH f AS (
          SELECT oe.teammate_id, oe.over_usd, oe.resolved_at
            FROM over_emission oe
           WHERE oe.state = 'escalated' AND oe.reason = ${OVER_EMISSION_REASON_API_UNCORROBORATED} AND ${scope}
        ), p AS (
          SELECT f.teammate_id, SUM(f.over_usd) AS over_usd, MAX(f.resolved_at) AS latest
            FROM f GROUP BY f.teammate_id
        ), named AS (
          SELECT p.*, COALESCE(NULLIF(t.display_name, ''), t.email) AS name, t.email,
                 (${like}::text IS NULL OR t.display_name ILIKE ${like} ESCAPE ${LIKE_ESCAPE}
                    OR t.email ILIKE ${like} ESCAPE ${LIKE_ESCAPE}) AS hit
            FROM p JOIN teammate t ON t.id = p.teammate_id
        )
        SELECT * FROM (
          SELECT false AS page, NULL::text AS teammate_id, NULL::text AS name, NULL::text AS email,
                 NULL::text AS over_usd, NULL::text AS latest,
                 (SELECT COUNT(*) FROM named)::int AS total,
                 (SELECT COUNT(*) FROM named WHERE hit)::int AS matched,
                 (SELECT COALESCE(SUM(over_usd), 0) FROM named)::text AS total_usd
        ) totals
        UNION ALL
        SELECT * FROM (
          SELECT true, n.teammate_id::text, n.name, n.email, n.over_usd::text, n.latest::text, 0, 0, '0'
            FROM named n
           WHERE n.hit
           ORDER BY n.latest DESC, n.teammate_id
           LIMIT ${query.limit + 1} OFFSET ${offset}
        ) rows
      `)),
    ]
    const totals = people.find((p) => !p.page)
    const listed = people
      .filter((p) => p.page)
      .sort((a, b) => (a.latest === b.latest ? (a.teammate_id < b.teammate_id ? -1 : 1) : a.latest < b.latest ? 1 : -1))
    const more = listed.length > query.limit
    const pageRows = listed.slice(0, query.limit)
    const total = totals?.total ?? 0
    const matched = totals?.matched ?? 0
    const totalUsd = Number(totals?.total_usd ?? 0)

    const ids = pageRows.map((p) => p.teammate_id)
    const flags = ids.length
      ? [
          ...(await tx.execute<{
            id: string; teammate_id: string; day: string; tool: string
            otel_usd: string; api_usd: string; over_usd: string; by_system: boolean; escalated_at: string; region: string | null
          }>(sql`
            SELECT oe.id::text AS id, oe.teammate_id::text AS teammate_id, oe.day::text AS day, oe.tool,
                   oe.otel_usd::text AS otel_usd, oe.api_usd::text AS api_usd, oe.over_usd::text AS over_usd,
                   oe.resolved_by IS NULL AS by_system,
                   to_char(oe.resolved_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"') AS escalated_at,
                   rg.display_name AS region
              FROM over_emission oe
              LEFT JOIN region rg ON rg.id = oe.region_id
             WHERE oe.state = 'escalated' AND oe.reason = ${OVER_EMISSION_REASON_API_UNCORROBORATED} AND ${scope}
               AND oe.teammate_id = ANY(${sql.param(ids)}::uuid[])
             ORDER BY oe.day DESC
          `)),
        ]
      : []
    const sessions = flags.length
      ? [
          ...(await tx.execute<{
            teammate_id: string; day: string; tool: string; conversation_id: string
            cost_usd: string; tokens: string; first_event: string; last_event: string
          }>(sql`
            SELECT ar.teammate_id::text AS teammate_id, (ar.ts_event AT TIME ZONE 'UTC')::date::text AS day, ar.tool,
                   COALESCE(ar.claude_session_id, ar.instance_id::text) AS conversation_id,
                   SUM(ar.cost_usd)::text AS cost_usd, SUM(ar.tokens)::text AS tokens,
                   MIN(ar.ts_event)::text AS first_event, MAX(ar.ts_event)::text AS last_event
              FROM attribution_record ar
              JOIN (SELECT DISTINCT teammate_id, day FROM over_emission
                     WHERE id = ANY(${sql.param(flags.map((f) => f.id))}::uuid[])) c
                ON c.teammate_id = ar.teammate_id
               AND ar.ts_event >= c.day::timestamp AT TIME ZONE 'UTC'
               AND ar.ts_event < (c.day + 1)::timestamp AT TIME ZONE 'UTC'
             WHERE NOT EXISTS (
                     SELECT 1 FROM session_quarantine sq
                      WHERE sq.teammate_id = ar.teammate_id
                        AND sq.conversation_id = COALESCE(ar.claude_session_id, ar.instance_id::text)
                        AND sq.resolved_at IS NULL AND sq.reason = 'api-uncorroborated')
             GROUP BY ar.teammate_id, (ar.ts_event AT TIME ZONE 'UTC')::date, ar.tool,
                      COALESCE(ar.claude_session_id, ar.instance_id::text)
             ORDER BY SUM(ar.cost_usd) DESC
          `)),
        ]
      : []

    const sessKey = (t: string, d: string, tool: string) => `${t}|${d}|${tool}`
    const byCell = new Map<string, UsageFlagSession[]>()
    for (const s of sessions) {
      const k = sessKey(s.teammate_id, s.day, s.tool)
      const arr = byCell.get(k) ?? []
      arr.push({
        conversation_id: s.conversation_id,
        cost_usd: Number(s.cost_usd).toFixed(2),
        tokens: Number(s.tokens),
        first_event: s.first_event,
        last_event: s.last_event,
      })
      byCell.set(k, arr)
    }
    const rows: UsageFlagPerson[] = pageRows.map((p) => ({
      key: p.teammate_id,
      teammate_id: p.teammate_id,
      name: p.name,
      email: p.email,
      over_usd: Number(p.over_usd).toFixed(2),
      flags: flags
        .filter((f) => f.teammate_id === p.teammate_id)
        .map((f) => ({
          id: f.id,
          day: f.day,
          tool: f.tool,
          otel_usd: Number(f.otel_usd).toFixed(2),
          api_usd: Number(f.api_usd).toFixed(2),
          over_usd: Number(f.over_usd).toFixed(2),
          escalated_by: f.by_system ? 'system' : 'teammate',
          escalated_at: f.escalated_at,
          region: f.region,
          sessions: byCell.get(sessKey(p.teammate_id, f.day, f.tool)) ?? [],
        })),
    }))
    const loadedUsd = offset === 0 ? rows.reduce((a, r) => a + Number(r.over_usd), 0) : null
    return {
      rows,
      people: {
        total,
        totalUsd,
        matched,
        restUsd: query.q || loadedUsd === null ? null : Math.max(0, totalUsd - loadedUsd),
        nextCursor: more ? String(offset + query.limit) : null,
      },
    }
  })
})
