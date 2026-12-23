<script setup lang="ts">
import { ref, computed, watch, nextTick } from 'vue'
import { useAdminAccess } from '../../../composables/useAdminAccess'
import { apiErrorDetail } from '../../../composables/useApiError'
import ConfirmActionDialog from '../../../components/admin/ConfirmActionDialog.vue'
import { cutoverPreview, cutoverStatusLabel, type CutoverStatusKey } from '#shared/governance/cutover-status'
import { toolLabel } from '#shared/usage/surface'
import { unmatchedSourceLabel } from '#shared/governance/unmatched-source'
import { focusIfLost } from '../../../utils/focus-fallback'
import { readinessSummary, type RecordingReadiness } from '#shared/reports/recording-readiness'
import { fmtInstant } from '../../../composables/useFormat'
import { useViewerZone } from '../../../composables/useViewerZone'
import { chargeText } from '../../../components/reporting/charge-text'

const { timeZone: viewerZone } = useViewerZone()

definePageMeta({ layout: 'admin', middleware: 'admin' })

const { isOrgWide } = useAdminAccess()

interface CutoverState {
  status: CutoverStatusKey
  preflightSnapshot: unknown
  preflightVerifiedAt: string | null
  activatedAt: string | null
  rolledBackAt: string | null
}
const { data: cutover, error: cutoverFetchError, refresh: refreshCutover } = useLazyFetch<CutoverState | null>(
  '/api/v1/admin/governance-cutover',
  { server: false, default: () => null, immediate: isOrgWide.value },
)
const preview = computed(() => cutoverPreview(cutover.value?.preflightSnapshot))
const previewBilled = computed(() => preview.value.filter((u) => u.verdict === 'billed'))
const previewTracked = computed(() => preview.value.filter((u) => u.verdict === 'tracked'))
const cutoverBusy = ref(false)
const cutoverError = ref<string | null>(null)
const rollbackReason = ref('')

const cutoverBadgeKind = computed(() => {
  switch (cutover.value?.status) {
    case 'activated':
      return 'rag-green'
    case 'preflight_verified':
      return 'rag-amber'
    case 'rolled_back':
      return 'rag-red'
    default:
      return 'neutral'
  }
})

async function runPreflight() {
  cutoverBusy.value = true
  cutoverError.value = null
  try {
    await $fetch('/api/v1/admin/governance-cutover/preflight', { method: 'POST', body: {} })
    await refreshCutover()
  } catch (e: unknown) {
    cutoverError.value = apiErrorDetail(e, 'Preflight failed')
  } finally {
    cutoverBusy.value = false
  }
}
const confirmActivate = ref(false)
const confirmRecord = ref(false)
async function onConfirmActivate() {
  confirmActivate.value = false
  await activate()
  await nextTick()
  focusIfLost('[data-testid="cutover-status-line"]')
}
async function onConfirmRecord() {
  confirmRecord.value = false
  await closePeriod()
  await nextTick()
  focusIfLost('[data-testid="period-status-line"]')
}

async function activate() {
  cutoverBusy.value = true
  cutoverError.value = null
  try {
    await $fetch('/api/v1/admin/governance-cutover/activate', { method: 'POST', body: {} })
    await refreshCutover()
  } catch (e: unknown) {
    cutoverError.value = apiErrorDetail(e, 'Activation failed')
  } finally {
    cutoverBusy.value = false
  }
}
async function rollback() {
  if (!rollbackReason.value.trim()) return
  cutoverBusy.value = true
  cutoverError.value = null
  try {
    await $fetch('/api/v1/admin/governance-cutover/rollback', { method: 'POST', body: { reason: rollbackReason.value.trim() } })
    rollbackReason.value = ''
    await refreshCutover()
  } catch (e: unknown) {
    cutoverError.value = apiErrorDetail(e, 'Rollback failed')
  } finally {
    cutoverBusy.value = false
  }
}

function lastCompleteMonth(): string {
  const now = new Date()
  const d = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 0))
  return `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, '0')}`
}
const periodMonth = ref(lastCompleteMonth())
const periodMonthLabel = computed(() => {
  const m = /^(\d{4})-(\d{2})$/.exec(periodMonth.value)
  if (!m) return periodMonth.value
  return new Date(Date.UTC(Number(m[1]), Number(m[2]) - 1, 1)).toLocaleString('en-GB', {
    month: 'long',
    year: 'numeric',
    timeZone: 'UTC',
  })
})
interface SnapshotDelta {
  periodMonth: string
  closedAt: string
  snapshotVersion: number
  snapshot: { attributedUsd: number; chargeableUsd: number | null; chargeableIncomplete?: true; exemptUsd: number }
  current: { attributedUsd: number; chargeableUsd: number | null; chargeableIncomplete?: true; exemptUsd: number }
  deltaUsd: { attributed: number; chargeable: number | null; exempt: number } | null
  incomparableReason: string | null
  chargeableUnchanged: boolean
  attributedMoved: boolean
}
const {
  data: periodData,
  error: periodFetchError,
  pending: periodPending,
  refresh: loadPeriod,
} = useLazyAsyncData(
  'provider-governance-period',
  async () => ({
    delta: await $fetch<SnapshotDelta | null>(`/api/v1/admin/reporting-snapshots/${periodMonth.value}`),
  }),
  { server: false, default: () => null, immediate: isOrgWide.value, watch: [periodMonth] },
)
const period = computed(() => periodData.value?.delta ?? null)
const {
  data: readiness,
  error: readinessError,
  pending: readinessPending,
  refresh: loadReadiness,
} = useLazyAsyncData(
  'provider-governance-readiness',
  () => $fetch<RecordingReadiness>(`/api/v1/admin/reporting-readiness/${periodMonth.value}`),
  { server: false, default: () => null, immediate: isOrgWide.value, watch: [periodMonth] },
)
const readinessChecks = computed(() => (readiness.value?.month === periodMonth.value ? readiness.value.checks : []))
const periodBusy = ref(false)
const periodError = ref<string | null>(null)

