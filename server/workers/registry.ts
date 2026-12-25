import type { PreviewFeature, PreviewSwitches } from '../../shared/preview-features'
import { workerVisible } from './registry-visibility'
import { consola } from 'consola'
import type { PostgresJsDatabase } from 'drizzle-orm/postgres-js'
import type * as schema from '../../drizzle/schema'
import { runScheduledAggregateRollup } from './aggregate-rollup'
import { runUsageRollup } from './usage-rollup'
import { advanceCacheReadsHandoff } from '../usage/cache-reads-handoff'
import { advanceUnpricedRecordsHandoff, advanceUnpricedTokensHandoff } from '../usage/unpriced-tokens-handoff'
import { runArchiveLedger } from './archive-ledger'
import { runArchiveProviderLane } from './archive-provider-lane'
import { runAnalyticsPollReconciledOrgs, sourceForOrg } from './analytics-poller'
import { runPlacementSync } from './placement-sync'
import { runRegionReenrichment } from './region-reenrichment'
import { runPlacementCheck, runScheduledPlacementCheck } from './placement-check'
import { runM365CreditsPull } from './m365-credits-pull'
import { runM365SeatsRead } from './m365-seats-read'
import { runAgentCostPull } from './agent-cost-pull'
import { runRateRefresh } from './rate-refresh'
import { runM365PeoplePull } from './m365-people-pull'
import { runPrivilegedIdentityCleanup } from './privileged-identity-cleanup'
import { runPendingPlacementGc } from './pending-placement-gc'
import {
  runReadJoiner,
  selectJoinableInstances,
  recordJoinerSelectionCap,
  type JoinResult,
} from './azure-monitor-reader'
import { runBudgetAlert } from './budget-alert'
import { runConnectorHealth } from './connector-health'
import { runEndingSoon } from './ending-soon'
import { runBudgetEnding } from './budget-ending'
import { runUsageAssignments } from './usage-assignments'
import { runHeartbeatCoverage } from './heartbeat-coverage'
import { runAttributionGap } from './attribution-gap'
import { runMitigationQuery } from './mitigation-query'
import { runReconciliation } from './reconciliation'
import { runCopilotPoolBill, failIfNothingRead } from './copilot-pool-bill'
import { runReconciliationGap } from './reconciliation-gap'
import { runReconciliationSync } from './reconciliation-sync'
import { failIfNoOpenAiWorkspaceRead, runOpenAiWorkspaceSync } from './openai-workspace-sync'
import { reconcileOpenAiClosedDays } from '../usage/openai-reconciliation'
import { runReconciliationBackfill } from './reconciliation-backfill'
import { runTelemetryRecovery } from './telemetry-recovery'
import { runIdentitySync } from './identity-sync'
import { runUsageReconciliation } from './usage-reconciliation'
import { runSessionGc } from './session-gc'
import { runSoftPurge } from './soft-purge'
import { runVelocityWatch } from './velocity-watch'
import { runFinopsNightly } from '../finops/nightly'
import { runWentSilent } from './went-silent'
import { runFeedbackGithub } from '../feedback/github/run'
import { runAlertMail } from '../alerts/mail/run'
import { runReadPathHealth } from './read-path-health'
import { runGovernanceKeyBackfill } from './governance-key-backfill'
import { runGovernanceRecompute } from './governance-recompute'
import { runGithubCoverageSweep } from './github-coverage-sweep'
import { runProviderTransform } from './provider-transform'
import { runOpsAlert } from './ops-alert'
import { getTelemetryReader, emptyParseCounters, type TelemetryReader } from '../azure/reader'
import { DISPATCH_TIMEOUT_MS } from '../../shared/workers/dispatch-budget'
import {
  readSourceCoverage,
  withUsageArrival,
  SOURCE_COVERAGE_WINDOW_MINUTES,
  USAGE_ARRIVAL_MIN_TIMEOUT_MS,
  USAGE_ARRIVAL_RESERVE_MS,
  USAGE_ARRIVAL_TIMEOUT_MS,
  storedWindowMinutesAfter,
  USAGE_SETTLE_MINUTES,
  type SourceCoverage,
} from '../azure/dcr-metrics'
import { UI_TRIGGERABLE_WORKER_NAMES } from '../../shared/workers/ui-triggerable'
import { ANTHROPIC_REVISION_WINDOW_DAYS } from '../usage/source-observation'

