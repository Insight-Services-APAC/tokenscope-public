import { sql } from 'drizzle-orm'
import type { PostgresJsDatabase } from 'drizzle-orm/postgres-js'
import { LIKE_ESCAPE } from './sql-like'

type Db = PostgresJsDatabase<Record<string, unknown>>

export function validateExclusionPattern(raw: string): string | null {
  const p = raw.trim().toLowerCase()
  if (!p) return 'Pattern is empty.'
  if (p.length > 200) return 'Pattern is too long (max 200 characters).'
  if (/^\*+$/.test(p)) return 'Pattern matches everything — pin a domain (e.g. *@*.onmicrosoft.com).'
  const at = p.lastIndexOf('@')
  const domain = at >= 0 ? p.slice(at + 1) : p
  const literalLabels = domain
    .replace(/\*/g, '')
    .split('.')
    .filter((l) => /[a-z0-9]/.test(l))
  if (literalLabels.length < 2) {
    return 'Pattern must pin a real domain after "@" (e.g. *@contoso.onmicrosoft.com).'
  }
  return null
}

export function upnGlobMatches(pattern: string, upn: string): boolean {
  const p = pattern.trim().toLowerCase()
  const u = upn.toLowerCase()
  let pi = 0
  let ui = 0
  let star = -1
  let resume = 0
  while (ui < u.length) {
    if (pi < p.length && p[pi] === '*') {
      star = pi++
      resume = ui
    } else if (pi < p.length && p[pi] === u[ui]) {
      pi++
      ui++
    } else if (star >= 0) {
      pi = star + 1
      ui = ++resume
    } else {
      return false
    }
  }
  while (pi < p.length && p[pi] === '*') pi++
  return pi === p.length
}

// why(security): bind LIKE_ESCAPE as a parameter; a literal ESCAPE '\' collapses to an empty escape and disables the escaping
export function upnGlobToSqlLike(pattern: string): string {
  return pattern
    .trim()
    .toLowerCase()
    .replace(/\*+/g, '*')
    .split('*')
    .map((seg) => seg.replace(/[\\%_]/g, `${LIKE_ESCAPE}$&`))
    .join('%')
}

export function isExcludedUpn(upn: string | null | undefined, patterns: string[]): boolean {
  if (!upn || patterns.length === 0) return false
  const u = upn.toLowerCase()
  for (const p of patterns) {
    if (upnGlobMatches(p, u)) return true
  }
  return false
}

export async function loadDirectoryExclusionPatterns(db: Db): Promise<string[]> {
  const rows = await db.execute<{ pattern: string }>(sql`
    SELECT pattern FROM directory_exclusion_pattern ORDER BY lower(pattern)
  `)
  const out: string[] = []
  for (const r of rows) {
    const bad = validateExclusionPattern(r.pattern)
    if (bad) {
      console.warn(`[directory-exclusions] skipping invalid stored pattern ${JSON.stringify(r.pattern)}: ${bad}`)
      continue
    }
    out.push(r.pattern)
  }
  return out
}
