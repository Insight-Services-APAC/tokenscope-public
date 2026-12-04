import { defineEventHandler } from 'h3'
import { sql, type SQL } from 'drizzle-orm'
import { requireAuth } from '../../../../auth/rbac'
import { batchedReads } from '../../../../db/batched-reads'
import { withRequestRls } from '../../../../db/request-rls'
import { timePhase } from '../../../../observability/request-timing'
import { breakdownFields, fetchBreakdownCells, groupCells } from '../../../../usage/breakdowns'
import { conversationKeyExpr } from '../../../../db/conversation-key'
import { resolveSessionHistoryGate, untaggedHistoryRowsSql } from '../../../../usage/session-rows'
import { requestClock } from '../../../../utils/request-clock'
import { frozenRemainderSql, unplacedMoneyShareSql } from '../../../../usage/ladder'
import { WORKLIST_LIST_LIMIT } from '#shared/schemas/worklist'
import { ownDeviceNames } from '../../../../utils/device-names'
import { previewSwitches } from '../../../../db/preview-features'
import { M365_TOOL, m365RowVisibleSql, hasAmountSql } from '../../../../m365/people'
import { m365SessionCostSql, m365SessionUsableSql } from '../../../../m365/sessions'
import { m365UnpricedMonthSql } from '../../../../usage/m365-lane'
import { m365IncompleteNote } from '../../../../../shared/usage/microsoft-surface'

interface Row extends Record<string, unknown> {
  session_id: string
  instance_id: string | null
  activity: string | null
  tool: string | null
  first_event: string
  last_event: string
  tokens: string
  cost_usd: string
}

interface UnaccountedRow extends Record<string, unknown> {
  id: string
  day: string
  tool: string
  cost_usd: string
  tokens: string
  unpriced_month: string | null
}

interface M365SessionRow extends Record<string, unknown> {
  id: string
  day: string
  credits: string
  cost_usd: string
  unpriced_month: string | null
  first_at: string | null
  last_at: string | null
}

const LIST_LIMIT = WORKLIST_LIST_LIMIT

const ANSWERED_NOT_WAITING_SR = sql`AND sr.project_basis IS DISTINCT FROM 'person-none'`
const ANSWERED_NOT_WAITING_UU = sql`AND uu.project_basis IS DISTINCT FROM 'person-none'`

function conversationsQuery(teammateId: string, rowsSql: SQL, opts: { dismissed: boolean }): SQL {
  return sql`
    SELECT g.session_id, g.instance_id, g.activity, g.tool, g.first_event, g.last_event,
           g.tokens, g.cost_usd
      FROM (
        SELECT
          sr.conv AS session_id,
          MAX(sr.instance_id) AS instance_id,
          MAX(sr.activity) AS activity,
          MAX(sr.tool) AS tool,
          MIN(sr.first_event)::text AS first_event,
          MAX(sr.last_event)::text AS last_event,
          MAX(sr.last_event) AS last_event_ts,
          SUM(floor(sr.tokens * un.share))::bigint::text AS tokens,
          SUM(sr.cost_usd * un.share)::text AS cost_usd
        FROM (${rowsSql}) sr
        CROSS JOIN LATERAL (
          SELECT ${unplacedMoneyShareSql(sql`sr.teammate_id`, sql`sr.tool`, sql`sr.day`, sql`sr.project_basis`)} AS share
        ) un
        WHERE un.share > 0
          AND NOT ${frozenRemainderSql(sql`sr.teammate_id`, sql`sr.tool`, sql`sr.day`, sql`un.share`)}
          ${opts.dismissed ? sql`` : ANSWERED_NOT_WAITING_SR}
          AND NOT EXISTS (
            SELECT 1 FROM session_quarantine sq
            WHERE sq.teammate_id = ${teammateId}::uuid AND sq.conversation_id = sr.conv
              AND sq.resolved_at IS NULL AND sq.reason = 'api-uncorroborated')
        GROUP BY sr.conv
      ) g
     WHERE ${opts.dismissed ? sql`EXISTS` : sql`NOT EXISTS`} (
       SELECT 1 FROM session_assignment sa
        WHERE sa.teammate_id = ${teammateId}::uuid
          AND sa.claude_session_id = g.session_id
          AND sa.dismissed_at IS NOT NULL)
     ORDER BY g.last_event_ts DESC, g.session_id DESC
     LIMIT ${LIST_LIMIT}
  `
}

