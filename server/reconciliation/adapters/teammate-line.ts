import type {
  ReconciledLine,
  ReconcileProvider,
  ReconcileCategory,
  SpendClass,
  IndicativeReason,
  UnitType,
} from '../types'

export interface TeammateLineInput {
  provider: ReconcileProvider
  enterpriseRef: string
  periodDate: string
  teammateId: string
  category: ReconcileCategory
  quantity: number
  unitType: UnitType
  amountUsd: number
  rateUsdPerUnit?: number
  spendClass: SpendClass
  indicativeReason?: IndicativeReason
  licenseOrg?: string | null
  facets?: { gross: number; discount: number; net: number }
  raw: unknown
}

export function reconciledTeammateLine(input: TeammateLineInput): ReconciledLine {
  const rateUsdPerUnit =
    input.rateUsdPerUnit !== undefined
      ? input.rateUsdPerUnit.toFixed(8)
      : input.quantity > 0
        ? (input.amountUsd / input.quantity).toFixed(8)
        : '0'
  const line: ReconciledLine = {
    provider: input.provider,
    enterpriseRef: input.enterpriseRef,
    licenseOrg: input.licenseOrg ?? null,
    periodDate: input.periodDate,
    subject: { kind: 'teammate', teammateId: input.teammateId },
    category: input.category,
    unit: { quantity: input.quantity, unitType: input.unitType },
    rateUsdPerUnit,
    amountUsd: input.amountUsd.toFixed(6),
    spendClass: input.spendClass,
    raw: input.raw,
  }
  if (input.facets) line.facets = input.facets
  if (input.indicativeReason) line.indicativeReason = input.indicativeReason
  return line
}
