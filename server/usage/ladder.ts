import { sql, type SQL } from 'drizzle-orm'
import { activeProjectPredicate } from '../db/project-predicates'
import { projectLastDaySql } from '../projects/end-date'

function unplacedShareSql(teammate: SQL, tool: SQL, day: SQL): SQL {
  return sql`(
    SELECT (100 - COALESCE(SUM((sh->>'pct')::numeric) FILTER (
              WHERE NOT COALESCE(${day} > ${projectLastDaySql(sql`pr.end_date`)}, FALSE)), 0)) / 100
      FROM usage_effective ef
     CROSS JOIN LATERAL jsonb_array_elements(ef.shares) sh
      LEFT JOIN project pr ON pr.id = (sh->>'p')::uuid
     WHERE ef.teammate_id = ${teammate}
       AND ef.tool = CASE WHEN EXISTS (SELECT 1 FROM usage_effective own
                                        WHERE own.teammate_id = ${teammate} AND own.tool = ${tool})
                          THEN ${tool} ELSE '*' END
       AND ef.period @> ${day})`
}

export function unplacedMoneyShareSql(teammate: SQL, tool: SQL, day: SQL, basis: SQL): SQL {
  return sql`(CASE WHEN ${basis} IS NOT DISTINCT FROM 'person-none' THEN 1
                   ELSE ${unplacedShareSql(teammate, tool, day)} END)`
}

// why(invariant): the ladder places this tool today, whatever the share, on a project that still takes usage at that moment; a rule whose projects have all ended covers nothing.
export function toolCoveredSql(teammate: SQL, tool: SQL, at: string): SQL {
  return sql`EXISTS (
    SELECT 1
      FROM usage_effective ef
     CROSS JOIN LATERAL jsonb_array_elements(ef.shares) sh
      JOIN project pr ON pr.id = (sh->>'p')::uuid
     WHERE ef.teammate_id = ${teammate}
       AND ef.tool = CASE WHEN EXISTS (SELECT 1 FROM usage_effective own
                                        WHERE own.teammate_id = ${teammate} AND own.tool = ${tool})
                          THEN ${tool} ELSE '*' END
       AND ef.period @> ${at.slice(0, 10)}::date
       AND (sh->>'pct')::numeric > 0
       AND ${activeProjectPredicate('pr', at)})`
}

export function onLadderSql(projectId: SQL, basis: SQL): SQL {
  return sql`(${projectId} IS NULL AND ${basis} IS DISTINCT FROM 'person-none')`
}

export function ladderEndedProjectSql(teammate: SQL, tool: SQL, day: SQL): SQL {
  return sql`(
    SELECT MIN(pr.code)
      FROM usage_effective ef
     CROSS JOIN LATERAL jsonb_array_elements(ef.shares) sh
      JOIN project pr ON pr.id = (sh->>'p')::uuid
     WHERE ef.teammate_id = ${teammate}
       AND ef.tool = CASE WHEN EXISTS (SELECT 1 FROM usage_effective own
                                        WHERE own.teammate_id = ${teammate} AND own.tool = ${tool})
                          THEN ${tool} ELSE '*' END
       AND ef.period @> ${day}
       AND pr.end_date IS NOT NULL AND pr.end_date <= now()
       AND ${day} <= ${projectLastDaySql(sql`pr.end_date`)})`
}

export function frozenRemainderSql(teammate: SQL, tool: SQL, day: SQL, share: SQL): SQL {
  return sql`(CASE WHEN ${share} < 1 THEN ${ladderEndedProjectSql(teammate, tool, day)} IS NOT NULL ELSE FALSE END)`
}

export function ladderSharesSql(teammate: SQL, tool: SQL, day: SQL): SQL {
  return sql`(
    SELECT (sh->>'p')::uuid AS project_id, pr.code, pr.display_name,
           (sh->>'pct')::numeric AS pct,
           sh->>'b' AS basis,
           sh->>'act' AS activity,
           NOT COALESCE(${day} > ${projectLastDaySql(sql`pr.end_date`)}, FALSE) AS live,
           COALESCE(pr.end_date <= now(), FALSE) AS ended
      FROM usage_effective ef
     CROSS JOIN LATERAL jsonb_array_elements(ef.shares) sh
      LEFT JOIN project pr ON pr.id = (sh->>'p')::uuid
     WHERE ef.teammate_id = ${teammate}
       AND ef.tool = CASE WHEN EXISTS (SELECT 1 FROM usage_effective own
                                        WHERE own.teammate_id = ${teammate} AND own.tool = ${tool})
                          THEN ${tool} ELSE '*' END
       AND ef.period @> ${day})`
}

// why(perf): filter on own_project_id and teammate_id as well: a bare project_id = on the lane cannot reach an index

function uuidArraySql(ids: readonly string[]): SQL {
  return sql`ARRAY[${sql.join(
    ids.map((id) => sql`${id}::uuid`),
    sql`, `,
  )}]`
}

export function laneOnProjectsSql(ids: readonly string[], u: SQL = sql`u`): SQL {
  if (ids.length === 0) return sql`FALSE`
  const list = uuidArraySql(ids)
  // why(perf): the shares hold the project as {"p": uuid}; @> is the form usage_effective_shares_idx answers
  const placedHere = sql.join(
    ids.map((id) => sql`ef.shares @> jsonb_build_array(jsonb_build_object('p', ${id}::uuid))`),
    sql` OR `,
  )
  return sql`(${u}.project_id = ANY(${list})
    AND (${u}.own_project_id = ANY(${list})
         OR (${u}.own_project_id IS NULL
             AND ${u}.teammate_id = ANY(ARRAY(
                   SELECT ef.teammate_id FROM usage_effective ef WHERE ${placedHere})))))`
}

export function laneOwnOnProjectSql(id: string, u: SQL = sql`u`): SQL {
  return sql`(${u}.project_id = ${id}::uuid
    AND ${u}.basis <> 'assigned'
    AND (${u}.own_project_id = ${id}::uuid
         OR (${u}.own_project_id IS NULL
             AND ${u}.teammate_id = ANY(ARRAY(
                   SELECT ef.teammate_id FROM usage_effective ef
                    WHERE ef.shares @> jsonb_build_array(
                            jsonb_build_object('p', ${id}::uuid, 'b', 'own-default')))))))`
}

export function laneOnProjectArraySql(projects: SQL, u: SQL = sql`u`): SQL {
  return sql`(${u}.project_id = ANY(${projects})
    AND (${u}.own_project_id = ANY(${projects})
         OR (${u}.own_project_id IS NULL
             AND ${u}.teammate_id = ANY(ARRAY(
                   SELECT ef.teammate_id FROM usage_effective ef
                    WHERE EXISTS (SELECT 1 FROM jsonb_array_elements(ef.shares) sh
                                   WHERE (sh->>'p')::uuid = ANY(${projects})))))))`
}

export function laneOnAnyProjectSql(u: SQL = sql`u`): SQL {
  return sql`(${u}.project_id IS NOT NULL
    AND (${u}.own_project_id IS NOT NULL
         OR ${u}.teammate_id = ANY(ARRAY(SELECT ef.teammate_id FROM usage_effective ef))))`
}
