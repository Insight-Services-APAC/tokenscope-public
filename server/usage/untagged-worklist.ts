import { sql, type SQL } from 'drizzle-orm'
import type { PostgresJsDatabase } from 'drizzle-orm/postgres-js'
import { batchedReads } from '../db/batched-reads'
import { timePhase } from '../observability/request-timing'
import { breakdownFields, fetchBreakdownCells, groupCells } from './breakdowns'
import { conversationKeyExpr } from '../db/conversation-key'
import { resolveSessionHistoryGate, untaggedHistoryRowsSql } from './session-rows'
import { frozenRemainderSql, unplacedMoneyShareSql } from './ladder'
import { codexMissingRate } from './codex-pricing'
import { WORKLIST_LIST_LIMIT, type WorklistRepoGroup, type WorklistResponse } from '#shared/schemas/worklist'
import { detectionOrgOn, detectionSwitchForTeammate } from '../work/settings'
import { ownDeviceNames } from '../utils/device-names'
import { previewSwitches } from '../db/preview-features'
import { M365_TOOL, m365RowVisibleSql, hasAmountSql } from '../m365/people'
import { m365SessionCostSql, m365SessionUsableSql } from '../m365/sessions'
import { m365UnpricedMonthSql } from './m365-lane'
import { m365IncompleteNote } from '../../shared/usage/microsoft-surface'
import { COPILOT_AGENT_TOOL, COPILOT_CLI_TOOL } from '../../shared/usage/github-surface'
import type { CopilotSurface } from '../../shared/usage/copilot-surface'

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
  openai_credits: string | null
  surface: CopilotSurface
  surfaces_used: CopilotSurface[] | null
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
           uu.surface, uu.surfaces_used,
           CASE WHEN uu.tool = 'm365-copilot'
                THEN ${m365UnpricedMonthSql(sql`uu.day`, sql`uu.credits`)} END AS unpriced_month,
           CASE WHEN uu.tool = 'codex' THEN (uu.credits * un.share)::text END AS openai_credits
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

const toSession = (r: Row, names: Map<string, string>, spans: Map<string, { first: string; last: string; unpriced: boolean }>) => ({
  session_id: r.session_id,
  instance_id: r.instance_id,
  device_name: r.instance_id ? (names.get(r.instance_id) ?? null) : null,
  session_first: spans.get(r.session_id)?.first ?? r.first_event,
  session_last: spans.get(r.session_id)?.last ?? r.last_event,
  first_event: r.first_event,
  last_event: r.last_event,
  tokens: Number(r.tokens),
  cost_usd: Number(r.cost_usd).toFixed(4),
  ...(spans.get(r.session_id)?.unpriced ? { price_incomplete: true as const } : {}),
  activity: r.activity,
  tool: r.tool ?? 'claude-code',
})

const toUnaccounted = (u: UnaccountedRow) => ({
  id: u.id,
  day: u.day,
  tool: u.tool,
  cost_usd: Number(u.cost_usd).toFixed(4),
  tokens: Number(u.tokens),
  ...(u.openai_credits == null ? {} : { openai_credits: u.openai_credits }),
  ...incompleteOf(u),
  ...surfaceOf(u),
})

// why(provider): only a Copilot day names a surface; every other tool is one row and says nothing, so its wire shape does not change.
export function surfaceOf(
  u: Pick<UnaccountedRow, 'tool' | 'surface' | 'surfaces_used'>,
): { surface?: CopilotSurface; surfaces_used?: CopilotSurface[] } {
  if (u.tool !== COPILOT_CLI_TOOL && u.tool !== COPILOT_AGENT_TOOL) return {}
  // why(provider): a non-null surfaces_used (even empty) marks an App-mode day, so it travels on the wire and readers never price it per surface.
  return { surface: u.surface, ...(u.surfaces_used ? { surfaces_used: u.surfaces_used } : {}) }
}

function incompleteOf(r: { unpriced_month: string | null }): { dollars_incomplete?: string } {
  const note = m365IncompleteNote(r.unpriced_month ? [r.unpriced_month] : [])
  return note ? { dollars_incomplete: note } : {}
}

