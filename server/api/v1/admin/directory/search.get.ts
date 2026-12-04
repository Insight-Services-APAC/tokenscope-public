import { defineEventHandler } from 'h3'
import { getValidated } from '../../../../utils/validated-body'
import { eq, inArray, sql, and, notLike } from 'drizzle-orm'
import { z } from 'zod'
import { requireRole } from '../../../../auth/rbac'
import { withRequestRls } from '../../../../db/request-rls'
import { searchDirectory } from '../../../../azure/directory'
import { isExcludedUpn, loadDirectoryExclusionPatterns } from '../../../../utils/directory-exclusions'
import { teammate, region } from '../../../../../drizzle/schema'

const Query = z.object({
  q: z.string().trim().min(1).max(120),
  limit: z.coerce.number().int().min(1).max(50).default(15),
})

export default defineEventHandler(async (event) => {
  await requireRole(event, 'manager', 'admin')
  const { q, limit } = await getValidated(event, Query)

  const rawHits = await searchDirectory(q, Math.min(limit * 2, 50))

  const { hits, existing, byEmail } = await withRequestRls(event, async (tx) => {
    const patterns = await loadDirectoryExclusionPatterns(tx)
    const hits = rawHits.filter((h) => !isExcludedUpn(h.upn, patterns)).slice(0, limit)
    if (hits.length === 0) {
      return { hits, existing: new Map<string, { entraOid: string; regionCode: string; removed: boolean }>(), byEmail: new Map<string, string>() }
    }

    const oids = hits.map((h) => h.oid)
    const emails = [...new Set(hits.map((h) => h.email).filter(Boolean))]
    const rows = await tx
      .select({ entraOid: teammate.entraOid, regionCode: region.code, removed: sql<boolean>`${teammate.personalRemovedAt} IS NOT NULL` })
      .from(teammate)
      .innerJoin(region, eq(region.id, teammate.regionId))
      .where(inArray(teammate.entraOid, oids))
    const emailRows = emails.length
      ? await tx
          .select({ email: sql<string>`lower(${teammate.email})`, entraOid: teammate.entraOid })
          .from(teammate)
          .where(
            and(
              inArray(sql`lower(${teammate.email})`, emails),
              sql`NOT ${teammate.provisional}`,
              notLike(teammate.entraOid, 'bill:%'),
            ),
          )
      : []
    return {
      hits,
      existing: new Map(rows.map((r) => [r.entraOid, r])),
      byEmail: new Map(emailRows.map((r) => [r.email, r.entraOid])),
    }
  })

  if (hits.length === 0) return { results: [] }

  return {
    results: hits.map((h) => {
      const e = existing.get(h.oid)
      const emailHolderOid = byEmail.get(h.email)
      return {
        oid: h.oid,
        email: h.email,
        display_name: h.displayName,
        department: h.department,
        job_title: h.jobTitle,
        cost_center: h.costCenter,
        division: h.division,
        already_member: !!e,
        returning: !!e && e.removed,
        existing_region_code: e?.regionCode ?? null,
        teammate_via_other_identity: !e && emailHolderOid != null && emailHolderOid !== h.oid,
      }
    }),
  }
})
