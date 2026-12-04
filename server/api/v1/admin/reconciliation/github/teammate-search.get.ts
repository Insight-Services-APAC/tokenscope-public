import { defineEventHandler, getValidatedQuery, createError } from 'h3'
import { sql } from 'drizzle-orm'
import { z } from 'zod'
import { consola } from 'consola'
import { requireRole } from '../../../../../auth/rbac'
import { withRequestRls } from '../../../../../db/request-rls'
import { searchDirectory } from '../../../../../azure/directory'
import { isExcludedUpn, loadDirectoryExclusionPatterns } from '../../../../../utils/directory-exclusions'
import { LIKE_ESCAPE, escapeLikeLiteral } from '../../../../../utils/sql-like'
import { listedPersonSql } from '../../../../../db/person-facts'

const Query = z.object({
  q: z.string().trim().min(1).max(120),
  limit: z.coerce.number().int().positive().max(25).default(10),
})

interface Row extends Record<string, unknown> {
  id: string
  email: string
  display_name: string | null
  region_code: string | null
  org_unit_code: string | null
}

export default defineEventHandler(async (event) => {
  const session = await requireRole(event, 'admin')
  const query = await getValidatedQuery(event, (data) => {
    const parsed = Query.safeParse(data)
    if (!parsed.success) throw createError({ statusCode: 400, statusMessage: 'invalid query parameter' })
    return parsed.data
  })
  const like = `%${escapeLikeLiteral(query.q)}%`
  // why(rbac): the app connection bypasses RLS on teammate; the region clause is the live gate.
  const regionClause = session.role === 'admin' ? sql`AND t.region_id = ${session.regionId}::uuid` : sql``
  const { rows, patterns } = await withRequestRls(event, async (tx) => {
    const rows = await tx.execute<Row>(sql`
    SELECT t.id::text AS id,
           t.email,
           t.display_name,
           rg.code AS region_code,
           ou.code AS org_unit_code
    FROM teammate t
    LEFT JOIN region rg ON rg.id = t.region_id
    LEFT JOIN org_unit ou ON ou.id = t.org_unit_id
    WHERE t.is_active = TRUE
      AND NOT t.provisional
      AND ${listedPersonSql(sql`t`)}
      AND (t.display_name ILIKE ${like} ESCAPE ${LIKE_ESCAPE} OR t.email ILIKE ${like} ESCAPE ${LIKE_ESCAPE})
      ${regionClause}
    ORDER BY t.display_name NULLS LAST, t.email
    LIMIT ${query.limit}
  `)
    const patterns = await loadDirectoryExclusionPatterns(tx)
    return { rows, patterns }
  })

  const teammates = [...rows].map((r) => ({
    id: r.id,
    email: r.email,
    displayName: r.display_name,
    regionCode: r.region_code,
    orgUnitCode: r.org_unit_code,
  }))
  let directory: Array<{ oid: string; email: string; displayName: string | null; department: string | null; jobTitle: string | null }> = []
  let directoryError: string | null = null
  const knownEmails = new Set(teammates.map((t) => t.email.toLowerCase()))
  try {
    const rawHits = await searchDirectory(query.q, Math.min(query.limit * 2, 50))
    directory = rawHits
      .filter((h) => !isExcludedUpn(h.upn, patterns))
      .filter((h) => !!h.email && !!h.oid)
      .filter((h) => !knownEmails.has(h.email.toLowerCase()))
      .slice(0, query.limit)
      .map((h) => ({
        oid: h.oid,
        email: h.email,
        displayName: h.displayName,
        department: h.department,
        jobTitle: h.jobTitle,
      }))
  } catch (err) {
    directoryError = 'unavailable'
    consola.warn(
      '[teammate-search] directory fall-through failed; returning teammate-only results',
      { error: String(err) },
    )
  }

  return { teammates, directory, directoryError }
})
