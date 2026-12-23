
export const AB_DECOMPOSITION_TERMS = [
  'nonCodeSurfaces',
  'licenceLanes',
  'copilotAgentUsage',
  'copilotUsageGap',
  'openaiGap',
  'quarantine',
  'floor',
  'chargebackExemptUsage',
  'populationDifference',
  'homingLoss',
  'unreconciledApiLag',
  'unreconciledApiStale',
] as const

export type AbDecompositionTermName = (typeof AB_DECOMPOSITION_TERMS)[number]