async function closePeriod() {
  periodBusy.value = true
  periodError.value = null
  try {
    await $fetch(`/api/v1/admin/reporting-snapshots/${periodMonth.value}/close`, { method: 'POST', body: {} })
  } catch (e: unknown) {
    periodError.value = apiErrorDetail(e, 'Could not record the month')
    periodBusy.value = false
    return
  }
  try {
    await loadPeriod()
  } catch (e: unknown) {
    periodError.value = apiErrorDetail(e, 'Recorded — but the snapshot could not be reloaded. Reload the page to see it.')
  } finally {
    periodBusy.value = false
  }
}

const INCOMPARABLE_REASON_LABELS: Record<string, string> = {
  'version-changed': 'recorded by an earlier version of TokenScope',
  'basis-changed': 'recorded when spend was assigned to Business Units a different way (by person or by project)',
}
const incomparableReasonLabel = (r: string) => INCOMPARABLE_REASON_LABELS[r] ?? 'counted a different way'

const money = (n: number) =>
  n.toLocaleString('en-US', { style: 'currency', currency: 'USD', maximumFractionDigits: 2 })

interface UnresolvedDiagnostics {
  reachable: boolean
  actualSpend?: { pendingBackfill: number; parkedUnresolved: number }
  reconciliationRecord?: { pendingBackfill: number; parkedUnresolved: number }
  pendingPlacement?: { unresolved: number }
  bySource?: { source: string; count: number; costUsd: string }[]
}
const { data: unresolved, error: unresolvedError, refresh: refreshUnresolved } = useLazyFetch<UnresolvedDiagnostics | null>(
  '/api/v1/admin/diagnostics/governance-unresolved',
  { server: false, default: () => null, immediate: isOrgWide.value },
)
const recheckBusy = ref(false)
async function recheck() {
  recheckBusy.value = true
  try {
    await $fetch('/api/v1/admin/diagnostics/governance-unresolved/recheck', { method: 'POST', body: {} })
    await refreshUnresolved()
  } finally {
    recheckBusy.value = false
  }
}

interface PersonalSubscriptionDecl {
  id: string
  email: string
  displayName: string
  tool: string
  subscriptionType: string
  declaredMonthlyCostUsd: string
  declaredAt: string
  revokedAt: string | null
  activeAtMonthEnd: boolean
  usageUsd: string
  providerSpendUsd: string
}
interface PersonalSubscriptionsResp {
  month: string
  declarations: PersonalSubscriptionDecl[]
  totals: {
    effectiveCount: number
    activeAtMonthEndCount: number
    endedDuringMonthCount: number
    effectiveUsageUsd: string
    effectiveProviderSpendUsd: string
    providerBackedCount: number
  }
}
function currentMonthParam(): string {
  const d = new Date()
  return `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, '0')}`
}
const psMonth = ref(currentMonthParam())
const { data: personalSubs, error: psError, refresh: refreshPersonalSubs } = useLazyFetch<PersonalSubscriptionsResp | null>(
  '/api/v1/admin/governance/personal-subscriptions',
  { query: { month: psMonth }, server: false, default: () => null, immediate: isOrgWide.value },
)
function psUsd(v: string | undefined): string {
  if (v === undefined) return ''
  return `$${Number(v).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`
}

interface EnterpriseOption {
  id: string
  provider: 'anthropic' | 'github'
  externalId: string
  displayName: string
}
const { data: enterprisesData, error: enterprisesError, refresh: refreshEnterprises } = useLazyFetch<{ enterprises: EnterpriseOption[] } | null>(
  '/api/v1/admin/reconciliation/enterprises',
  { server: false, default: () => null, immediate: isOrgWide.value },
)
const githubEnterprises = computed(() => (enterprisesData.value?.enterprises ?? []).filter((e) => e.provider === 'github'))
const selectedEnterpriseId = ref('')

