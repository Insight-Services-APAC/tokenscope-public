import { sql, type SQL } from 'drizzle-orm'
import type { PostgresJsDatabase } from 'drizzle-orm/postgres-js'
import { z } from 'zod'
import { createError } from 'h3'
import { escapeLikeLiteral, LIKE_ESCAPE } from '../../utils/sql-like'
import type { ConcentrationStats } from '../../../shared/reports/concentration'
import type { PeoplePageMeta } from '../../../shared/reports/types'
import { concentrationBandsJson, concentrationFromBands, type ConcentrationBand } from './concentration-sql'

type Tx = Pick<PostgresJsDatabase, 'execute'>

export const PEOPLE_FIRST_PAGE = 25
export const PEOPLE_PAGE = 50

export const peoplePageQueryShape = {
  limit: z.coerce.number().int().min(1).max(PEOPLE_PAGE).optional(),
  after: z.string().max(512).optional(),
  q: z.string().max(200).optional(),
}

export interface PeopleCursor {
  usd: string
  key: string
}

export interface PeoplePageRequest {
  limit: number | 'all'
  after: PeopleCursor | null
  q: string | null
}

export const EVERY_PERSON: PeoplePageRequest = { limit: 'all', after: null, q: null }

export type { PeoplePageMeta }

const NUMERIC_TEXT = /^-?\d{1,20}(\.\d{1,20})?$/
const CursorTuple = z.tuple([z.string().regex(NUMERIC_TEXT), z.string().min(1).max(256)])

export function encodePeopleCursor(c: PeopleCursor): string {
  return Buffer.from(JSON.stringify([c.usd, c.key]), 'utf8').toString('base64url')
}

// why(security): a cursor is a position, not a signed token; a forged one only moves within the caller's own clamped list.
export function decodePeopleCursor(raw: string): PeopleCursor | null {
  try {
    const parsed = CursorTuple.safeParse(JSON.parse(Buffer.from(raw, 'base64url').toString('utf8')))
    if (!parsed.success) return null
    return { usd: parsed.data[0], key: parsed.data[1] }
  } catch {
    return null
  }
}

export function parsePeoplePage(query: { limit?: number; after?: string; q?: string }): PeoplePageRequest {
  let after: PeopleCursor | null = null
  if (query.after) {
    after = decodePeopleCursor(query.after)
    if (!after) throw createError({ statusCode: 400, statusMessage: 'after is not a valid list position' })
  }
  const q = query.q?.trim() ?? ''
  return { limit: query.limit ?? PEOPLE_FIRST_PAGE, after, q: q.length > 0 ? q : null }
}

export interface PeoplePageRow {
  key: string
  label: string | null
  usd: string
  detail: unknown
}

export interface PeoplePageOptions {
  detail?: SQL
  concentration?: boolean
  carryRow?: boolean
}

export async function fetchPeoplePage(
  tx: Tx,
  perPerson: SQL,
  req: PeoplePageRequest,
  opts: PeoplePageOptions = {},
): Promise<{ rows: PeoplePageRow[]; meta: PeoplePageMeta; concentration?: ConcentrationStats }> {
  const match = req.q
    ? sql`search ILIKE ${'%' + escapeLikeLiteral(req.q) + '%'} ESCAPE ${LIKE_ESCAPE}`
    : sql`TRUE`
  const resume = req.after
    ? sql`(usd < ${req.after.usd}::numeric OR (usd = ${req.after.usd}::numeric AND key > ${req.after.key}))`
    : sql`TRUE`
  const raws = await tx.execute<{
    total: string
    matched: string
    all_usd: string | null
    checksum: string | null
    key: string | null
    label: string | null
    usd: string | null
    rest: string | null
    detail: unknown
    bands: ConcentrationBand[] | string | null
  }>(sql`
    WITH pp AS (${perPerson}),
    ranked AS (
      SELECT key, label, search, usd,
             ${opts.carryRow ? sql`to_jsonb(pp) AS row_json,` : sql``}
             SUM(usd) OVER (ORDER BY usd DESC, key ROWS BETWEEN UNBOUNDED PRECEDING AND CURRENT ROW) AS cum
      FROM pp
    ),
    hit AS (SELECT * FROM ranked WHERE ${match}),
    page AS (
      SELECT key, label, usd, cum${opts.carryRow ? sql`, row_json` : sql``} FROM hit WHERE ${resume}
      ORDER BY usd DESC, key
      ${req.limit === 'all' ? sql`` : sql`LIMIT ${req.limit + 1}`}
    )
    SELECT c.total::text AS total, c.matched::text AS matched, c.all_usd::text AS all_usd, c.bands,
           c.checksum,
           p.key, p.label, p.usd::text AS usd, (c.all_usd - p.cum)::text AS rest,
           ${opts.detail ? sql`d.detail` : opts.carryRow ? sql`p.row_json` : sql`NULL::jsonb`} AS detail
    FROM (SELECT (SELECT COUNT(*) FROM pp) AS total,
                 (SELECT COUNT(*) FROM hit) AS matched,
                 (SELECT COALESCE(SUM(usd), 0) FROM pp) AS all_usd,
                 (SELECT COALESCE(SUM(usd * (hashtext(key)::numeric % 1000003)), 0)::text FROM pp) AS checksum,
                 ${opts.concentration ? concentrationBandsJson(sql`(SELECT usd AS cost FROM pp) ppc`) : sql`NULL::jsonb`} AS bands) c
    LEFT JOIN page p ON TRUE
    ${opts.detail ? sql`LEFT JOIN LATERAL (${opts.detail}) d ON p.key IS NOT NULL` : sql``}
    ORDER BY p.usd DESC NULLS LAST, p.key`)
  const all = [...raws]
  const head = all[0]
  const total = Number(head?.total ?? 0)
  const matched = Number(head?.matched ?? 0)
  const found = all.filter((r) => r.key !== null)
  const hasMore = req.limit !== 'all' && found.length > req.limit
  const pageRows = req.limit === 'all' ? found : found.slice(0, req.limit)
  const last = pageRows[pageRows.length - 1]
  const allUsd = Number(head?.all_usd ?? 0)
  let restUsd: number | null = null
  if (!req.q) {
    if (last) restUsd = hasMore ? Number(last.rest) : 0
    else restUsd = req.after ? 0 : allUsd
  }
  return {
    rows: pageRows.map((r) => ({ key: r.key!, label: r.label, usd: r.usd!, detail: r.detail ?? null })),
    ...(opts.concentration ? { concentration: concentrationFromBands(head?.bands ?? []) } : {}),
    meta: {
      total,
      totalUsd: allUsd,
      matched,
      restUsd,
      checksum: head?.checksum ?? '0',
      nextCursor: hasMore && last ? encodePeopleCursor({ usd: last.usd!, key: last.key! }) : null,
    },
  }
}