type Tx = PostgresJsDatabase<Record<string, unknown>>

interface RepoGroupRow extends Record<string, unknown> {
  session_id: string
  repo_fingerprint: string
  project_id: string | null
  project_code: string | null
  project_name: string | null
}

// why(rbac): the person's own waiting sessions only (the ids come from their own worklist and the reports are joined to their own instances); a group carries a fingerprint and a count, never a repository name, and the bound project's name only to the person whose work waits on it.
export async function loadRepoGroups(
  tx: Tx,
  teammateId: string,
  sessionIds: readonly string[],
  nowIso: string,
): Promise<WorklistRepoGroup[]> {
  if (sessionIds.length === 0) return []
  // why(perf): the switch and the groups are read in one wave (one statement), and the groups are dropped while the switch is off.
  const switchP = detectionSwitchForTeammate(tx, teammateId)
  switchP.catch(() => {})
  // bounded-by: LIST_LIMIT (the waiting conversations of one list)
  const inList = sql.join(sessionIds.map((k) => sql`${k}`), sql`, `)
  const rowsP = tx.execute<RepoGroupRow>(sql`
    SELECT m.session_id, m.repo_fingerprint,
           b.project_id::text AS project_id, b.code AS project_code, b.display_name AS project_name
      FROM (
        SELECT DISTINCT ON (r.claude_session_id) r.claude_session_id AS session_id, r.repo_fingerprint
          FROM session_instance_report r
          JOIN instance_attestation ia ON ia.instance_id = r.instance_id AND ia.teammate_id = ${teammateId}::uuid
         WHERE r.claude_session_id IN (${inList}) AND r.repo_fingerprint IS NOT NULL
         ORDER BY r.claude_session_id, r.reported_at DESC
      ) m
      LEFT JOIN LATERAL (
        SELECT p.id AS project_id, p.code, p.display_name
          FROM repo_project_map rp JOIN project p ON p.id = rp.project_id
         WHERE rp.repo_fingerprint = m.repo_fingerprint AND rp.effective_to IS NULL
         LIMIT 1
      ) b ON TRUE
     ORDER BY m.repo_fingerprint, m.session_id
  `)
  rowsP.catch(() => {})
  const { switchValue, onFromSeconds } = await switchP
  const rows = await rowsP
  if (!detectionOrgOn(switchValue, onFromSeconds, new Date(nowIso))) return []
  const groups = new Map<string, WorklistRepoGroup>()
  for (const r of rows) {
    const g = groups.get(r.repo_fingerprint) ?? {
      repo_fingerprint: r.repo_fingerprint,
      sessions: 0,
      session_ids: [],
      suggested_project: r.project_id ? { id: r.project_id, code: r.project_code!, name: r.project_name! } : null,
    }
    g.sessions += 1
    g.session_ids.push(r.session_id)
    groups.set(r.repo_fingerprint, g)
  }
  return [...groups.values()].sort((a, b) => b.sessions - a.sessions || a.repo_fingerprint.localeCompare(b.repo_fingerprint))
}

