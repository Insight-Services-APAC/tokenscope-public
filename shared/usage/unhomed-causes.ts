export const UNHOMED_CAUSES = [
  'no-region',
  'region-no-unit',
  'no-cost-owning-ancestor',
  'pooled-copilot',
] as const

export type UnhomedCause = (typeof UNHOMED_CAUSES)[number]
