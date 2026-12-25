import { sql, type SQL } from 'drizzle-orm'

export interface SourceWriteScope {
  since: SQL
  teammateId?: string
  people?: SQL
  days?: { from: SQL; toInclusive: SQL }
  inputsOfRestOfDay?: boolean
  // why(perf): the ledger's writes alone, on one project when given; asked with a list of people it is an index-only read, and without one the planner cannot judge the lower bound and may read whole months.
  ledgerOnly?: { projectId?: string }
}

export function sourceWritesSql(scope: SourceWriteScope): SQL {
  const t = scope.teammateId
  const people = scope.people
  if (t && people) throw new Error('sourceWritesSql: teammateId and people are exclusive')
  const mine = (col: SQL) =>
    t ? sql` AND ${col} = ${t}::uuid` : people ? sql` AND ${col} = ANY(${people})` : sql``
  const who = (col: SQL) => (people ? sql`${col} AS teammate_id, ` : sql``)
  const by = people ? sql`1, 2, 3` : sql`1, 2`
  const dayRange = (col: SQL) =>
    scope.days ? sql` AND ${col} >= ${scope.days.from} AND ${col} <= ${scope.days.toInclusive}` : sql``
  const lb = scope.since
  const onProject = scope.ledgerOnly?.projectId ? sql` AND ar.project_id = ${scope.ledgerOnly.projectId}::uuid` : sql``
  // why(perf): bound ts_event itself too: an expression over it cannot use the (teammate_id, ts_event) index or prune the monthly partitions
  const eventRange = scope.days
    ? sql` AND ar.ts_event >= (${scope.days.from})::timestamp AT TIME ZONE 'UTC' AND ar.ts_event < ((${scope.days.toInclusive}) + 1)::timestamp AT TIME ZONE 'UTC'`
    : sql``
  return sql`
    SELECT ${who(sql`ar.teammate_id`)}(ar.ts_event AT TIME ZONE 'UTC')::date AS day, ar.tool AS tool, MAX(ar.ts_recorded) AS w
      FROM attribution_record ar
     WHERE ar.ts_recorded >= ${lb}${mine(sql`ar.teammate_id`)}${dayRange(sql`(ar.ts_event AT TIME ZONE 'UTC')::date`)}${eventRange}${onProject}
     GROUP BY ${by}${
       scope.ledgerOnly
         ? sql``
         : sql`
    UNION ALL
    SELECT ${who(sql`a.teammate_id`)}a.date, a.tool, MAX(a.pulled_at) FROM actual_spend a
     WHERE a.pulled_at >= ${lb}${mine(sql`a.teammate_id`)}${dayRange(sql`a.date`)}
     GROUP BY ${by}
    UNION ALL
    SELECT ${who(sql`f.teammate_id`)}f.date, f.tool, MAX(f.pulled_at) FROM provider_usage_fact f
     WHERE f.pulled_at >= ${lb}${mine(sql`f.teammate_id`)}${dayRange(sql`f.date`)}
     GROUP BY ${by}
    UNION ALL
    SELECT ${who(sql`r.teammate_id`)}r.period_date,
           CASE WHEN r.category = 'copilot_coding_agent' THEN 'copilot-agent' ELSE 'copilot-cli' END,
           MAX(r.computed_at)
      FROM reconciliation_record r
     WHERE r.provider = 'github' AND r.scope = 'teammate'
       AND r.computed_at >= ${lb}${mine(sql`r.teammate_id`)}${dayRange(sql`r.period_date`)}
     GROUP BY ${by}
    UNION ALL
    SELECT ${who(sql`pd.teammate_id`)}pd.day, 'm365-copilot'::text, MAX(pd.pulled_at) FROM m365_person_day pd
     WHERE pd.pulled_at >= ${lb}${mine(sql`pd.teammate_id`)}${dayRange(sql`pd.day`)}
     GROUP BY ${by}
    UNION ALL
    SELECT ${who(sql`ms.teammate_id`)}ms.day, 'm365-copilot'::text, MAX(ms.updated_at) FROM m365_session ms
     WHERE ms.updated_at >= ${lb}${mine(sql`ms.teammate_id`)}${dayRange(sql`ms.day`)}
     GROUP BY ${by}
    UNION ALL
    SELECT ${who(sql`df.teammate_id`)}df.day, 'm365-copilot'::text, MAX(df.fetched_at) FROM m365_detail_fetch df
     WHERE df.fetched_at >= ${lb}${mine(sql`df.teammate_id`)}${dayRange(sql`df.day`)}
     GROUP BY ${by}${
       scope.inputsOfRestOfDay
         ? sql``
         : sql`
    UNION ALL
    SELECT ${who(sql`uu.teammate_id`)}uu.day, uu.tool, MAX(GREATEST(uu.computed_at, COALESCE(uu.tagged_at, uu.computed_at)))
      FROM unaccounted_usage uu
     WHERE GREATEST(uu.computed_at, COALESCE(uu.tagged_at, uu.computed_at)) >= ${lb}${mine(sql`uu.teammate_id`)}${dayRange(sql`uu.day`)}
     GROUP BY ${by}`
     }`
     }
  `
}

export const SOURCE_WRITE_TABLES = [
  'attribution_record',
  'actual_spend',
  'provider_usage_fact',
  'reconciliation_record',
  'm365_person_day',
  'm365_session',
  'm365_detail_fetch',
  'unaccounted_usage',
] as const
