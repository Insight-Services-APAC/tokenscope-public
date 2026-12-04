// why(security): destructive, heavy or money-settling workers stay cron-only; one click is the wrong blast radius.
export const UI_TRIGGERABLE_WORKER_NAMES = [
  'identity-sync',
  'reconciliation',
  'reconciliation-sync',
  'reconciliation-gap',
  'usage-reconciliation',
  'placement-sync',
  'region-reenrichment',
  'aggregate-rollup',
  'went-silent',
  'github-coverage-sweep',
] as const

export const UI_MONEY_WORKER_NAMES: ReadonlySet<string> = new Set(['reconciliation-sync', 'usage-reconciliation'])
