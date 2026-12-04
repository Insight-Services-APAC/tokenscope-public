import { defineEventHandler } from 'h3'
import { sql } from 'drizzle-orm'
import { requireAuth } from '../../../auth/rbac'
import { withRequestRls } from '../../../db/request-rls'
import { OVER_EMISSION_REASON_API_UNCORROBORATED } from '../../../usage/over-emission-detection'

interface FlagRow extends Record<string, unknown> {
  id: string
  day: string
  tool: string
  otel_usd: string
  api_usd: string
  over_usd: string
}
interface SessRow extends Record<string, unknown> {
  day: string
  tool: string
  conversation_id: string
  cost_usd: string
  tokens: string
  first_event: string
  last_event: string
}

export default defineEventHandler(async (event) => {
  const session = await requireAuth(event)

  return await withRequestRls(event, async (tx) => {
    const flags = await tx.execute<FlagRow>(sql`
      SELECT id::text AS id, day::text AS day, tool,
             otel_usd::text AS otel_usd, api_usd::text AS api_usd, over_usd::text AS over_usd
      FROM over_emission
      WHERE teammate_id = ${session.teammateId}::uuid AND state = 'open' AND over_usd > 0
        AND reason = ${OVER_EMISSION_REASON_API_UNCORROBORATED}
      ORDER BY day DESC
    `)
    const flagList = [...flags]
    const handedOn = [
      ...(await tx.execute<{ id: string; day: string; tool: string; over_usd: string; state: string; escalated_at: string | null; decided_at: string | null; decided_by: string | null }>(sql`
        SELECT oe.id::text AS id, oe.day::text AS day, oe.tool, oe.over_usd::text AS over_usd, oe.state,
               oe.resolved_at::text AS escalated_at, oe.admin_decided_at::text AS decided_at,
               COALESCE(NULLIF(a.display_name, ''), a.email) AS decided_by
          FROM over_emission oe
          LEFT JOIN teammate a ON a.id = oe.admin_decided_by
         WHERE oe.teammate_id = ${session.teammateId}::uuid
           AND oe.reason = ${OVER_EMISSION_REASON_API_UNCORROBORATED}
           AND (oe.state = 'escalated'
                OR (oe.admin_decided_at IS NOT NULL AND oe.admin_decided_at > now() - interval '30 days'
                    AND oe.state IN ('accepted', 'quarantined')))
         ORDER BY COALESCE(oe.admin_decided_at, oe.resolved_at) DESC
         LIMIT 20
      `)),
    ].map((h) => ({
      id: h.id,
      day: h.day,
      tool: h.tool,
      over_usd: Number(h.over_usd).toFixed(2),
      status: h.state === 'escalated' ? ('waiting' as const) : h.state === 'accepted' ? ('accepted' as const) : ('flagged-wrong' as const),
      escalated_at: h.escalated_at,
      decided_at: h.decided_at,
      decided_by: h.state === 'escalated' ? null : (h.decided_by ?? 'An admin'),
    }))
    if (flagList.length === 0) return { flags: [], handed_on: handedOn }

    const days = flagList.map((f) => f.day)
    const sessions = await tx.execute<SessRow>(sql`
      SELECT (ar.ts_event AT TIME ZONE 'UTC')::date::text AS day,
             ar.tool,
             COALESCE(ar.claude_session_id, ar.instance_id::text) AS conversation_id,
             SUM(ar.cost_usd)::text AS cost_usd,
             SUM(ar.tokens)::text AS tokens,
             MIN(ar.ts_event)::text AS first_event,
             MAX(ar.ts_event)::text AS last_event
      FROM attribution_record ar
      WHERE ar.teammate_id = ${session.teammateId}::uuid
        AND (ar.ts_event AT TIME ZONE 'UTC')::date = ANY(${sql`ARRAY[${sql.join(days.map((d) => sql`${d}::date`), sql`, `)}]`})
        AND NOT EXISTS (
          SELECT 1 FROM session_quarantine sq
          WHERE sq.teammate_id = ar.teammate_id AND sq.conversation_id = COALESCE(ar.claude_session_id, ar.instance_id::text)
            AND sq.resolved_at IS NULL AND sq.reason = 'api-uncorroborated')
      GROUP BY (ar.ts_event AT TIME ZONE 'UTC')::date, ar.tool, COALESCE(ar.claude_session_id, ar.instance_id::text)
      ORDER BY SUM(ar.cost_usd) DESC
    `)
    const byDayTool = new Map<string, SessRow[]>()
    for (const s of sessions) {
      const k = `${s.day}|${s.tool}`
      const arr = byDayTool.get(k) ?? []
      arr.push(s)
      byDayTool.set(k, arr)
    }

    return {
      handed_on: handedOn,
      flags: flagList.map((f) => ({
        id: f.id,
        day: f.day,
        tool: f.tool,
        otel_usd: Number(f.otel_usd).toFixed(2),
        api_usd: Number(f.api_usd).toFixed(2),
        over_usd: Number(f.over_usd).toFixed(2),
        sessions: (byDayTool.get(`${f.day}|${f.tool}`) ?? []).map((s) => ({
          conversation_id: s.conversation_id,
          cost_usd: Number(s.cost_usd).toFixed(2),
          tokens: Number(s.tokens),
          first_event: s.first_event,
          last_event: s.last_event,
        })),
      })),
    }
  })
})
