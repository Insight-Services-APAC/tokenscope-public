import { defineEventHandler } from 'h3'
import { sql } from 'drizzle-orm'
import { z } from 'zod'
import { REPORTING_LINE_AXES } from '../../../../shared/reports/reporting-line'
import { rosterEmailKeySql } from '../../../reconciliation/directory-roster'
import { requireAuth } from '../../../utils/auth'
import { withRequestRls } from '../../../db/request-rls'
import { withReportCache, identityKey, normalizedQuery } from '../../../reporting/report-cache'
import { resolveReportWindow, DATE_REGEX } from '../../../reporting/params'
import { parsePeoplePage, peoplePageQueryShape } from '../../../reporting/engine/people-page'
import { fetchReportingLines, lineOidSql, readReportingLineVersion, usageSourceSql } from '../../../reporting/engine/reporting-line-axis'
import { OID_PARAM } from '../../../reporting/reporting-line-params'
import { requestClock } from '../../../utils/request-clock'
import { getValidated } from '../../../utils/validated-body'
import { MONTH_REGEX } from '../../../utils/period'

const Query = z.object({
  month: z.string().regex(MONTH_REGEX).optional(),
  from: z.string().regex(DATE_REGEX).optional(),
  to: z.string().regex(DATE_REGEX).optional(),
  axis: z.enum(REPORTING_LINE_AXES).default('manager'),
  parent: OID_PARAM.optional(),
  ...peoplePageQueryShape,
})

export default defineEventHandler(async (event) => {
  const session = await requireAuth(event)
  const query = await getValidated(event, Query)
  const people = parsePeoplePage(query)
  const clock = requestClock(event)
  const win = resolveReportWindow(query, { now: new Date(clock.now) })

  const version = await withRequestRls(event, (tx) => readReportingLineVersion(tx))

  return await withReportCache(
    event,
    ['me/reporting-lines', normalizedQuery(query), identityKey(session), clock.settledThrough, version],
    () =>
      withRequestRls(event, async (tx) => {
        const [me] = [
          ...(await tx.execute<{ oid: string; reports: boolean }>(sql`
            SELECT t.entra_oid AS oid,
                   EXISTS (SELECT 1 FROM reporting_line k WHERE k.parent_oid = t.entra_oid) AS reports
            FROM teammate t
            WHERE t.id = ${session.teammateId}::uuid`)),
        ]
        if (!me?.reports) return { hasReports: false as const }
        // why(security): only people at or below the caller; written here, not left to the row-level policies, which do not execute for this connection.
        // why(perf): candidates come from the caller's indexed chain, and each is resolved once (MATERIALIZED) before the chain is checked again.
        const clamp = sql`u.teammate_id = ANY(ARRAY(
          WITH d AS MATERIALIZED (SELECT ch.descendant_oid AS oid FROM reporting_line_chain ch WHERE ch.ancestor_oid = ${me.oid}::text),
          cand AS MATERIALIZED (
            SELECT pt.id, pt.entra_oid, pt.email FROM teammate pt JOIN d ON d.oid = pt.entra_oid
            UNION
            SELECT pt.id, pt.entra_oid, pt.email FROM m365_person_map m JOIN d ON d.oid = m.ms_user_id JOIN teammate pt ON pt.id = m.teammate_id
            UNION
            -- why(invariant): a billing-only person whose email is held by someone in the chain; lineOidSql below still decides, so an address held by two accounts resolves to nobody and the res join drops it.
            SELECT pt.id, pt.entra_oid, pt.email FROM teammate pt
              CROSS JOIN LATERAL (SELECT ${sql.raw(rosterEmailKeySql('pt.email'))} AS k) q
              JOIN directory_roster dr ON NOT dr.guest AND strpos(q.k, '@') > 0 AND (dr.mail = q.k OR dr.upn = q.k)
              JOIN d ON d.oid = dr.oid
              WHERE pt.entra_oid ~ '^(provisional|bill):'),
          res AS MATERIALIZED (SELECT c.id, ${lineOidSql('c')} AS oid FROM cand c)
          SELECT res.id FROM res JOIN d ON d.oid = res.oid))`
        const report = await fetchReportingLines(tx, {
          axis: query.axis,
          lens: 'usage',
          source: usageSourceSql(clamp, win),
          range: win,
          now: clock.now,
          parent: query.parent ?? null,
          people,
          viewerRoot: me.oid,
        })
        return { hasReports: true as const, report }
      }, { isolationLevel: 'repeatable read' }),
  )
})