function unaccountedQuery(teammateId: string, opts: { dismissed: boolean }): SQL {
  return sql`
    SELECT uu.id::text AS id, uu.day::text AS day, uu.tool,
           (uu.cost_usd * un.share)::text AS cost_usd,
           floor(uu.tokens * un.share)::bigint::text AS tokens,
           ${m365UnpricedMonthSql(sql`uu.day`, sql`uu.credits`)} AS unpriced_month
    FROM unaccounted_usage uu
    CROSS JOIN LATERAL (
      SELECT ${unplacedMoneyShareSql(sql`uu.teammate_id`, sql`uu.tool`, sql`uu.day`, sql`uu.project_basis`)} AS share
    ) un
    WHERE uu.teammate_id = ${teammateId}::uuid AND uu.project_id IS NULL AND ${hasAmountSql(sql`uu`)}
      AND ${m365RowVisibleSql(sql`uu.tool`)}
      AND uu.dismissed_at IS ${opts.dismissed ? sql`NOT NULL` : sql`NULL`}
      ${opts.dismissed ? sql`` : ANSWERED_NOT_WAITING_UU}
      AND un.share > 0
      AND NOT ${frozenRemainderSql(sql`uu.teammate_id`, sql`uu.tool`, sql`uu.day`, sql`un.share`)}
    ORDER BY uu.day DESC, uu.id DESC
    LIMIT ${LIST_LIMIT}
  `
}

function m365SessionsQuery(teammateId: string, opts: { dismissed: boolean }): SQL {
  const s = sql`s`
  return sql`
    SELECT s.id::text AS id, s.day::text AS day,
           (s.credits * un.share)::text AS credits,
           (${m365SessionCostSql(s)} * un.share)::text AS cost_usd,
           ${m365UnpricedMonthSql(sql`s.day`, sql`s.credits`)} AS unpriced_month,
           to_char(s.first_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS first_at,
           to_char(s.last_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS last_at
    FROM m365_session s
    CROSS JOIN LATERAL (
      SELECT ${unplacedMoneyShareSql(sql`s.teammate_id`, sql`${M365_TOOL}::text`, sql`s.day`, sql`s.project_basis`)} AS share
    ) un
    WHERE s.teammate_id = ${teammateId}::uuid AND s.project_id IS NULL
      AND ${m365SessionUsableSql(s)}
      AND s.dismissed_at IS ${opts.dismissed ? sql`NOT NULL` : sql`NULL`}
      ${opts.dismissed ? sql`` : sql`AND s.project_basis IS DISTINCT FROM 'person-none'`}
      AND un.share > 0
      AND NOT ${frozenRemainderSql(sql`s.teammate_id`, sql`${M365_TOOL}::text`, sql`s.day`, sql`un.share`)}
    ORDER BY s.day DESC, s.id DESC
    LIMIT ${LIST_LIMIT}
  `
}

const toM365Session = (r: M365SessionRow) => ({
  id: r.id,
  day: r.day,
  tool: M365_TOOL,
  credits: Number(r.credits).toFixed(4),
  cost_usd: Number(r.cost_usd).toFixed(4),
  ...incompleteOf(r),
  first_at: r.first_at,
  last_at: r.last_at,
  assign_url: `/api/v1/me/m365/sessions/${r.id}/assign`,
})

const toSession = (r: Row, names: Map<string, string>, spans: Map<string, { first: string; last: string }>) => ({
  session_id: r.session_id,
  instance_id: r.instance_id,
  device_name: r.instance_id ? (names.get(r.instance_id) ?? null) : null,
  session_first: spans.get(r.session_id)?.first ?? r.first_event,
  session_last: spans.get(r.session_id)?.last ?? r.last_event,
  first_event: r.first_event,
  last_event: r.last_event,
  tokens: Number(r.tokens),
  cost_usd: Number(r.cost_usd).toFixed(4),
  activity: r.activity,
  tool: r.tool ?? 'claude-code',
})

const toUnaccounted = (u: UnaccountedRow) => ({
  id: u.id,
  day: u.day,
  tool: u.tool,
  cost_usd: Number(u.cost_usd).toFixed(4),
  tokens: Number(u.tokens),
  ...incompleteOf(u),
})

function incompleteOf(r: { unpriced_month: string | null }): { dollars_incomplete?: string } {
  const note = m365IncompleteNote(r.unpriced_month ? [r.unpriced_month] : [])
  return note ? { dollars_incomplete: note } : {}
}

