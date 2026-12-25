import { sql, type SQL } from 'drizzle-orm'
import { projectMonthBudget, utcMonthStartOf } from './pool-month'

export type BudgetShare = 'set' | 'sole' | 'even' | 'unset' | 'no-budget'

// why(invariant): a shared budget is never one person's: without a split each current member's part is the month's budget over the current members, so the parts add up to the budget, to the cent. A project's only member has all of it: there is no other member to share it with, so theirs is a limit (`sole`), not the guide an even share is. Usage that people who are not members put on the project is not in this comparison. A split in force speaks for everyone, so a member it leaves out has no part, not the whole budget; nor has someone who left, whose cap stays on file. A cap from an earlier period of the month counts only when no project budget touches the month.
export function personalBudgetShare(a: {
  projectId: SQL
  teammateId: string | SQL
  nowIso: string
  monthStartIso: string
  monthEndIso: string
}): SQL {
  const caps = (when: SQL) => sql`
    SELECT SUM(al.budget_usd) FROM allocation al
     WHERE al.scope_type = 'project' AND al.scope_id = ${a.projectId}
       AND al.allocation_kind IN ('baseline', 'top-up')
       AND al.teammate_id = ${a.teammateId}::uuid AND ${when}`
  return sql`
    SELECT CASE
             WHEN NOT f.is_member THEN NULL
             WHEN f.cap_now IS NOT NULL THEN f.cap_now
             WHEN f.split_now THEN NULL
             WHEN f.pool IS NOT NULL THEN round(f.pool / f.members, 2)
             ELSE f.cap_month
           END AS usd,
           CASE
             WHEN NOT f.is_member AND (f.pool IS NOT NULL OR f.split_now OR f.cap_month IS NOT NULL) THEN 'unset'
             WHEN f.cap_now IS NOT NULL THEN 'set'
             WHEN f.split_now THEN 'unset'
             WHEN f.pool IS NOT NULL AND f.members = 1 THEN 'sole'
             WHEN f.pool IS NOT NULL THEN 'even'
             WHEN f.cap_month IS NOT NULL THEN 'set'
             ELSE 'no-budget'
           END AS basis
      FROM (
        SELECT (${caps(sql`al.effective @> ${a.nowIso}::timestamptz`)}) AS cap_now,
               (${caps(sql`al.effective && tstzrange(${a.monthStartIso}::timestamptz, ${a.monthEndIso}::timestamptz, '[)')`)}) AS cap_month,
               EXISTS (
                 SELECT 1 FROM allocation al
                  WHERE al.scope_type = 'project' AND al.scope_id = ${a.projectId}
                    AND al.allocation_kind = 'baseline' AND al.teammate_id IS NOT NULL
                    AND al.effective @> ${a.nowIso}::timestamptz) AS split_now,
               ${projectMonthBudget(a.projectId, utcMonthStartOf(sql`${a.monthStartIso}::timestamptz`))} AS pool,
               m.members, COALESCE(m.is_member, FALSE) AS is_member
          FROM (SELECT COUNT(DISTINCT pa.teammate_id) AS members,
                       bool_or(pa.teammate_id = ${a.teammateId}::uuid) AS is_member
                  FROM project_assignment pa
                 WHERE pa.project_id = ${a.projectId} AND pa.effective @> ${a.nowIso}::timestamptz) m
      ) f`
}
