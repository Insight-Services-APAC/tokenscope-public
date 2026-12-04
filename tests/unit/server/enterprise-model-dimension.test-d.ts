import type {
  EnterpriseCostRow,
  EnterpriseUsageRow,
} from '../../../server/anthropic/enterprise-client'

declare const cost: EnterpriseCostRow
declare const usage: EnterpriseUsageRow

const costModel: string | null | undefined = cost.model
const usageModel: string | null | undefined = usage.model

void costModel
void usageModel
