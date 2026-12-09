import {
  belowFloorBilledAxis,
  belowFloorClaudeWindow,
  belowFloorContext,
  belowFloorDayDetail,
  belowFloorFinanceTrust,
  belowFloorTierExposure,
  nextMonthStart,
  probeBilled,
  probeBilledAxisFloor,
  probeClaudeWindowFloor,
  probeContextFloor,
  probeDayDetailFloor,
  probeFinanceTrustFloor,
  probeMonthFloor,
  probePersonDay,
  probeTotalOnly,
  probeProjects,
  probeTierExposureFloor,
  probeUnitModelMix,
  probeUnitUsage,
  type BelowFloor,
  type LaneProbe,
} from './provider-lane-probes'

export { nextMonthStart }

// why(invariant): a month is retired only when every probed reader gives the identical answer from its own floor path after the delete; no reader is approximated by a hand-written comparison, so the table names the real function and the archiver calls it.
export type LaneReaderProof = 'probed' | 'stops-at-floor' | 'clamped-writer' | 'exempt'

export interface LaneReader {
  id: string
  label: string
  proof: LaneReaderProof
  files: readonly string[]
  consumers?: readonly string[]
  objects: readonly string[]
  floorPath: string
  grain: string
  clamp?: { files: readonly string[]; markers: readonly string[] }
  probes?: readonly LaneProbe[]
  floorProbe?: { probe: LaneProbe; check: BelowFloor }
  unprobed?: Readonly<Record<string, string>>
  why?: string
}