type Db = PostgresJsDatabase<typeof schema>

export interface WorkerRunContext {
  runId: string | null
  opts?: {
    deepRescan?: boolean
    lookbackDays?: number
    sessionIds?: string[]
    // why(security): the destructive apply gate is reachable only through the signed HMAC worker body, never the UI trigger
    apply?: boolean
    startingAt?: string
    endingAt?: string
    externalOrgId?: string
    retryFailed?: boolean
    scheduled?: boolean
    // why(invariant): the admin's "Check months now" sets it, so a click records each month's verdict and can never retire one, even with PROVIDER_LANE_ARCHIVE_ENABLED on
    dryRun?: boolean
  }
}

export interface WorkerEntry {
  name: string
  run: (db: Db, ctx?: WorkerRunContext) => Promise<unknown>
  recommendedCron: string
  description: string
  preview?: PreviewFeature
}

// why(provider): Anthropic cost data may be revised for up to 30 days, so the poll window trails by that revision window
export { ANTHROPIC_REVISION_WINDOW_DAYS }

export function analyticsPollWindow(now: Date): { startingAt: string; endingAt: string } {
  const start = new Date(now)
  start.setUTCDate(start.getUTCDate() - ANTHROPIC_REVISION_WINDOW_DAYS)
  return {
    startingAt: start.toISOString().slice(0, 10),
    endingAt: now.toISOString().slice(0, 10),
  }
}