export default defineEventHandler(async (event) => {
  const session = await requireAuth(event)

  const { rows, cellsByConv, unaccounted, dismissedRows, dismissedUnaccounted, names, spans, m365 } = await withRequestRls(
    event,
    async (rtx) => {
      const tx = batchedReads(rtx)
      const switchesP = previewSwitches(tx)
      const nowIso = new Date(requestClock(event).now).toISOString()
      const historyRowsP = (async () => {
        const h = await resolveSessionHistoryGate(tx, nowIso, session.teammateId, 'untagged')
        return untaggedHistoryRowsSql({
          teammateId: session.teammateId,
          window: h?.window ?? { startIso: nowIso, endIso: nowIso },
          gate: h?.gate ?? null,
          olderTrusted: h?.olderTrusted ?? false,
        })
      })()
      historyRowsP.catch(() => {})
      const none = Promise.resolve([] as never[])
      const m365P = (async () => {
        const m365On = (await switchesP)['m365-copilot']
        const [active, dismissed] = await Promise.all([
          m365On ? tx.execute<M365SessionRow>(m365SessionsQuery(session.teammateId, { dismissed: false })) : none,
          m365On ? tx.execute<M365SessionRow>(m365SessionsQuery(session.teammateId, { dismissed: true })) : none,
        ])
        return { m365On, active, dismissed }
      })()
      m365P.catch(() => {})
      const [[convRows, unaccountedRows, dismissedConvRows, dismissedUnaccountedRows]] = await Promise.all([
        timePhase('ut-lists', () => Promise.all([
          (async () => tx.execute<Row>(conversationsQuery(session.teammateId, await historyRowsP, { dismissed: false })))(),
          tx.execute<UnaccountedRow>(unaccountedQuery(session.teammateId, { dismissed: false })),
          (async () => tx.execute<Row>(conversationsQuery(session.teammateId, await historyRowsP, { dismissed: true })))(),
          tx.execute<UnaccountedRow>(unaccountedQuery(session.teammateId, { dismissed: true })),
        ])),
        switchesP,
      ])
      const keys = [...new Set([...[...convRows], ...[...dismissedConvRows]].map((r) => r.session_id))]
      const inList = sql.join(keys.map((k) => sql`${k}`), sql`, `)
      const [{ m365On, active: m365Rows, dismissed: m365Dismissed }, cells, names, spanRows] = await Promise.all([
        m365P,
        timePhase('ut-cells', () =>
          fetchBreakdownCells(
            tx,
            session.teammateId,
            [...convRows].map((r) => r.session_id),
          ),
        ),
        timePhase('ut-names', () =>
          ownDeviceNames(tx, session.teammateId, [
            ...[...convRows].map((r) => r.instance_id),
            ...[...dismissedConvRows].map((r) => r.instance_id),
          ]),
        ),
        timePhase('ut-spans', async () =>
          keys.length
            ? [
                ...(await tx.execute<{ k: string; first: string; last: string } & Record<string, unknown>>(sql`
                  SELECT ${conversationKeyExpr('ar')} AS k,
                         MIN(ar.ts_event)::text AS first, MAX(ar.ts_event)::text AS last
                    FROM attribution_record ar
                   WHERE ar.teammate_id = ${session.teammateId}::uuid
                     -- why(perf): two index-servable arms of the conversation key; the instance arm matches legacy rows only.
                     AND (ar.claude_session_id IN (${inList})
                          OR (ar.claude_session_id IS NULL AND ar.instance_id::text IN (${inList})))
                   GROUP BY ${conversationKeyExpr('ar')}
                `)),
              ]
            : [],
        ),
      ])
      const spans = new Map([...spanRows].map((r) => [r.k, { first: r.first, last: r.last }]))
      return {
        names,
        spans,
        rows: convRows,
        cellsByConv: groupCells(cells),
        unaccounted: unaccountedRows,
        dismissedRows: dismissedConvRows,
        dismissedUnaccounted: dismissedUnaccountedRows,
        m365: m365On ? { active: [...m365Rows], dismissed: [...m365Dismissed] } : null,
      }
    },
  )

  return {
    sessions: [...rows].map((r) => ({
      ...toSession(r, names, spans),
      ...breakdownFields(cellsByConv.get(r.session_id) ?? []),
    })),
    unaccounted: [...unaccounted].map(toUnaccounted),
    ...(m365 ? { m365_sessions: m365.active.map(toM365Session) } : {}),
    dismissed: {
      sessions: [...dismissedRows].map((r) => toSession(r, names, spans)),
      unaccounted: [...dismissedUnaccounted].map(toUnaccounted),
      ...(m365 ? { m365_sessions: m365.dismissed.map(toM365Session) } : {}),
    },
  }
})