export const PROVIDER_LANE_READERS: readonly LaneReader[] = [
  {
    id: 'usage-rollup',
    label: 'the usage rollup and the person windows read from it',
    proof: 'probed',
    files: ['server/usage/source-writes.ts', 'server/workers/usage-rollup.ts'],
    consumers: ['server/usage/rollup-gate.ts', 'server/workers/usage-reconciliation.ts'],
    objects: ['v_complete_usage'],
    floorPath: 'usage_rollup_daily, which keeps its rows below the floor',
    grain: 'person and day, live path and rollup path, with the model mix and the Claude surface split',
    clamp: { files: ['server/workers/usage-rollup.ts'], markers: ['PROVIDER_ARCHIVE_FLOOR'] },
    probes: [probePersonDay],
    unprobed: {
      sourceWritesSql: 'a writer helper: its clamp is the floor marker below',
      SOURCE_WRITE_TABLES: 'a list of table names, no figure',
      drainRefreshQueue: 'the rollup writer: clamped at the floor, and what it leaves is read by the probed readers',
      runUsageRollup: 'the rollup writer: clamped at the floor, and what it leaves is read by the probed readers',
    },
  },
  {
    id: 'unaccounted-arm-2a',
    label: 'the unaccounted reconciliation (the provider model split)',
    proof: 'clamped-writer',
    files: ['server/usage/unaccounted-reconciliation.ts'],
    consumers: [
      'server/auth/first-use.ts',
      'server/usage/unaccounted-recompute.ts',
      'server/workers/reconciliation-backfill.ts',
      'server/workers/usage-reconciliation.ts',
    ],
    objects: [],
    floorPath: 'none: a retired day is never re-split; what it wrote stays in unaccounted_usage and is read through the person and project probes',
    grain: 'not compared: it writes nothing below the floor',
    clamp: { files: ['server/usage/unaccounted-reconciliation.ts'], markers: ['PROVIDER_ARCHIVE_FLOOR_SQL'] },
    why: 'The writer is clamped at the floor; every figure it left behind is read, and proven equal, through the person and project readers.',
  },
  {
    id: 'unit-usage-totals',
    label: 'the per-unit usage totals (Totals by Business Unit)',
    proof: 'probed',
    files: [],
    objects: [],
    floorPath: 'usage_unit_daily, which is never archived',
    grain: 'per day and per month: each unit, the company total, each region, the Microsoft part and the unit floor',
    probes: [probeUnitUsage],
  },
  {
    id: 'unit-billed-totals',
    label: 'the per-unit billed totals (Totals by Business Unit)',
    proof: 'probed',
    files: [],
    objects: [],
    floorPath: 'billed_unit_daily, which is never archived: where the billed drivers axis sends a window below the floor',
    grain: 'per day and per month: each unit, tool, class and grain, the company totals and the monthly series',
    probes: [probeBilled],
  },
  {
    id: 'month-floor',
    label: 'the earliest month the reports offer',
    proof: 'probed',
    files: ['server/reporting/month-floor.ts', 'server/api/v1/reports/meta.get.ts'],
    objects: ['v_usage_month_floor'],
    floorPath: 'the same view: the attribution record, unaccounted usage, the bill and reconciliation still hold the month',
    grain: 'the earliest month, once',
    probes: [probeMonthFloor],
  },
  {
    id: 'billed-drivers-axis',
    label: 'the billed Top drivers (by model, person, unit, region, surface)',
    proof: 'stops-at-floor',
    files: ['server/reporting/engine/billed-axis.ts'],
    consumers: ['server/reporting/engine/drivers.ts'],
    objects: ['v_provider_usage_fact_current'],
    floorPath: 'none: the window is clipped at the floor and says "Model and person detail is kept for the retention window. Totals by Business Unit go further back."; per-unit totals come from billed_unit_daily',
    grain: 'model and person detail stop at the floor (ruling on issue 699, question 2): the below-floor answer is the note and no split',
    clamp: { files: ['server/reporting/engine/billed-axis.ts'], markers: ['clipToDetailFloor', 'withStableFloor'] },
    floorProbe: { probe: probeBilledAxisFloor, check: belowFloorBilledAxis },
    why: 'Shows nothing below the floor and says so, so no figure can change there.',
  },
  {
    id: 'tier-exposure',
    label: 'the model tier card',
    proof: 'stops-at-floor',
    files: ['server/reporting/engine/tier-exposure.ts'],
    consumers: ['server/reporting/across-regions.ts', 'server/reporting/regional.ts'],
    objects: ['v_provider_usage_fact_current'],
    floorPath: 'none: the window is clipped at the floor and says so',
    grain: 'model, token and context detail stop at the floor (ruling on issue 699, question 2): the below-floor answer is the note and no bands',
    clamp: { files: ['server/reporting/engine/tier-exposure.ts'], markers: ['clipToDetailFloor', 'provider_usage_archive_state'] },
    floorProbe: { probe: probeTierExposureFloor, check: belowFloorTierExposure },
    why: 'Shows nothing below the floor and says so, so no figure can change there.',
  },
  {
    id: 'model-grain-live-readers',
    label: 'the live model mixes and project readers (project, person and Business Unit)',
    proof: 'probed',
    files: ['server/usage/complete-spend.ts', 'server/reporting/cost-centres.ts'],
    consumers: [
      'server/api/v1/me/cost-centres.get.ts',
      'server/api/v1/me/projects/[code]/index.get.ts',
      'server/api/v1/me/projects/[code]/team/export.get.ts',
      'server/api/v1/me/projects/[code]/team/ask.post.ts',
      'server/api/v1/me/usage.get.ts',
      'server/api/v1/projects/[id]/consumption.get.ts',
      'server/api/v1/reports/cost-centres/[ccId].get.ts',
      'server/api/v1/reports/cost-centres/[ccId]/people.get.ts',
      'server/api/v1/reports/export.get.ts',
      'server/agent-cost/project-agents-load.ts',
      'server/api/v1/reports/project/[code].get.ts',
      'server/ai-budget/unit-actions.ts',
      'server/ai-budget/unit-opening.ts',
      'server/assignments/preview.ts',
      'server/projects/budget-suggestion.ts',
      'server/projects/close-out.ts',
      'server/projects/outlook-load.ts',
      'server/projects/team-change.ts',
      'server/m365/limit-count.ts',
      'server/reporting/engine/budget-axis.ts',
      'server/system-access/project-costs.ts',
      'server/usage/my-project-cards.ts',
      'server/usage/project-agent-reads.ts',
      'server/usage/project-outlook-reads.ts',
      'server/workers/budget-alert.ts',
    ],
    objects: ['v_complete_usage', 'v_resolved_usage', 'v_resolved_usage_current'],
    floorPath: 'usage_rollup_daily, which keeps the model rows below the floor; the project readers take it by project_id and the person mix by teammate_id',
    grain: 'every project reader on its live and page path, and the Business Unit drivers on every axis, as each returns them',
    clamp: { files: ['server/usage/complete-spend.ts', 'server/reporting/cost-centres.ts'], markers: ['PROVIDER_ARCHIVE_FLOOR_SQL'] },
    probes: [probePersonDay, probeProjects, probeUnitModelMix],
    unprobed: {
      ONE_PROJECT_PAGE: 'an option constant, no query',
      oneProjectRowsSql: 'the row source every probed one-project reader builds from',
      pageTotalsFreshness: 'a pure fold over freshness states the probe already reads, no query',
      projectAxisRemainderLabel: 'a label function, no figure',
      zeroCostCentreResidual: 'a zero constant the residual reader falls back to',
      completeCostCentreProjectResidual: 'a one-unit wrapper over completeCostCentreProjectResiduals, which is probed',
    },
  },
  {
    id: 'total-only-view-consumers',
    label: 'readers of the usage views that use person, day, tool or unit totals and no model',
    proof: 'probed',
    files: [
      'scripts/cc-figure-audit.mjs',
      'scripts/migrate-smoke.mjs',
      'server/alerts/base-allowance.ts',
      'server/api/v1/admin/governance/personal-subscriptions.get.ts',
      'server/governance/reporting-snapshot.ts',
      'server/reporting/project-chargeback.ts',
      'server/reporting/project-depth.ts',
      'server/reporting/teammate.ts',
      'server/usage/ab-decomposition.ts',
      'server/usage/freshness.ts',
      'server/usage/me-live-copy.ts',
      'server/usage/me-tool-spend.ts',
      'server/utils/me-lens.ts',
      'server/utils/me-queries.ts',
      'server/workers/velocity-watch.ts',
    ],
    consumers: [
      'server/alerts/mail/figures.ts',
      'server/api/v1/admin/diagnostics/ab-decomposition.get.ts',
      'server/api/v1/admin/reporting-snapshots/[month].get.ts',
      'server/api/v1/admin/reporting-snapshots/[month]/close.post.ts',
      'server/api/v1/me/ai-budget.get.ts',
      'server/api/v1/me/home.get.ts',
      'server/api/v1/reports/teammate/[id]/export.get.ts',
      'server/api/v1/reports/teammate/[id]/index.get.ts',
      'server/utils/mcp.ts',
    ],
    objects: [],
    floorPath: 'the same views without the lane: proven by the person, project and unit probes, which call the readers these files call',
    grain: 'person, day, tool and unit totals as the probed readers return them (no model, no model gap reason)',
    probes: [probePersonDay, probeProjects, probeUnitUsage, probeTotalOnly],
    unprobed: {
      evaluateBaseAllowance: 'a worker that alerts on the figure getUnallocatedSummary returns (probed above); its own read (settled days from the usage rollup, the rest from the resolved view) only picks which people have a row on no project this month, and writes no spend figure',
      closeReportingSnapshot: 'writes a frozen snapshot of a month and refuses a closed one; the figures it freezes come from the probed readers',
      fetchProjectContribution: 'needs a signed-in viewer admission and drill token that a worker has no way to hold; its rows come from the probed project readers',
      splitProjectContribution: 'splits rows by the viewer drill grant; takes the rows fetchProjectContribution reads',
      subjectLane: 'builds the SQL fetchTeammateContribution runs, which is probed',
      latestUsageEventMinutes: 'the age of the newest event against now(), not a figure of a month',
      buildMeLensDisclosure: 'composes getMyDeclaredPersonal and the probed spend readers',
      myClaudeQuotaSpendIfPreview: 'a preview-switch wrapper over myClaudeQuotaSpend, which is probed',
      runVelocityWatch: 'a worker that alerts on the readers the probes already call, and writes no spend figure',
      liveRows: 'picks the relation a probed reader\'s live arm reads: the view, or one request\'s copy of exactly the rows that arm reads from the view in the same snapshot, so it changes no figure the probes prove',
      withLiveCopy: 'copies, for one request and dropped at commit, the rows the live arms would read from the view in the same snapshot; it writes no figure and keeps nothing',
    },
  },
  {
    id: 'finance-trust-github',
    label: 'the pooled GitHub accounts on the finance trust page',
    proof: 'stops-at-floor',
    files: ['server/reporting/finance-trust.ts'],
    consumers: ['server/api/v1/reports/finance/trust.get.ts', 'server/governance/recording-readiness.ts'],
    objects: ['provider_usage_fact'],
    floorPath: 'none: the list reads lane rows of unmatched GitHub accounts and is clamped at the floor, so a retired month lists none',
    grain: 'accounts and dollars per enterprise for accounts with no teammate; below the floor the list is empty',
    clamp: { files: ['server/reporting/finance-trust.ts'], markers: ['PROVIDER_ARCHIVE_FLOOR_SQL'] },
    floorProbe: { probe: probeFinanceTrustFloor, check: belowFloorFinanceTrust },
    why: 'Reads only lane rows above the floor, so it shows no account for a month the lane no longer holds.',
  },
  {
    id: 'my-usage-claude-window',
    label: 'My usage: the Claude surface split and web-search count',
    proof: 'stops-at-floor',
    files: ['server/usage/me-usage-window.ts'],
    consumers: ['server/api/v1/me/usage.get.ts', 'server/usage/month-recap.ts'],
    objects: [],
    floorPath: 'stops at the floor',
    grain: 'the web-search count: below the floor it is "not kept" with the note, never a zero; the surface dollars are probed in the usage-rollup entry',
    clamp: { files: ['server/usage/me-usage-window.ts'], markers: ['provider_usage_archive_state', 'clipToDetailFloor'] },
    floorProbe: { probe: probeClaudeWindowFloor, check: belowFloorClaudeWindow },
    why: 'Counts only days the lane still holds, and says the retention note instead of a number for an older range.',
  },
  {
    id: 'provider-day-detail',
    label: 'the provider detail of one person-day',
    proof: 'stops-at-floor',
    files: ['server/usage/provider-day-detail.ts'],
    consumers: ['server/api/v1/me/unaccounted/[id]/index.get.ts'],
    objects: [],
    floorPath: 'stops at the floor',
    grain: 'the provider detail of a person-day: below the floor the record keeps its amount and decision (from unaccounted_usage) and shows the retention note where the model and token lanes were',
    clamp: { files: ['server/usage/provider-day-detail.ts'], markers: ['archive_floor', 'providerDetailNote'] },
    floorProbe: { probe: probeDayDetailFloor, check: belowFloorDayDetail },
    why: 'Shows the lane rows of one record; a retired day shows the retention note and keeps the record amount.',
  },
  {
    id: 'context-residency',
    label: "a person's context-window split",
    proof: 'stops-at-floor',
    files: ['server/usage/context-residency.ts'],
    consumers: ['server/api/v1/me/usage.get.ts'],
    objects: [],
    floorPath: 'stops at the floor',
    grain: 'the context-window split: below the floor, or across it, no bands and no total, only the retention note',
    clamp: { files: ['server/usage/context-residency.ts'], markers: ['clipToDetailFloor', 'provider_usage_archive_state'] },
    floorProbe: { probe: probeContextFloor, check: belowFloorContext },
    why: 'Splits lane rows by context window from the floor up; a window reaching below it shows the retention note and no partial split.',
  },
  {
    id: 'teammate-freshness',
    label: "the freshness of a person's provider sources",
    proof: 'exempt',
    files: ['server/reporting/teammate-freshness.ts'],
    objects: [],
    floorPath: 'none',
    grain: 'not a figure: the newest write time of a source',
    why: 'Reads the newest pull time of a source for the window shown; it reports no amount and a window below the floor has no sources.',
  },
  {
    id: 'lane-writer',
    label: 'the provider lane writer (pull, transform, prune)',
    proof: 'clamped-writer',
    files: [
      'server/workers/provider-fact.ts',
      'server/workers/provider-transform.ts',
      'server/workers/provider-transform-github.ts',
    ],
    objects: [],
    floorPath: 'none: nothing is written below the floor; data that arrives for a retired day is logged in provider_usage_late_arrival and shown to admins as "arrived after archive"',
    grain: 'not compared: it writes nothing there',
    clamp: { files: ['server/workers/provider-fact.ts'], markers: ['PROVIDER_ARCHIVE_FLOOR', 'provider_usage_late_arrival'] },
    why: 'The upsert drops and logs facts below the floor, and the prune skips days below it.',
  },
  {
    id: 'provider-pull-writers',
    label: 'the provider pulls that write the bill and reconciliation rows the lane readers use',
    proof: 'clamped-writer',
    files: [],
    objects: [],
    floorPath: 'none: a pulled day below the floor is logged in provider_usage_late_arrival and not applied',
    grain: 'not compared: it writes nothing there',
    clamp: {
      files: [
        'server/workers/analytics-poller.ts',
        'server/workers/copilot-bill.ts',
        'server/workers/copilot-pool-bill.ts',
        'server/reconciliation/engine.ts',
      ],
      markers: ['provider_usage_late_arrival'],
    },
    why: 'The Anthropic pull, the Copilot seat bill, the Copilot pooled bill and the reconciliation pull skip and log any day or month below the floor, so a provider correction cannot change a retired figure through actual_spend, copilot_pool_bill, the overage allocation or reconciliation_record. The Microsoft 365 pulls write Microsoft 365 rows (m365 tables and their unaccounted_usage rows), which the provider lane never held, so retiring a month does not change them.',
  },
  {
    id: 'personal-field-removal',
    label: 'the removal of personal fields (an existence check on recent rows)',
    proof: 'exempt',
    files: ['server/identity/personal-removal.ts'],
    objects: [],
    floorPath: 'none',
    grain: 'not a figure: it asks whether a person has any row inside the retention window',
    why: 'The cutoff is at least twelve months back and the floor is never later, so a retired month is never what holds or frees a person.',
  },
  {
    id: 'archive-provider-lane',
    label: 'the archiver itself',
    proof: 'exempt',
    files: ['server/workers/archive-provider-lane.ts'],
    objects: [],
    floorPath: 'none',
    grain: 'not a reader of figures: it deletes the month once the probes agree',
    why: 'The only code that removes lane rows and moves the floor.',
  },
  {
    id: 'lane-labels',
    label: 'the names of the lane in a description or a type',
    proof: 'exempt',
    files: ['server/workers/registry.ts', 'shared/reports/types.ts'],
    objects: [],
    floorPath: 'none',
    grain: 'not a reader: the lane is only named in text',
    why: 'A worker description and a source-label type; neither reads a row.',
  },
  {
    id: 'dev-tooling',
    label: 'developer fixtures and coverage scripts',
    proof: 'exempt',
    files: ['scripts/seed-reporting-fixture.ts', 'scripts/coverage-estate.ts'],
    objects: [],
    floorPath: 'none',
    grain: 'not a product reader: they seed and measure a development database',
    why: 'Run by developers against a fixture database, never by the product.',
  },
]

export const PROVIDER_LANE_DB_OBJECTS: readonly string[] = [
  ...PROVIDER_LANE_READERS.flatMap((r) => r.objects),
  'ensure_monthly_partitions',
  'analyze_partitioned_lanes',
  'retire_provider_lane_partition',
]

export interface ReaderMismatch {
  reader: string
  label: string
  unit: string
  day: string
  usd: string
  tokens: string
  cells: number
  first?: string[]
}

export function describeMismatch(m: ReaderMismatch): string {
  const delta = Number(m.usd)
  const money = delta !== 0 ? `$${Math.abs(delta).toFixed(6).replace(/0+$/, '').replace(/\.$/, '')}` : null
  const by = money ?? 'a different result'
  const more = m.cells > 1 ? ` (${m.cells} cells differ)` : ''
  const listed = m.first && m.first.length > 0 ? `. First cells: ${m.first.join('; ')}` : ''
  return `${m.label} returns a different result after the month is retired: ${m.unit}, ${m.day}, by ${by}${more}${listed}`
}