interface CopilotRatePlan {
  id: string
  validFrom: string
  validTo: string | null
  flatSeatPriceUsd: number | null
  includedAllowanceUsd: number | null
  notes: string | null
  retiredAt: string | null
  status: 'in-effect' | 'starts-later' | 'ended' | 'never-billed' | 'retired'
}
const RATE_PLAN_STATUS_LABEL: Record<CopilotRatePlan['status'], string> = {
  'in-effect': 'In effect this month',
  // why(provider): billing picks the plan that covers the 1st, so a mid-month start bills from the next month
  'starts-later': 'Applies from a later month',
  ended: 'Ended',
  'never-billed': 'Never billed (no 1st of a month in its dates)',
  retired: 'Retired',
}
const {
  data: ratePlansData,
  error: ratePlansFetchError,
  refresh: refreshRatePlans,
} = useLazyAsyncData<{ enterpriseId: string; plans: CopilotRatePlan[] } | null>(
  'provider-governance-rate-plans',
  async () => {
    const enterpriseId = selectedEnterpriseId.value
    if (!enterpriseId) return null
    const { plans } = await $fetch<{ plans: CopilotRatePlan[] }>(
      `/api/v1/admin/reconciliation/enterprises/${enterpriseId}/copilot-rate-plans`,
    )
    return { enterpriseId, plans }
  },
  { server: false, default: () => null, immediate: isOrgWide.value, watch: [selectedEnterpriseId] },
)
const ratePlans = computed<CopilotRatePlan[] | null>(() =>
  ratePlansData.value?.enterpriseId === selectedEnterpriseId.value ? ratePlansData.value.plans : null,
)
const ratePlansBusy = ref(false)
const ratePlansError = ref<string | null>(null)

const newPlanValidFrom = ref('')
const newPlanFlat = ref('')
const newPlanAllowance = ref('')
const newPlanNotes = ref('')

async function createRatePlan() {
  if (!selectedEnterpriseId.value || !newPlanValidFrom.value) return
  ratePlansBusy.value = true
  ratePlansError.value = null
  try {
    await $fetch(`/api/v1/admin/reconciliation/enterprises/${selectedEnterpriseId.value}/copilot-rate-plans`, {
      method: 'POST',
      body: {
        validFrom: newPlanValidFrom.value,
        flatSeatPriceUsd: newPlanFlat.value.trim() ? Number(newPlanFlat.value) : null,
        includedAllowanceUsd: newPlanAllowance.value.trim() ? Number(newPlanAllowance.value) : null,
        notes: newPlanNotes.value.trim() || null,
      },
    })
  } catch (e: unknown) {
    ratePlansError.value = apiErrorDetail(e, 'Failed to create rate plan')
    ratePlansBusy.value = false
    return
  }
  newPlanValidFrom.value = ''
  newPlanFlat.value = ''
  newPlanAllowance.value = ''
  newPlanNotes.value = ''
  try {
    await refreshRatePlans()
  } catch (e: unknown) {
    ratePlansError.value = apiErrorDetail(e, 'Rate plan created — but the history could not be reloaded. Reload the page to see it.')
  } finally {
    ratePlansBusy.value = false
  }
}

const repullMonth = ref(lastCompleteMonth())
const repullReason = ref('')
const repullBusy = ref(false)
const repullError = ref<string | null>(null)
interface RepullResponse {
  month: string
  result: {
    orgRowsWritten: number
    residualRowsWritten: number
    overageAllocationsComputed: number
    overageAllocationsUnallocated: number
    enterprisesErrored: number
  }
}
const repullResult = ref<RepullResponse | null>(null)

watch(selectedEnterpriseId, () => {
  ratePlansError.value = null
  repullError.value = null
  repullResult.value = null
})

async function triggerRepull() {
  if (!selectedEnterpriseId.value || !repullReason.value.trim()) return
  repullBusy.value = true
  repullError.value = null
  repullResult.value = null
  try {
    repullResult.value = await $fetch<RepullResponse>(
      `/api/v1/admin/reconciliation/enterprises/${selectedEnterpriseId.value}/copilot-bill-repull`,
      { method: 'POST', body: { month: repullMonth.value, reason: repullReason.value.trim() } },
    )
    repullReason.value = ''
  } catch (e: unknown) {
    repullError.value = apiErrorDetail(e, 'Copilot bill re-pull failed')
  } finally {
    repullBusy.value = false
  }
}
</script>

