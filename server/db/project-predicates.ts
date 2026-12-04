import { sql, type SQL } from 'drizzle-orm'

// why(security): tableRef is interpolated through sql.raw, so it must be a bare SQL identifier; assert the shape so a future caller cannot inject through an alias.
function rawColumn(tableRef: string, column: string): SQL {
  if (!/^[a-z_][a-z0-9_]*$/i.test(tableRef)) {
    throw new Error(`project-predicates: unsafe tableRef ${JSON.stringify(tableRef)}`)
  }
  return sql.raw(`${tableRef}.${column}`)
}

function instant(at: string | undefined): SQL {
  return at === undefined ? sql`now()` : sql`${at}::timestamptz`
}

export function activeProjectPredicate(tableRef = 'p', at?: string): SQL {
  const endDate = rawColumn(tableRef, 'end_date')
  return sql`(${endDate} IS NULL OR ${endDate} > ${instant(at)})`
}

export function endedProjectExpr(tableRef = 'p'): SQL {
  const endDate = rawColumn(tableRef, 'end_date')
  return sql`(${endDate} IS NOT NULL AND ${endDate} <= now())`
}

export function projectWithoutLiveBudgetPredicate(tableRef = 'p', at?: string): SQL {
  const id = rawColumn(tableRef, 'id')
  return sql`NOT EXISTS (SELECT 1 FROM allocation a
    WHERE a.scope_type = 'project' AND a.scope_id = ${id}
      AND (upper_inf(a.effective) OR upper(a.effective) > ${instant(at)}))`
}
