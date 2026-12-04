import { sql, type SQL } from 'drizzle-orm'
import { GITHUB_ALL_CHARGEBACK_LANES, GITHUB_FIREWALL_EXCLUSIONS } from '../../shared/usage/github-surface'
import { M365_COPILOT_TOOL } from '../../shared/usage/microsoft-surface'
import { laneListSql } from '../../shared/usage/vendor'

export type BilledProvider = 'anthropic' | 'github' | 'microsoft'

export type BilledCostClass = 'metered' | 'seat' | 'unclassified' | 'indicative' | 'company-line'

export const BILLED_CLASSES: readonly BilledCostClass[] = ['metered', 'seat', 'unclassified', 'indicative', 'company-line']

export const MICROSOFT_ONLY_CLASSES: readonly BilledCostClass[] = ['indicative', 'company-line']

export const BILLED_TOTAL_CLASSES: readonly BilledCostClass[] = ['metered', 'seat', 'unclassified']

export const CHARGEABLE_CLASSES: readonly BilledCostClass[] = ['metered', 'seat']

export const BILLED_COVERAGE_PROVIDERS = ['anthropic', 'github'] as const
export type BilledCoverageProvider = (typeof BILLED_COVERAGE_PROVIDERS)[number]

export const BILLED_OTHER_TOOL = 'other'

export function providerOfBilledTool(tool: string): BilledProvider {
  if (tool === M365_COPILOT_TOOL) return 'microsoft'
  if ((GITHUB_ALL_CHARGEBACK_LANES as readonly string[]).includes(tool)) return 'github'
  return 'anthropic'
}

export function providerPredicate(provider: BilledProvider, column: SQL = sql`a.tool`): SQL {
  const github = laneListSql(GITHUB_ALL_CHARGEBACK_LANES)
  if (provider === 'github') return sql`${column} IN (${github})`
  if (provider === 'microsoft') return sql`${column} = ${M365_COPILOT_TOOL}`
  return sql`${column} NOT IN (${laneListSql(GITHUB_FIREWALL_EXCLUSIONS)}) AND ${column} <> ${M365_COPILOT_TOOL}`
}

export function isChargeableRow(
  row: { costClass: BilledCostClass; provider: BilledProvider },
  copilotMode: 'pool-utilisation' | 'chargeback',
): boolean {
  if (!CHARGEABLE_CLASSES.includes(row.costClass)) return false
  return row.provider !== 'github' || copilotMode === 'chargeback'
}
