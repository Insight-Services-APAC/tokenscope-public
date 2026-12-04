import { sql, type SQL } from 'drizzle-orm'

// why(security): COALESCE both facts; a NULL reaches the client as undefined, which reads as not provisional and fails open.
export const TEAMMATE_DRILL_FACTS_AGG: SQL = sql`bool_or(COALESCE(t.is_active, FALSE)) AS drill_is_active,
             bool_or(COALESCE(t.provisional, FALSE)) AS drill_is_provisional`

export const TEAMMATE_DRILL_FACTS: SQL = sql`COALESCE(t.is_active, FALSE) AS drill_is_active,
             COALESCE(t.provisional, FALSE) AS drill_is_provisional`

export interface TeammateDrillFactRow {
  drill_is_active: boolean | null
  drill_is_provisional: boolean | null
}

export interface TeammateDrillFacts {
  isActive: boolean
  isProvisional: boolean
}

export const NO_TEAMMATE_DRILL_FACTS: TeammateDrillFacts = { isActive: false, isProvisional: false }

export function teammateDrillFacts(row: TeammateDrillFactRow): TeammateDrillFacts {
  return {
    isActive: row.drill_is_active === true,
    isProvisional: row.drill_is_provisional === true,
  }
}

export function foldTeammateDrillFacts<R extends TeammateDrillFactRow>(
  rows: Iterable<R>,
  keyOf: (row: R) => string | null,
): Map<string, TeammateDrillFacts> {
  const out = new Map<string, TeammateDrillFacts>()
  for (const row of rows) {
    const key = keyOf(row)
    if (!key) continue
    const prev = out.get(key) ?? NO_TEAMMATE_DRILL_FACTS
    const next = teammateDrillFacts(row)
    out.set(key, {
      isActive: prev.isActive || next.isActive,
      isProvisional: prev.isProvisional || next.isProvisional,
    })
  }
  return out
}

export function teammateDrillDims(facts: TeammateDrillFacts): {
  teammate_active: string
  teammate_provisional: string
} {
  return {
    teammate_active: String(facts.isActive),
    teammate_provisional: String(facts.isProvisional),
  }
}
