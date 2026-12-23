import { sql, type SQL } from 'drizzle-orm'
import { GITHUB_FIREWALL_EXCLUSIONS } from '../../shared/usage/github-surface'
import { laneListSql } from '../../shared/usage/vendor'
import {
  BILL_PROVIDERS,
  UNLISTED_BILL_PROVIDER,
  billProviderCaseSql,
  billProviderOfRow,
  type BillProvider,
} from '../../shared/usage/provider-capabilities'

export type BilledProvider = BillProvider

export type BilledCostClass = 'metered' | 'seat' | 'unclassified' | 'indicative' | 'company-line'

export const BILLED_CLASSES: readonly BilledCostClass[] = ['metered', 'seat', 'unclassified', 'indicative', 'company-line']

export const MICROSOFT_ONLY_CLASSES: readonly BilledCostClass[] = ['indicative', 'company-line']

export const BILLED_TOTAL_CLASSES: readonly BilledCostClass[] = ['metered', 'seat', 'unclassified']

export const CHARGEABLE_CLASSES: readonly BilledCostClass[] = ['metered', 'seat']

export const BILLED_COVERAGE_PROVIDERS = ['anthropic', 'github'] as const
export type BilledCoverageProvider = (typeof BILLED_COVERAGE_PROVIDERS)[number]

export const BILLED_OTHER_TOOL = 'other'

export const providerOfBilledTool = (tool: string): BilledProvider => billProviderOfRow(tool)

export const billedProviderCaseSql = (column: SQL): SQL => billProviderCaseSql(column)

export function providerPredicate(provider: BilledProvider, column: SQL = sql`a.tool`): SQL {
  if (provider === UNLISTED_BILL_PROVIDER) {
    const listed = [...GITHUB_FIREWALL_EXCLUSIONS, ...BILL_PROVIDERS.openai.products, ...BILL_PROVIDERS.microsoft.products]
    return sql`${column} NOT IN (${laneListSql(listed)})`
  }
  return sql`${column} IN (${laneListSql(BILL_PROVIDERS[provider].products)})`
}

export function isChargeableRow(
  row: { costClass: BilledCostClass; provider: BilledProvider; charged?: boolean },
  copilotMode: 'pool-utilisation' | 'chargeback',
): boolean {
  if (!CHARGEABLE_CLASSES.includes(row.costClass) || row.charged === false) return false
  return row.provider !== 'github' || copilotMode === 'chargeback'
}