<template>
  <div
    v-if="isOrgWide"
    class="max-w-[1600px] mx-auto px-10 py-8 pb-20"
    data-testid="admin-policy-provider-governance"
    data-admin-page="/admin/policies/provider-governance"
  >
    <UiPageHead
      eyebrow="Data"
      title="Provider governance"
      sub="How GitHub spend is judged chargeable, monthly snapshots, spend we could not match, personal subscriptions and Copilot rate plans."
    />

    <UiCard data-testid="governance-cutover-card">
      <UiEyebrow>Switch to the bill</UiEyebrow>
      <p class="text-sm text-carbon-2 mt-1" data-testid="cutover-state-line">
        <template v-if="cutover?.status === 'activated'">
          <strong>Now:</strong> the bill counts. Each registered GitHub enterprise and Anthropic
          organisation is charged, or only tracked, by its own billing setting.
        </template>
        <template v-else>
          <strong>Today:</strong> device usage counts. GitHub spend is charged by organisation and
          enterprise name, and all Anthropic spend is charged.
          <strong>After the switch:</strong> the bill counts. Each registered GitHub enterprise and
          Anthropic organisation is charged, or only tracked, by the billing setting you chose for
          it on the Providers &amp; reconciliation page.
        </template>
      </p>
      <ul class="mt-2 text-xs text-carbon-2 list-disc pl-5 space-y-1" data-testid="cutover-button-help">
        <li><strong>Check the switch</strong> fills in each account's billing setting from today's rules and confirms nothing would change. It does not switch anything.</li>
        <li><strong>Switch to the bill</strong> starts using those settings. You see who is affected before you confirm.</li>
        <li><strong>Go back</strong> returns to today's rules. It is possible until a month has been recorded under the new rule.</li>
      </ul>
      <p class="text-xs text-carbon-3 mt-2">
        That checks the settings, not every figure: some spend can be judged differently after the
        switch, for example spend we could not match to a registered account (see below). Spend
        already recorded is re-judged by a background job over the following runs, not at the
        moment of the switch.
      </p>
      <UiFetchErrorBanner :error="cutoverFetchError" label="the cutover state" class="mt-3" @retry="refreshCutover()" />
      <div class="mt-3 flex items-center gap-2 rounded" tabindex="-1" data-testid="cutover-status-line">
        <span class="text-[12px] font-semibold text-carbon">Status:</span>
        <span
          v-if="!cutoverFetchError && cutover == null"
          class="inline-block h-5 w-24 rounded-full bg-calm-2 animate-pulse align-middle"
          role="status"
          aria-busy="true"
          data-testid="cutover-status-loading"
        ><span class="sr-only">Loading the cutover state…</span></span>
        <UiBadge v-else-if="cutover" :kind="cutoverBadgeKind" data-testid="cutover-status-badge">{{ cutoverStatusLabel(cutover.status) }}</UiBadge>
      </div>
      <div class="mt-4 flex flex-wrap gap-2">
        <UiButton
          kind="secondary"
          size="sm"
          :disabled="cutoverBusy || cutover?.status === 'activated'"
          data-testid="run-preflight"
          @click="runPreflight"
        >
          Check the switch
        </UiButton>
        <UiButton
          kind="primary"
          size="sm"
          :disabled="cutoverBusy || cutover?.status !== 'preflight_verified'"
          data-testid="activate-governance"
          @click="confirmActivate = true"
        >
          Switch to the bill
        </UiButton>
        <p
          v-if="cutover?.status === 'activated'"
          class="text-[11px] text-carbon-3 basis-full"
          data-testid="preflight-blocked-note"
        >
          The check cannot run while the switch is on. Go back first.
        </p>
      </div>
      <div v-if="cutover?.status === 'activated'" class="mt-4 pt-4 border-t border-calm-2">
        <label for="rollback-reason" class="text-[12px] font-semibold text-carbon">Why are you going back?</label>
        <textarea
          id="rollback-reason"
          v-model="rollbackReason"
          rows="2"
          class="mt-1 w-full px-3 py-2 text-sm border border-calm-2 rounded-md"
          data-testid="rollback-reason"
        />
        <UiButton
          kind="secondary"
          size="sm"
          class="mt-2"
          :disabled="cutoverBusy || !rollbackReason.trim()"
          data-testid="rollback-governance"
          @click="rollback"
        >
          Go back to today's rules
        </UiButton>
        <p class="text-[11px] text-carbon-3 mt-1">Only possible before any month has been recorded under the new rule.</p>
      </div>
      <p v-if="cutoverError" class="text-xs text-rag-red mt-2" data-testid="cutover-error">{{ cutoverError }}</p>
    </UiCard>

    <UiCard class="mt-5" data-testid="finance-period-card">
      <UiEyebrow data-testid="period-eyebrow">Reporting snapshots · {{ periodMonthLabel }}</UiEyebrow>
      <p class="text-sm text-carbon-2 mt-1">
        Recording a month writes down what it reads, and who recorded it. It does
        <strong>not</strong> lock anything: the provider corrects its figures and the bill
        lands after we report, so a recorded month still takes both. What you get back
        is the movement since.
      </p>
      <div class="mt-3 flex items-center gap-2 rounded" tabindex="-1" data-testid="period-status-line">
        <label for="period-month" class="text-[12px] font-semibold text-carbon">Month</label>
        <input
          id="period-month"
          v-model="periodMonth"
          type="month"
          :disabled="periodBusy"
          class="border border-calm-2 rounded-md px-2 py-1.5 text-sm disabled:bg-calm-2 disabled:text-carbon-3"
          data-testid="period-month"
        >
        <span
          v-if="!periodFetchError && periodData == null"
          class="inline-block h-5 w-24 rounded-full bg-calm-2 animate-pulse align-middle"
          role="status"
          aria-busy="true"
          data-testid="period-state-loading"
        ><span class="sr-only">Loading the snapshot…</span></span>
        <UiBadge v-else-if="!periodFetchError" :kind="period ? 'rag-green' : 'neutral'" data-testid="period-state-badge">
          {{ period ? 'Recorded' : 'Not recorded' }}
        </UiBadge>
        <span v-if="periodPending && periodData != null" class="text-[11px] text-carbon-3 italic" aria-busy="true">refreshing…</span>
      </div>
      <UiFetchErrorBanner :error="periodFetchError" label="the reporting snapshot" class="mt-3" @retry="loadPeriod()" />

      <div v-if="period" class="mt-3 text-[12px] text-carbon" data-testid="period-delta">
        <p v-if="period.snapshotVersion === 0">
          Recorded {{ fmtInstant(period.closedAt, viewerZone) }}, without figures (recorded
          before TokenScope kept them).
        </p>
        <p v-else>
          Recorded {{ fmtInstant(period.closedAt, viewerZone) }}:
          attributed {{ money(period.snapshot.attributedUsd) }} ·
          chargeable {{ chargeText(period.snapshot.chargeableUsd, period.snapshot.chargeableIncomplete) }}
        </p>
        <p v-if="period.incomparableReason" class="mt-1 text-rag-amber">
          Not comparable ({{ incomparableReasonLabel(period.incomparableReason) }}). The month now reads
          {{ chargeText(period.current.chargeableUsd, period.current.chargeableIncomplete) }} chargeable, but because it is counted a
          different way we cannot tell how much of the difference is money moving.
        </p>
        <p v-else-if="period.chargeableUnchanged && !period.attributedMoved" class="mt-1 text-carbon-3">
          Unchanged since it was recorded.
        </p>
        <p v-else class="mt-1 text-rag-amber">
          Moved since recording:
          <template v-if="period.deltaUsd?.chargeable == null">chargeable now reads {{ chargeText(period.current.chargeableUsd, period.current.chargeableIncomplete) }} (the difference isn't known, because OpenAI gave no price for some of it),</template>
          <template v-else>chargeable {{ money(period.deltaUsd.chargeable) }},</template>
          exempt {{ money(period.deltaUsd?.exempt ?? 0) }},
          attributed {{ money(period.deltaUsd?.attributed ?? 0) }}.
        </p>
      </div>

      <section class="mt-4 max-w-[680px]" aria-labelledby="ready-to-record-title" data-testid="ready-to-record">
        <p id="ready-to-record-title" class="text-sm text-carbon">
          <strong>Ready to record?</strong>
          <span v-if="readinessChecks.length > 0" data-testid="ready-summary"> {{ readinessSummary(readinessChecks) }}</span>
        </p>
        <p
          v-if="readinessPending && readinessChecks.length === 0 && !readinessError"
          class="mt-2 text-[12px] text-carbon-3"
          role="status"
          aria-busy="true"
          data-testid="ready-loading"
        >
          Checking the month…
        </p>
        <div v-if="readinessError" class="mt-2 text-[12px] text-rag-amber" role="alert" data-testid="ready-error">
          The checks could not be read, so none is shown. You can still record the month.
          <button type="button" class="underline font-semibold" data-testid="ready-retry" @click="loadReadiness()">Try again</button>
        </div>
        <ul v-if="readinessChecks.length > 0" class="mt-2 grid gap-2" data-testid="ready-checks">
          <li
            v-for="c in readinessChecks"
            :key="c.id"
            class="rounded-lg border px-3 py-2 text-[13px]"
            :class="c.ok ? 'border-calm-2 bg-white' : 'border-rag-amber bg-[#fff8e6]'"
            :data-testid="`ready-check-${c.id}`"
            :data-ok="c.ok ? 'true' : 'false'"
          >
            <span :class="c.ok ? 'text-[#1d7a46]' : 'text-[#b45309]'" class="font-bold" aria-hidden="true">{{ c.ok ? '✓' : '!' }}</span>
            <span class="sr-only">{{ c.ok ? 'Passes: ' : 'Needs attention: ' }}</span>
            <strong class="ml-1.5">{{ c.title }}</strong>
            <span v-if="c.detail" class="block text-[12px] text-carbon-3 ml-5">{{ c.detail }}</span>
            <NuxtLink :to="c.link.href" class="block ml-5 text-[12px] font-semibold text-brand-harmony underline">{{ c.link.text }}</NuxtLink>
          </li>
        </ul>
      </section>

      <div class="mt-4 flex flex-wrap items-end gap-2">
        <UiButton
          kind="primary"
          size="sm"
          :disabled="periodBusy || !!period || periodData == null"
          data-testid="close-period"
          @click="confirmRecord = true"
        >
          Record this month
        </UiButton>
        <p v-if="period" class="text-[11px] text-carbon-3">
          Already recorded. A month is recorded once: recording it again would replace
          what was reported.
        </p>
      </div>
      <p class="mt-2 text-[11px] text-carbon-3" data-testid="ready-advice">The checks advise. They never stop you recording.</p>
      <p v-if="periodError" class="text-xs text-rag-red mt-2" data-testid="period-error">{{ periodError }}</p>
    </UiCard>

    <UiCard class="mt-5" data-testid="governance-unresolved-card">
      <UiEyebrow>Spend we could not match to a provider account</UiEyebrow>
      <p class="text-sm text-carbon-2 mt-1">
        Spend TokenScope cannot match to a registered GitHub enterprise or Anthropic
        organisation, and spend still waiting to be matched. It always shows in usage. Once
        governance data is active, it is not charged while it stays unmatched (spend recorded
        earlier, once the background job has re-judged it); before that, it is decided like any
        other spend (the name rule for GitHub; Anthropic spend is always chargeable).
        Register or link the account on the Reconciliation page, then recheck.
      </p>
      <AdminPageSkeleton v-if="!unresolvedError && unresolved == null" :rows="2" :toolbar="false" class="mt-3" />
      <UiFetchErrorBanner v-else-if="unresolvedError" :error="unresolvedError" label="the unmatched spend counts" class="mt-3" @retry="refreshUnresolved()" />
      <div v-else-if="unresolved?.reachable" class="mt-3 grid grid-cols-3 gap-4 text-sm">
        <div>
          <p class="text-[11px] uppercase text-carbon-3">Provider spend</p>
          <p class="font-mono">{{ unresolved.actualSpend?.pendingBackfill ?? 0 }} waiting · {{ unresolved.actualSpend?.parkedUnresolved ?? 0 }} set aside</p>
        </div>
        <div>
          <p class="text-[11px] uppercase text-carbon-3">Reconciliation records</p>
          <p class="font-mono">{{ unresolved.reconciliationRecord?.pendingBackfill ?? 0 }} waiting · {{ unresolved.reconciliationRecord?.parkedUnresolved ?? 0 }} set aside</p>
        </div>
        <div>
          <p class="text-[11px] uppercase text-carbon-3">Placements</p>
          <p class="font-mono">{{ unresolved.pendingPlacement?.unresolved ?? 0 }} unmatched</p>
        </div>
      </div>
      <ul v-if="unresolved?.bySource?.length" class="mt-3 divide-y divide-calm-2" data-testid="unresolved-by-source">
        <li v-for="s in unresolved.bySource" :key="s.source" class="py-1.5 flex justify-between text-[12px]">
          <span>{{ unmatchedSourceLabel(s.source) }}</span>
          <span>{{ s.count }} rows · ${{ s.costUsd }}</span>
        </li>
      </ul>
      <UiButton kind="secondary" size="sm" class="mt-3" :disabled="recheckBusy" data-testid="recheck-unresolved" @click="recheck">
        Recheck now
      </UiButton>
    </UiCard>

    <UiCard class="mt-5" data-testid="personal-subscriptions-card">
      <div class="flex items-start justify-between gap-4">
        <div>
          <UiEyebrow>Personal subscription declarations</UiEyebrow>
          <p class="text-sm text-carbon-2 mt-1">
            Teammate-declared personal subscriptions suppress only the no-bill usage signal. They never alter
            provider-backed chargeback, which remains controlled by provider billing settings. Self-declared and
            audited: this is where they are reviewed.
          </p>
        </div>
        <input
          v-model="psMonth"
          type="month"
          class="text-xs border border-calm-2 rounded px-2 py-1"
          data-testid="ps-month"
        >
      </div>

      <AdminPageSkeleton v-if="!psError && personalSubs == null" :rows="3" :toolbar="false" class="mt-3" />
      <UiFetchErrorBanner v-else-if="psError" :error="psError" label="personal subscription declarations" class="mt-3" @retry="refreshPersonalSubs()" />
      <template v-else-if="personalSubs">
        <div class="mt-3 grid grid-cols-3 gap-4 text-sm">
          <div>
            <p class="text-[11px] uppercase text-carbon-3">Effective in month</p>
            <p class="font-mono" data-testid="ps-effective-count">{{ personalSubs.totals.effectiveCount }}</p>
          </div>
          <div>
            <p class="text-[11px] uppercase text-carbon-3">Usage vouched for</p>
            <p class="font-mono" data-testid="ps-effective-usage">{{ psUsd(personalSubs.totals.effectiveUsageUsd) }}</p>
          </div>
          <div>
            <p class="text-[11px] uppercase text-carbon-3">With provider spend</p>
            <p
              class="font-mono"
              data-testid="ps-provider-backed"
            >
              {{ personalSubs.totals.providerBackedCount }}
            </p>
          </div>
        </div>

        <p
          v-if="personalSubs.totals.providerBackedCount > 0"
          class="text-xs text-carbon-2 mt-2"
          data-testid="ps-provider-backed-note"
        >
          {{ psUsd(personalSubs.totals.effectiveProviderSpendUsd) }} of provider spend sits against a tool
          also declared as personally funded. This may be legitimate mixed funding or an inaccurate declaration.
          Provider billing remains authoritative either way.
        </p>

        <table v-if="personalSubs.declarations.length" class="w-full mt-3 text-[12px]" data-testid="ps-table">
          <thead>
            <tr class="text-carbon-3 text-left">
              <th scope="col" class="py-1 pr-3 font-medium">Teammate</th>
              <th scope="col" class="py-1 pr-3 font-medium">Tool</th>
              <th scope="col" class="py-1 pr-3 font-medium">Subscription</th>
              <th scope="col" class="py-1 pr-3 font-medium text-right">Declared cost</th>
              <th scope="col" class="py-1 pr-3 font-medium text-right">Usage</th>
              <th scope="col" class="py-1 pr-3 font-medium text-right">Provider spend</th>
              <th scope="col" class="py-1 font-medium">State</th>
            </tr>
          </thead>
          <tbody>
            <tr
              v-for="d in personalSubs.declarations"
              :key="d.id"
              class="border-t border-calm-2"
              :class="d.activeAtMonthEnd ? '' : 'text-carbon-3'"
            >
              <td class="py-1 pr-3">{{ d.email }}</td>
              <td class="py-1 pr-3">{{ toolLabel(d.tool) }}</td>
              <td class="py-1 pr-3">{{ d.subscriptionType }}</td>
              <td class="py-1 pr-3 text-right font-mono">{{ psUsd(d.declaredMonthlyCostUsd) }}</td>
              <td class="py-1 pr-3 text-right font-mono">{{ psUsd(d.usageUsd) }}</td>
              <td
                class="py-1 pr-3 text-right font-mono"
              >
                {{ psUsd(d.providerSpendUsd) }}
              </td>
              <td class="py-1">
                <UiBadge :kind="d.activeAtMonthEnd ? 'rag-green' : 'neutral'">
                  {{ d.activeAtMonthEnd ? 'Active at month end' : 'Ended during the month' }}
                </UiBadge>
              </td>
            </tr>
          </tbody>
        </table>
        <p v-else class="text-sm text-carbon-3 mt-3" data-testid="ps-empty">
          No personal subscriptions were effective in this month.
        </p>
      </template>
    </UiCard>

    <UiCard class="mt-5" data-testid="copilot-money-model-card">
      <UiEyebrow>Copilot rate plans &amp; overage allocation</UiEyebrow>
      <p class="text-sm text-carbon-2 mt-1">
        Dated seat prices and included allowances, and how pooled overage is shared out.
        <strong>These only feed forecasts, what people are shown, and how overage is shared.</strong>
        The enterprise's reconciled bill is always the cost of record: a new rate plan never
        re-costs a recorded month, and sharing only spreads the overage already on the bill.
      </p>

      <UiFetchErrorBanner :error="enterprisesError" label="the enterprise list" class="mt-3" @retry="refreshEnterprises()" />
      <div class="mt-3">
        <label for="copilot-ent-select" class="text-[12px] font-semibold text-carbon">GitHub enterprise</label>
        <select
          id="copilot-ent-select"
          v-model="selectedEnterpriseId"
          :disabled="ratePlansBusy || repullBusy"
          class="mt-1 w-full px-3 py-2 text-sm border border-calm-2 rounded-md bg-white focus:border-brand-harmony disabled:bg-calm-2 disabled:text-carbon-3"
          data-testid="copilot-ent-select"
        >
          <option value="">Select an enterprise…</option>
          <option v-for="e in githubEnterprises" :key="e.id" :value="e.id">{{ e.displayName }} ({{ e.externalId }})</option>
        </select>
        <p class="text-[11px] text-carbon-3 mt-1">
          Set how overage is shared, and the current forecast figures, in the enterprise's edit
          dialog on the Reconciliation page. This panel keeps the dated history and re-pulls past
          bills.
        </p>
      </div>

      <div v-if="selectedEnterpriseId" class="mt-4 pt-4 border-t border-calm-2">
        <p class="text-[12px] font-bold uppercase tracking-[1.2px] text-brand-harmony">Rate plan history</p>
        <AdminPageSkeleton v-if="!ratePlansFetchError && ratePlans == null" :rows="3" :toolbar="false" class="mt-2" />
        <UiFetchErrorBanner v-else-if="ratePlansFetchError" :error="ratePlansFetchError" label="the rate plan history" class="mt-2" @retry="refreshRatePlans()" />
        <table v-else class="w-full mt-2 text-[12px]" data-testid="rate-plan-history">
          <thead>
            <tr class="text-left text-carbon-3">
              <th scope="col" class="font-semibold pb-1">Effective from</th>
              <th scope="col" class="font-semibold pb-1">Effective to</th>
              <th scope="col" class="font-semibold pb-1">Flat seat</th>
              <th scope="col" class="font-semibold pb-1">Allowance</th>
              <th scope="col" class="font-semibold pb-1">Status</th>
            </tr>
          </thead>
          <tbody>
            <tr v-for="p in ratePlans" :key="p.id" class="border-t border-calm-2">
              <td class="py-1 font-mono">{{ p.validFrom }}</td>
              <td class="py-1 font-mono">{{ p.validTo ?? 'No end date' }}</td>
              <td class="py-1">{{ p.flatSeatPriceUsd != null ? `$${p.flatSeatPriceUsd}` : 'None' }}</td>
              <td class="py-1">{{ p.includedAllowanceUsd != null ? `$${p.includedAllowanceUsd}` : 'None' }}</td>
              <td class="py-1" :data-testid="`rate-plan-status-${p.id}`">{{ RATE_PLAN_STATUS_LABEL[p.status] ?? p.status }}</td>
            </tr>
            <tr v-if="ratePlans?.length === 0"><td colspan="5" class="py-2 text-carbon-3">No rate plan recorded yet.</td></tr>
          </tbody>
        </table>

        <p class="text-[12px] font-bold uppercase tracking-[1.2px] text-brand-harmony mt-4">New rate plan</p>
        <div class="grid grid-cols-2 gap-3 mt-2">
          <div>
            <label for="rp-valid-from" class="text-[12px] font-semibold text-carbon">Effective from</label>
            <input id="rp-valid-from" v-model="newPlanValidFrom" type="date" class="mt-1 w-full px-3 py-2 text-sm border border-calm-2 rounded-md" data-testid="rp-valid-from">
          </div>
          <div />
          <div>
            <label for="rp-flat" class="text-[12px] font-semibold text-carbon">Flat seat price (USD)</label>
            <input id="rp-flat" v-model="newPlanFlat" type="number" min="0" step="0.01" class="mt-1 w-full px-3 py-2 text-sm border border-calm-2 rounded-md" data-testid="rp-flat">
          </div>
          <div>
            <label for="rp-allowance" class="text-[12px] font-semibold text-carbon">Included allowance (USD)</label>
            <input id="rp-allowance" v-model="newPlanAllowance" type="number" min="0" step="0.01" class="mt-1 w-full px-3 py-2 text-sm border border-calm-2 rounded-md" data-testid="rp-allowance">
          </div>
        </div>
        <input v-model="newPlanNotes" type="text" placeholder="Notes (optional)" class="mt-2 w-full px-3 py-2 text-sm border border-calm-2 rounded-md" data-testid="rp-notes">
        <UiButton kind="primary" size="sm" class="mt-2" :disabled="ratePlansBusy || !newPlanValidFrom" data-testid="rp-create" @click="createRatePlan">
          Add rate plan
        </UiButton>
        <p v-if="ratePlansError" class="text-xs text-rag-red mt-2" data-testid="rate-plan-error">{{ ratePlansError }}</p>

        <div class="mt-5 pt-4 border-t border-calm-2">
          <p class="text-[12px] font-bold uppercase tracking-[1.2px] text-brand-harmony">Historical bill re-pull</p>
          <p class="text-[12px] text-carbon-2 mt-1">
            Re-pull the Copilot pooled bill straight from GitHub for one explicit month and recompute
            its overage allocation. The allocation splits the overage by the Business Unit each person
            sits in when it is computed: the current and previous month follow a restructure on the
            next scheduled run, and an older month keeps its split until you re-pull it here.
          </p>
          <div class="mt-2 flex flex-wrap items-end gap-2">
            <div>
              <label for="repull-month" class="text-[12px] font-semibold text-carbon">Month</label>
              <input id="repull-month" v-model="repullMonth" type="month" class="mt-1 border border-calm-2 rounded-md px-2 py-1.5 text-sm" data-testid="repull-month">
            </div>
            <div class="flex-1 min-w-[14rem]">
              <label for="repull-reason" class="text-[12px] font-semibold text-carbon">Reason</label>
              <input id="repull-reason" v-model="repullReason" type="text" placeholder="Why this month is being re-pulled" class="mt-1 w-full border border-calm-2 rounded-md px-2 py-2 text-sm" data-testid="repull-reason">
            </div>
            <UiButton kind="secondary" size="sm" :disabled="repullBusy || !repullReason.trim()" data-testid="trigger-repull" @click="triggerRepull">
              Re-pull bill
            </UiButton>
          </div>
          <p v-if="repullError" class="text-xs text-rag-red mt-2" data-testid="repull-error">{{ repullError }}</p>
          <p v-if="repullResult" class="text-[12px] text-carbon-2 mt-2" data-testid="repull-result">
            {{ repullResult.month }}: {{ repullResult.result.orgRowsWritten }} org row(s),
            {{ repullResult.result.residualRowsWritten }} unassigned row(s),
            {{ repullResult.result.overageAllocationsComputed }} allocation(s) recomputed
            ({{ repullResult.result.overageAllocationsUnallocated }} unallocated).
          </p>
        </div>
      </div>
    </UiCard>

    <ConfirmActionDialog
      :open="confirmActivate"
      eyebrow="Confirm the switch"
      title="Switch to the bill?"
      confirm-label="Switch to the bill"
      testid="governance-activate"
      @cancel="confirmActivate = false"
      @confirm="onConfirmActivate"
    >
      <p>
        From now on GitHub and Anthropic spend is judged chargeable by the billing setting of its
        registered enterprise or organisation, and the name rule is no longer used. Spend we
        cannot match to a registered account is then never charged.
      </p>
      <div v-if="preview.length > 0" data-testid="activate-preview">
        <p class="font-semibold text-carbon">Who is affected</p>
        <p class="text-carbon-2 text-xs">
          {{ previewBilled.length }} charged, {{ previewTracked.length }} tracked only. Each keeps the result it has today.
        </p>
        <ul class="mt-1 text-xs text-carbon-2 list-disc pl-5 max-h-40 overflow-y-auto">
          <li v-for="u in preview" :key="u.name">{{ u.name }}: {{ u.verdict === 'billed' ? 'charged' : 'tracked only' }}</li>
        </ul>
      </div>
      <p class="text-carbon-2">You can go back until a month has been recorded under the new rule.</p>
    </ConfirmActionDialog>

    <ConfirmActionDialog
      :open="confirmRecord"
      eyebrow="Confirm recording"
      :title="`Record ${periodMonthLabel}?`"
      confirm-label="Record month"
      testid="period-record"
      @cancel="confirmRecord = false"
      @confirm="onConfirmRecord"
    >
      <p>
        This writes down what {{ periodMonthLabel }} reads now, and that you recorded it. A month
        is recorded once: it cannot be recorded again or undone.
      </p>
      <p class="text-carbon-2">
        Later corrections and the bill still arrive, and show as movement since the recording.
      </p>
    </ConfirmActionDialog>
  </div>
  <div v-else class="max-w-[1600px] mx-auto px-10 py-16 text-center" data-admin-page="/admin/policies/provider-governance">
    <div class="text-lg font-bold text-carbon">Admin access required.</div>
  </div>
</template>