export const WORKERS: ReadonlyArray<WorkerEntry> = [
  {
    name: 'analytics-poll',
    run: (db, ctx) => {
      const { startingAt, endingAt, externalOrgId } = ctx?.opts ?? {}
      const window =
        startingAt && endingAt && startingAt <= endingAt
          ? { startingAt, endingAt }
          : analyticsPollWindow(new Date())
      return runAnalyticsPollReconciledOrgs(db, window, { onlyExternalOrgId: externalOrgId })
    },
    recommendedCron: '*/15 * * * *',
    description:
      'Poll reconciled Anthropic orgs for new actual_spend rows (per-surface lanes; signed {startingAt,endingAt,externalOrgId} body re-pulls history, scoped to one org)',
  },
  {
    name: 'placement-sync',
    run: (db) => runPlacementSync(db),
    recommendedCron: '*/30 * * * *',
    description: 'Provision+place cost-bearing users from the owed-bill queue (bill-driven placement)',
  },
  {
    name: 'region-reenrichment',
    run: (db) => runRegionReenrichment(db),
    recommendedCron: '0 */6 * * *',
    description: 'Re-derive region for bill teammates on a holding node (mig 0068 heal/backfill; rehome-safe only)',
  },
  {
    name: 'placement-check',
    run: (db, ctx) =>
      ctx?.opts?.scheduled === true
        ? runScheduledPlacementCheck(db)
        : runPlacementCheck(db, { retryFailed: ctx?.opts?.retryFailed === true }),
    recommendedCron: '17 * * * *',
    description:
      'Hourly: once the top of the organisation is set in Org setup, start a placement-check cycle when the monthly or weekly re-read is due, gather directory evidence (attributes + full manager chain) for up to 150 people not yet checked in it, and once everyone is read look up each active unit owner and region leader. The admin page runs the same pass on demand; {retryFailed:true} re-gathers only failed lookups (docs/design/org-setup/00-spec.md)',
  },
  {
    name: 'm365-credits-pull',
    run: (db) => runM365CreditsPull(db),
    recommendedCron: '20 * * * *',
    description:
      'Hourly, preview m365-copilot only: Microsoft 365 Copilot credits for the whole company (credits per service per UTC day, the funding report, the prepaid balance once a day), then the overage and prepaid run-out alerts. A missing day is never zero (docs/design/ideas/m365-copilot-credits/spec.md D1 to D3)',
    preview: 'm365-copilot',
  },
  {
    name: 'm365-people-pull',
    run: (db) => runM365PeoplePull(db),
    recommendedCron: '35 * * * *',
    description:
      'Hourly, preview m365-copilot only: Microsoft 365 Copilot credits per person per UTC day (billable use only), the larger sessions of people who break their usage down, and once a day the spending limits and who falls under them. People Microsoft names are created from the directory, at most the ramp\'s cap a day (docs/design/ideas/m365-copilot-credits/performance.md, #709)',
    preview: 'm365-copilot',
  },
  {
    name: 'm365-seats-read',
    run: (db) => runM365SeatsRead(db),
    recommendedCron: '40 2 * * *',
    description:
      'Daily, preview m365-copilot only: the Microsoft 365 Copilot usage report (last use per person and app) against the roster\'s Copilot licences, then seats and idle seats per Business Unit, kept per UTC day as history. A tenant that hides names gets a company estimate only (docs/design/ideas/m365-copilot-credits/spec.md, #708)',
    preview: 'm365-copilot',
  },
  {
    name: 'agent-cost-pull',
    run: (db) => runAgentCostPull(db),
    recommendedCron: '25 */6 * * *',
    description:
      'Every 6 hours, only when an agent cost export container is set: reads the daily cloud cost export (actual cost, month to date, CSV) and stores each tagged Foundry agent cost per UTC day, plus how far the export has been delivered. Does nothing, and makes no network call, when no container is set',
  },
  {
    name: 'rate-refresh',
    run: (db) => runRateRefresh(db),
    recommendedCron: '50 5 * * *',
    description:
      'Daily: reads the public model price file (NUXT_RATE_REFRESH_URL) and keeps the organisation rate cards for Claude Code, Codex and Copilot at list price, as a new card version from that UTC day. Never changes a price a person set; holds a price of zero or less, or one that more than doubled or halved, for an Admin. Does nothing, and makes no network call, when NUXT_RATE_REFRESH_ENABLED is false',
  },
  {
    name: 'privileged-identity-cleanup',
    run: (db, ctx) => runPrivilegedIdentityCleanup(db, { apply: ctx?.opts?.apply === true }),
    recommendedCron: '30 4 * * *',
    description: 'Report/clean teammate rows matching the directory-exclusion policy (#121; report-only unless a signed {apply:true} body + cap)',
  },
  {
    name: 'pending-placement-gc',
    run: (db) => runPendingPlacementGc(db),
    recommendedCron: '0 4 * * *',
    description: 'GC replayed owed bills from pending_placement (mig 0066) past the 90-day retention window',
  },
  {
    name: 'azure-monitor-read',
    run: async (db, ctx) => {
      const tickStartedAtMs = Date.now()
      const override = ctx?.opts?.sessionIds
      const scoped = Boolean(override && override.length > 0)
      let sourceCoverage: SourceCoverage | null = null
      if (!scoped) {
        try {
          sourceCoverage = await readSourceCoverage({
            dcrResourceId: process.env.NUXT_AZURE_DCR_RESOURCE_ID,
            miClientId: process.env.NUXT_AZURE_MI_CLIENT_ID,
          })
        } catch (e) {
          consola.error('[azure-monitor-read] source-coverage probe threw; attribution is unaffected', e)
          sourceCoverage = null
        }
      }
      const refineCoverage = (
        coverage: SourceCoverage | null,
        rowsWritten: number,
        readerFor: () => TelemetryReader,
      ) => {
        const elapsedMs = Math.max(0, Date.now() - tickStartedAtMs)
        const leftMs = DISPATCH_TIMEOUT_MS - elapsedMs - USAGE_ARRIVAL_RESERVE_MS
        const timeoutMs = Math.min(USAGE_ARRIVAL_TIMEOUT_MS, leftMs)
        if (timeoutMs < USAGE_ARRIVAL_MIN_TIMEOUT_MS) return withUsageArrival(coverage, rowsWritten, undefined)
        return withUsageArrival(coverage, rowsWritten, () => {
          const arrivalReader = readerFor()
          if (!arrivalReader.usageArrival) throw new Error('this reader cannot count arrivals')
          return arrivalReader.usageArrival({
            windowMinutes: SOURCE_COVERAGE_WINDOW_MINUTES,
            settleMinutes: USAGE_SETTLE_MINUTES,
            storedWindowMinutes: storedWindowMinutesAfter(elapsedMs),
            timeoutMs,
          })
        })
      }
      const { ids: sessionIds, capHit } =
        scoped ? { ids: override!, capHit: null } : await selectJoinableInstances(db)
      if (!scoped) {
        try {
          await recordJoinerSelectionCap(db, capHit)
        } catch (e) {
          consola.error('[azure-monitor-read] selection-cap signal failed; attribution is unaffected', e)
        }
      }
      const deepRescan = ctx?.opts?.deepRescan ?? false
      if (sessionIds.length === 0) {
        return {
          sessionsProcessed: 0,
          attributionRowsWritten: 0,
          usageRowsFetched: 0,
          newEventsSeen: 0,
          sourceCoverage: await refineCoverage(sourceCoverage, 0, () => getTelemetryReader({})),
          staleDismissalsReturned: 0,
          spansSkippedNoRateCard: 0,
          parseCounters: emptyParseCounters(),
          telemetryOnlySpend: [],
          costingRungs: { provider: 0, rateCard: 0, carrier: 0, skipped: 0 },
          spansSpilledUnauthorized: 0,
          sessionRecordsRepointed: 0,
          sessionReportsRefused: 0,
          projectFallbackRetries: 0,
          spansSpilledEnded: 0,
          errors: 0,
          deepRescan: false,
          signalRowsWritten: 0,
          selectionCapHit: null,
          lookbackDaysApplied: null,
          scoped: false,
          signalErrors: 0,
          devicesSelected: 0,
          devicesAttempted: 0,
          deadlineHit: false,
          oldestReadAgeMinutes: null,
          devicesNeverRead: 0,
          rotationStampFailed: false,
          heapUsedPeakMb: null,
        } satisfies JoinResult
      }
      const reader = getTelemetryReader({ lookbackDays: ctx?.opts?.lookbackDays })
      const joined = await runReadJoiner(db, reader, {
        sessionIds,
        deepRescan,
        selectionCapHit: capHit,
        sourceCoverage,
        scoped,
        stampReadAt: !scoped && !deepRescan,
        startedAtMs: tickStartedAtMs,
      })
      return {
        ...joined,
        sourceCoverage: await refineCoverage(joined.sourceCoverage ?? null, joined.attributionRowsWritten, () => reader),
      } satisfies JoinResult
    },
    recommendedCron: '*/5 * * * *',
    description: 'Join recent OTel spans into attribution_record',
  },
  {
    name: 'mitigation-query',
    run: (db) => runMitigationQuery(db),
    recommendedCron: '*/30 * * * *',
    description: 'Re-evaluate active mitigations against current spend',
  },
  {
    name: 'reconciliation',
    run: (db) => runReconciliation(db),
    recommendedCron: '0 */1 * * *',
    description: 'Detect OTel-vs-Anthropic attribution gaps, emit untagged-backlog items',
  },
  {
    name: 'reconciliation-gap',
    run: (db) => runReconciliationGap(db),
    recommendedCron: '0 */6 * * *',
    description:
      'Raise a first-class reconciliation-gap alert when OTel-attributed vs Anthropic-actuals diverges past the bar (ADR-0005 §4)',
  },
  {
    name: 'reconciliation-sync',
    run: (db, ctx) => runReconciliationSync(db, { runId: ctx?.runId ?? null }),
    recommendedCron: '0 */1 * * *',
    description:
      'Pull vendor billing via the registered adapters (Anthropic, GitHub) and reconcile into reconciliation_record, for every org or enterprise with a credential',
  },
  {
    name: 'openai-workspace-sync',
    run: async (db, ctx) => failIfNoOpenAiWorkspaceRead(
      await runOpenAiWorkspaceSync(db, { ...ctx?.opts, afterPersist: reconcileOpenAiClosedDays }),
    ),
    recommendedCron: '15 */2 * * *',
    description: 'Refresh bounded closed days of OpenAI workspace usage and map provider members to teammates',
  },
  {
    name: 'identity-sync',
    run: (db) => runIdentitySync(db),
    recommendedCron: '0 3 * * *',
    description:
      'Seed teammate_identity_map from provider seats/SCIM directories via the registered resolvers (GitHub today)',
  },
  {
    name: 'usage-reconciliation',
    run: (db) => runUsageReconciliation(db),
    recommendedCron: '0 */2 * * *',
    description:
      'Reconcile provider API usage truth vs OTel-captured per (teammate, day); upsert the taggable "unaccounted usage" records, detect over-emission, and lift any developer quarantine whose conversation strayed outside its flag\'s (UTC day, tool) cell, escalating the flag, and send each newly escalated flag to its region admins\' inbox (provider-billing-attribution-model.md §A)',
  },
  {
    name: 'reconciliation-backfill',
    run: (db, ctx) => runReconciliationBackfill(db, { runId: ctx?.runId ?? null }),
    recommendedCron: '*/15 * * * *',
    description:
      'Drain the admin backfill queue: pull a historical window for one credential scope + run §A reconcile so older days surface as unaccounted usage (provider-billing-attribution-model.md §A)',
  },
  {
    name: 'telemetry-recovery',
    run: (db, ctx) => runTelemetryRecovery(db, { runId: ctx?.runId ?? null }),
    recommendedCron: '*/5 * * * *',
    description:
      'Drain widened re-reads one instance-day at a time: operator recoveries and the scheduled daily 7-day pass that recovers late telemetry (mig 0093, 0148)',
  },
  {
    name: 'copilot-pool-bill',
    run: async (db) => failIfNothingRead(await runCopilotPoolBill(db)),
    recommendedCron: '0 5 * * *',
    description:
      'Read the enterprise billing usage report → write the POOLED Copilot chargeback (copilot_pool_bill), homed org→CoU. A reader, not a calculator (provider-billing-attribution-model.md §B).',
  },
  {
    name: 'budget-ending',
    run: (db) => runBudgetEnding(db),
    recommendedCron: '30 8 * * *',
    description:
      "Warn a project's managers 14 days before the last budget day when the project carries on and no later budget exists (one inbox line per project)",
  },
  {
    name: 'ending-soon',
    run: (db) => runEndingSoon(db),
    recommendedCron: '0 8 * * *',
    description:
      'Warn devs assigned to / contributing on a project entering its end_date window (D3); one inbox item per (dev, project)',
  },
  {
    name: 'usage-assignments',
    run: (db) => runUsageAssignments(db),
    recommendedCron: '35 * * * *',
    description:
      'Hourly, preview ai-budget only: the assignment timers (Count everyone). Lapse a waiting assignment after 30 days, ask the assigner of an open one to confirm it every 90, tell them a week before one stops',
    preview: 'ai-budget',
  },
  {
    name: 'session-gc',
    run: (db) => runSessionGc(db),
    recommendedCron: '0 2 * * *',
    description: 'Garbage-collect expired session attestations',
  },
  {
    name: 'soft-purge',
    run: (db) => runSoftPurge(db),
    recommendedCron: '0 3 * * *',
    description: 'Apply soft-deletion retention to expired rows',
  },
  {
    name: 'archive-ledger',
    run: (db) => runArchiveLedger(db),
    recommendedCron: '0 4 1 * *',
    description: 'Archive cold attribution_record partitions to warm storage + retire (off by default)',
  },
  {
    name: 'archive-provider-lane',
    run: (db, ctx) =>
      runArchiveProviderLane(db, { deadline: Date.now() + 150_000, ...(ctx?.opts?.dryRun ? { enabled: false } : {}) }),
    recommendedCron: '0 5 1 * *',
    description:
      'Retention for the provider lane (off unless PROVIDER_LANE_ARCHIVE_ENABLED=true): checks months older than the window (13 by default) and records per month whether every reader of the lane returns the same figures without it; with it on, retires the ready months',
  },
  {
    name: 'aggregate-rollup',
    run: (db) => runScheduledAggregateRollup(db),
    recommendedCron: '*/15 * * * *',
    description:
      'Materialise attribution_aggregate (teammate/project × day × tool × model × token_type) — the consumption-dashboard read path',
  },
  {
    name: 'usage-rollup',
    run: async (db) => {
      await advanceCacheReadsHandoff(db)
      await advanceUnpricedTokensHandoff(db)
      await advanceUnpricedRecordsHandoff(db)
      return runUsageRollup(db)
    },
    recommendedCron: '7,22,37,52 * * * *',
    description:
      'Materialise usage_rollup_daily from v_complete_usage (day-grain §A) — the region reporting read path',
  },
  {
    name: 'velocity-watch',
    run: (db) => runVelocityWatch(db),
    recommendedCron: '50 23 * * 0',
    description: 'Detect per-teammate weekly velocity above 25% over 4-week trailing mean',
  },
  {
    name: 'finops-levers',
    run: (db) => runFinopsNightly(db),
    recommendedCron: '20 * * * *',
    description: 'Snapshot each person\'s savings levers for the last settled day, then the Practice figures for that day and the last 13 weeks, resumable within the dispatch budget',
  },
  {
    name: 'connector-health',
    run: (db) => runConnectorHealth(db),
    recommendedCron: '*/30 * * * *',
    description: 'Emit sync-conflict items from pending sync_conflict rows',
  },
  {
    name: 'budget-alert',
    run: (db) => runBudgetAlert(db),
    recommendedCron: '0 * * * *',
    description: 'Scan complete spend (Claude + Copilot) vs allocation, emit over-budget inbox items',
  },
  {
    name: 'alert-mail',
    // why(invariant): feedback goes first and never throws, so an answer read from GitHub is in this run and a fault with GitHub stops no email.
    run: async (db) => ({ ...(await runFeedbackGithub(db)), ...(await runAlertMail(db)) }),
    recommendedCron: '*/15 * * * *',
    description: 'Alert upkeep (expire notices, delete old cleared episodes), then queue and send the emails people opted into; no email when mail is not configured. First, when an admin turned it on, feedback to and from GitHub (docs/design/ideas/in-app-feedback/SPEC.md)',
  },
  {
    name: 'went-silent',
    run: (db) => runWentSilent(db),
    recommendedCron: '0 */1 * * *',
    description:
      'Alert the owning teammate when a live instance\'s emit credential is being rejected at /bearer (bearer-auth-failed); auto-resolve on recovery',
  },
  {
    name: 'read-path-health',
    run: (db) => runReadPathHealth(db),
    recommendedCron: '*/15 * * * *',
    description:
      'Alert admins when the OTel read path (azure-monitor-read) has silently stalled/failed while clients still emit; auto-resolve on recovery',
  },
  {
    name: 'attribution-gap',
    run: (db) => runAttributionGap(db),
    recommendedCron: '*/30 * * * *',
    description:
      'Alert admins when an individual device is minting ingest credentials (so it is emitting) while its attribution has fallen days behind — the silent "spend goes nowhere" outage class; auto-resolves when the gap closes',
  },
  {
    name: 'heartbeat-coverage',
    run: (db) => runHeartbeatCoverage(db),
    recommendedCron: '*/30 * * * *',
    description:
      'Quarantine "unverified spend" — sessions whose claimed instance has no covering /bearer heartbeat (cross-instance-spoof signal). Informational only; never auto-revokes (MCP backbone §heartbeat-coverage)',
  },
  {
    name: 'governance-key-backfill',
    run: (db) => runGovernanceKeyBackfill(db),
    // why(security): money-adjacent bulk UPDATE, so cron/HMAC-only and not UI-triggerable
    recommendedCron: '0 * * * *',
    description:
      'Resolve provider_org_id/provider_enterprise_id governance keys on historical actual_spend/reconciliation_record/pending_placement rows the ingest-time writers could not stamp; parks truly-unresolvable rows for operator review (docs/design/usage-completeness-and-provider-governance.md §8.4)',
  },
  {
    name: 'governance-recompute',
    run: (db) => runGovernanceRecompute(db),
    // why(security): money-adjacent bulk UPDATE, so cron/HMAC-only and not UI-triggerable
    recommendedCron: '*/15 * * * *',
    description:
      'Recompute actual_spend.chargeback_exempt in every period from authoritative provider_org/provider_enterprise.billing, resuming from a persisted (date, id) cursor and wrapping to the oldest row at the end; personal declarations never participate (docs/design/usage-completeness-and-provider-governance.md §4.1/§8.4)',
  },
  {
    name: 'github-coverage-sweep',
    run: (db) => runGithubCoverageSweep(db),
    recommendedCron: '0 * * * *',
    description:
      'Compute + persist GitHub enterprise-org coverage (mislinked/coverage-unknown/stale/not-installed/suspended/not-onboarded/connected) for every registered GitHub enterprise, dispatching a deduplicated admin inbox alert on a transition into a non-connected state or a capability loss (docs/design/usage-completeness-and-provider-governance.md §6)',
  },
  {
    name: 'provider-transform',
    run: (db, ctx) => {
      const { startingAt, endingAt, externalOrgId } = ctx?.opts ?? {}
      const window =
        startingAt && endingAt && startingAt <= endingAt
          ? { startingAt, endingAt }
          : analyticsPollWindow(new Date())
      return runProviderTransform(db, {
        ...window,
        source: externalOrgId ? sourceForOrg(externalOrgId) : undefined,
      })
    },
    recommendedCron: '0 * * * *',
    description:
      'Derive the normalised provider layer (provider_usage_fact -- NOT billed-only; §B is a read-time filter over it) at teammate/day/tool/model/cost_type grain from actual_spend.raw_payload; upsert-then-guarded-prune, homing stamped once and never refreshed (docs/design/target-state-data-architecture.md §6, T0)',
  },
  {
    name: 'ops-alert',
    run: (db) => runOpsAlert(db),
    recommendedCron: '9,24,39,54 * * * *',
    description:
      'Evaluate the ops conditions (telemetry-read table probe, attribution stall, worker fleet, private-link network sweep, admin inbox aging) push critical ones to the ntfy channel when one is configured — every severity two-run damped, 6h reminders, recovery notices; each observation records WHY it fired into this run\'s result; inbox + audit parity per condition (docs/design/ops-alerting.md A2/A3/A5, alert-diagnosability.md D1-D4)',
  },
]

const BY_NAME = new Map(WORKERS.map((w) => [w.name, w]))

export function getWorker(name: string): WorkerEntry | undefined {
  return BY_NAME.get(name)
}

export function listWorkerNames(): string[] {
  return WORKERS.map((w) => w.name)
}

export { workerVisible }

export function hiddenWorkerNames(
  switches: PreviewSwitches,
  workers: ReadonlyArray<Pick<WorkerEntry, 'name' | 'preview'>> = WORKERS,
): string[] {
  return workers.filter((w) => !workerVisible(w, switches)).map((w) => w.name)
}

export const UI_TRIGGERABLE_WORKERS: ReadonlySet<string> = new Set(UI_TRIGGERABLE_WORKER_NAMES)
