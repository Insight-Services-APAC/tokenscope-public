import { sql } from 'drizzle-orm'
import { laneListSql } from '../../shared/usage/vendor'
import { CLAUDE_FAMILY_TOOLS } from '../../shared/usage/surface'
import { GITHUB_USAGE_TOOLS } from '../../shared/usage/github-surface'

export const CLAUDE_TOOLS = laneListSql(CLAUDE_FAMILY_TOOLS)
export const GITHUB_TOOLS = laneListSql(GITHUB_USAGE_TOOLS)
const LANED = laneListSql([...CLAUDE_FAMILY_TOOLS, ...GITHUB_USAGE_TOOLS])

export const vendorSplitAggregates = sql`
  COALESCE(SUM(u.cost_usd) FILTER (WHERE u.tool IN (${CLAUDE_TOOLS})), 0)::text AS claude,
  COALESCE(SUM(u.cost_usd) FILTER (WHERE u.tool IN (${GITHUB_TOOLS})), 0)::text AS copilot,
  COALESCE(SUM(u.cost_usd) FILTER (
    WHERE u.tool IS NULL OR u.tool NOT IN (${LANED})), 0)::text AS other`