// why(invariant): one reader for Home's worklist and the assistant tools, so both list exactly the same undecided items; every read filters on the caller's own teammate_id.
export async function loadUntaggedWorklist(rtx: Tx, teammateId: string, nowIso: string): Promise<WorklistResponse> {
  const { rows, cellsByConv, unaccounted, dismissedRows, dismissedUnaccounted, names, spans, m365, repoGroups } = await (async () => {
    const tx = batchedReads(rtx)
    const switchesP = previewSwitches(tx)
    const historyRowsP = (async () => {
      const h = await resolveSessionHistoryGate(tx, nowIso, teammateId, 'untagged')
      return untaggedHistoryRowsSql({
        teammateId,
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
        m365On ? tx.execute<M365SessionRow>(m365SessionsQuery(teammateId, { dismissed: false })) : none,
        m365On ? tx.execute<M365SessionRow>(m365SessionsQuery(teammateId, { dismissed: true })) : none,
      ])
      return { m365On, active, dismissed }
    })()
    m365P.catch(() => {})
    const [[convRows, unaccountedRows, dismissedConvRows, dismissedUnaccountedRows]] = await Promise.all([
      timePhase('ut-lists', () => Promise.all([
        (async () => tx.execute<Row>(conversationsQuery(teammateId, await historyRowsP, { dismissed: false })))(),
        tx.execute<UnaccountedRow>(unaccountedQuery(teammateId, { dismissed: false })),
        (async () => tx.execute<Row>(conversationsQuery(teammateId, await historyRowsP, { dismissed: true })))(),
        tx.execute<UnaccountedRow>(unaccountedQuery(teammateId, { dismissed: true })),
      ])),
      switchesP,
    ])
    const keys = [...new Set([...[...convRows], ...[...dismissedConvRows]].map((r) => r.session_id))]
    // bounded-by: LIST_LIMIT (two conversation lists, each capped by it)
    const inList = sql.join(keys.map((k) => sql`${k}`), sql`, `)
    const [{ m365On, active: m365Rows, dismissed: m365Dismissed }, cells, names, spanRows, repoGroups] = await Promise.all([
      m365P,
      timePhase('ut-cells', () =>
        fetchBreakdownCells(
          tx,
          teammateId,
          [...convRows].map((r) => r.session_id),
        ),
      ),
      timePhase('ut-names', () =>
        ownDeviceNames(tx, teammateId, [
          ...[...convRows].map((r) => r.instance_id),
          ...[...dismissedConvRows].map((r) => r.instance_id),
        ]),
      ),
      timePhase('ut-spans', async () =>
        keys.length
          ? [
              ...(await tx.execute<{ k: string; first: string; last: string; unpriced: boolean } & Record<string, unknown>>(sql`
                SELECT ${conversationKeyExpr('ar')} AS k,
                       MIN(ar.ts_event)::text AS first, MAX(ar.ts_event)::text AS last,
                       COALESCE(BOOL_OR(${codexMissingRate}), FALSE) AS unpriced
                  FROM attribution_record ar
                 WHERE ar.teammate_id = ${teammateId}::uuid
                   -- why(perf): two index-servable arms of the conversation key; the instance arm matches legacy rows only.
                   AND (ar.claude_session_id IN (${inList})
                        OR (ar.claude_session_id IS NULL AND ar.instance_id::text IN (${inList})))
                 GROUP BY ${conversationKeyExpr('ar')}
              `)),
            ]
          : [],
      ),
      timePhase('ut-repo-groups', () => loadRepoGroups(tx as never, teammateId, [...convRows].map((r) => r.session_id), nowIso)),
    ])
    const spans = new Map([...spanRows].map((r) => [r.k, { first: r.first, last: r.last, unpriced: r.unpriced === true }]))
    return {
      names,
      spans,
      rows: convRows,
      cellsByConv: groupCells(cells),
      unaccounted: unaccountedRows,
      dismissedRows: dismissedConvRows,
      dismissedUnaccounted: dismissedUnaccountedRows,
      m365: m365On ? { active: [...m365Rows], dismissed: [...m365Dismissed] } : null,
      repoGroups,
    }
  })()

  return {
    sessions: [...rows].map((r) => ({
      ...toSession(r, names, spans),
      ...breakdownFields(cellsByConv.get(r.session_id) ?? []),
    })),
    unaccounted: [...unaccounted].map(toUnaccounted),
    ...(repoGroups.length > 0 ? { repo_groups: repoGroups } : {}),
    ...(m365 ? { m365_sessions: m365.active.map(toM365Session) } : {}),
    dismissed: {
      sessions: [...dismissedRows].map((r) => toSession(r, names, spans)),
      unaccounted: [...dismissedUnaccounted].map(toUnaccounted),
      ...(m365 ? { m365_sessions: m365.dismissed.map(toM365Session) } : {}),
    },
  }
}
