import type { RegionalReport } from '../../../../app/components/reporting/regional/regional-view-types'
import type { ProviderSplit } from '../../../../shared/reports/types'

export const regionalViewGlobal = {
  stubs: {
    NuxtLink: { props: ['to'], template: '<a :href="to"><slot /></a>' },
    DateRangeControl: true,
    LaneToggle: true,
    LaneSwitchLink: true,
    UiRegionSelector: true,
    ClientOnly: { template: '<div><slot /></div>' },
    VChart: true,
    ReportingLineCard: true,
  },
}

export const meta = {
  month: '2026-07',
  monthFloor: '2026-01',
  asOfDate: '2026-07-10',
  providerStates: [
    { vendor: 'anthropic' as const, state: 'settling' as const, settlesAt: '2026-08-30', closeRun: false as const },
    { vendor: 'usage' as const, state: 'settling' as const, settlesAt: '2026-09-04', closeRun: false as const },
  ],
  scope: 'regional' as const,
}

export const providerSplit: ProviderSplit = {
  claudeCode: { spendUsd: 32, activeUsers: 2 },
  copilotCli: { spendUsd: 15, activeUsers: 1 },
  copilotAgent: { spendUsd: 0, activeUsers: 0 },
  other: { spendUsd: 3, activeUsers: 1 },
}

export function makeReport(over: Partial<RegionalReport> = {}): RegionalReport {
  return {
    meta,
    region: { id: 'r1', code: 'ra', displayName: 'Region A' },
    regionOptions: [],
    drill: null,
    kpis: { genuineUsd: 50, chargeableUsd: 12, anthropicChargeableUsd: 12, tokens: 1000, activeUsers: 2, momDeltaPct: null, chargeMomDeltaPct: null, billedTeammates: 1, billedTokens: 800, avgChargePerBilledUser: 12 },
    copilot: { mode: 'pool-utilisation', pending: true, chargeableUsd: null },
    forecast: null,
    actualUsd: 50,
    dailyMetrics: [
      { day: '2026-07-02', genuineUsd: 20, tokens: 500, activeUsers: 2 },
      { day: '2026-07-03', genuineUsd: 30, tokens: 500, activeUsers: 2 },
    ],
    budgetCoverage: {
      scopeLabel: 'Region A',
      totalUsd: 50,
      budgetedUsd: 8,
      taggedNoBudgetUsd: 12,
      untaggedUsd: 25,
      untaggableUsd: 5,
    },
    chargeDaily: [
      { day: '2026-07-02', chargeUsd: 6 },
      { day: '2026-07-03', chargeUsd: 6 },
    ],
    chargebackProviderSplit: { anthropicUsd: 12, copilotUsd: null },
    chargebackLanes: [
      { lane: 'claude', chargeUsd: 10 },
      { lane: 'claude-ai', chargeUsd: 2 },
    ],
    practices: [{ key: 'a', label: 'Practice A', value: 50, spendClass: 'indicative', isDefault: false }],
    chargebackByCostCentre: [
      { key: 'cou-a', label: 'Practice A', value: 12 },
      { key: '__unallocated', label: 'Unallocated', value: 0 },
    ],
    vendorSplit: null,
    exceptions: [],
    velocityThreshold: 0.25,
    providerSplit,
    ...over,
  }
}
