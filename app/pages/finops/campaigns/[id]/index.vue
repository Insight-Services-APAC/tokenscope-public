<script setup lang="ts">
import { computed, ref } from 'vue'
import { CAMPAIGN_MIN_AUDIENCE } from '#shared/finops/levers'
import { MEASURE_LABELS, campaignWindows, type CampaignDetailBody } from '#shared/finops/campaigns'
import AdminConfirmActionDialog from '../../../../components/admin/ConfirmActionDialog.vue'
import { mutationErrorDetail } from '../../../../composables/useApiError'
import { formatDay, formatRange } from '../../../../utils/finops-format'
import {
  CACHE_REUSE_NOTE,
  GUARDRAIL_VERDICT_TEXT,
  MEASURE_SOURCE_NOTE,
  MEMBERSHIP_NOTE,
  REFERENCE_FOOTNOTE,
  RESULT_UNKNOWN_FALLBACK,
  avoidedText,
  beforeAfterText,
  formatMeasure,
  guardrailText,
  guardrailVerdict,
  peopleChangedText,
} from '../../../../utils/finops-campaign'
import { campaignSummaryText } from '../../../../utils/finops-campaign-summary'

definePageMeta({ layout: 'finops', middleware: 'finops' })

const route = useRoute()
const id = computed(() => String(route.params.id ?? ''))

const { data, error, pending, refresh } = await useFetch<CampaignDetailBody>(() => `/api/v1/finops/campaigns/${encodeURIComponent(id.value)}`, {
  key: computed(() => `finops-campaign-${id.value}`),
  retry: false,
})

useHead({ title: computed(() => `${data.value?.campaign.name ?? 'Campaign'} | FinOps`) })

const crumbs = computed(() => [
  { label: 'FinOps', to: '/finops' },
  { label: 'Campaigns', to: '/finops/campaigns' },
  { label: data.value?.campaign.name ?? 'Campaign' },
])

const c = computed(() => data.value?.campaign ?? null)
const r = computed(() => data.value?.result ?? null)
const audience = computed(() => r.value?.audience.name ?? '')
const windows = computed(() =>
  r.value ? r.value.windows : data.value ? campaignWindows(data.value.campaign.startDay, data.value.clock.settledThrough) : null,
)
const archivedDay = computed(() => c.value?.archivedAt?.slice(0, 10) ?? null)
const canEdit = computed(() => !archivedDay.value)
const pendingPeople = computed(() =>
  (r.value?.checkpoints ?? []).reduce((n, cp) => Math.max(n, cp.peopleChanged && !cp.peopleChanged.available ? cp.peopleChanged.pending : 0), 0),
)
const second = computed(() => r.value?.current?.second ?? null)
const secondBaseline = computed(() => r.value?.baseline.second ?? null)
const remaining = computed(() => {
  const p = r.value?.remainingPotential
  return p && 'range' in p ? p : null
})
const remainingUnknown = computed(() => {
  const p = r.value?.remainingPotential
  return p && 'notPriced' in p ? p.notPriced : 'Not known'
})
const verdict = computed(() => (r.value ? guardrailVerdict(r.value.guardrail) : null))
const verdictClass = computed(() => {
  if (verdict.value === 'held') return 'text-rag-green'
  if (verdict.value === 'fell') return 'text-rag-amber'
  return 'text-carbon'
})
const noteDefault = computed(() => {
  if (!windows.value || !data.value) return ''
  const { from, to } = windows.value.chart
  const d = data.value.clock.settledThrough
  return d < from ? from : d > to ? to : d
})

const copyStatus = ref('')
async function copySummary() {
  if (!data.value) return
  try {
    await navigator.clipboard.writeText(campaignSummaryText(data.value))
    copyStatus.value = 'Summary copied.'
  } catch {
    copyStatus.value = 'Could not copy: your browser blocked the clipboard.'
  }
}
function printReport() {
  window.print()
}

const noteOpen = ref(false)
function noteSaved() {
  noteOpen.value = false
  refresh()
}

const archiveOpen = ref(false)
const busy = ref(false)
const actionError = ref<string | null>(null)
async function setArchived(archive: boolean) {
  if (!c.value) return
  busy.value = true
  actionError.value = null
  try {
    await $fetch(`/api/v1/finops/campaigns/${encodeURIComponent(c.value.id)}/${archive ? 'archive' : 'restore'}`, { method: 'POST' })
    archiveOpen.value = false
    await refresh()
  } catch (e: unknown) {
    actionError.value = mutationErrorDetail(
      e,
      archive ? 'The campaign was not archived.' : 'The campaign was not restored.',
      'The change may not have been saved. Reload the page to check.',
    )
    archiveOpen.value = false
  } finally {
    busy.value = false
  }
}
</script>

<template>
  <div class="max-w-[1600px] mx-auto px-4 sm:px-7 py-5 pb-16 print:p-0 print:max-w-none campaign-page" data-testid="finops-campaign">
    <UiBreadcrumb :crumbs="crumbs" class="mb-2 print:hidden" />
    <UiFetchErrorBanner v-if="error" :error="error" label="the campaign" class="mb-4" @retry="refresh" />
    <p v-else-if="pending && !data" class="text-sm text-carbon-2" role="status" data-testid="campaign-loading">Loading the campaign…</p>

    <template v-else-if="data && c && windows">
      <div class="flex flex-wrap items-end justify-between gap-4 mb-3">
        <div class="min-w-0">
          <p class="text-[11px] font-bold uppercase tracking-[1.4px] text-brand-harmony m-0">FinOps campaign</p>
          <h1 class="text-[30px] font-bold tracking-[-0.8px] leading-tight text-carbon m-0 mt-0.5" data-testid="campaign-name">{{ c.name }}</h1>
          <p v-if="c.ask" class="text-base text-carbon-2 m-0 mt-1 max-w-3xl" data-testid="campaign-ask">{{ c.ask }}</p>
        </div>
        <div class="flex flex-wrap gap-2.5 print:hidden">
          <UiButton v-if="canEdit" kind="ghost" :to="`/finops/campaigns/${c.id}/edit`" data-testid="campaign-edit">Edit</UiButton>
          <UiButton v-if="canEdit" kind="ghost" :disabled="busy" data-testid="campaign-archive" @click="archiveOpen = true">Archive</UiButton>
          <UiButton v-else kind="ghost" :disabled="busy" data-testid="campaign-restore" @click="setArchived(false)">Restore</UiButton>
          <UiButton kind="secondary" data-testid="campaign-copy" @click="copySummary">Copy summary</UiButton>
          <UiButton kind="primary" data-testid="campaign-print" @click="printReport">Export report (PDF)</UiButton>
        </div>
      </div>
      <p class="text-xs text-carbon-2 m-0 -mt-2 mb-2 text-right min-h-4 print:hidden" role="status" aria-live="polite" data-testid="campaign-copy-status">{{ copyStatus }}</p>
      <p v-if="actionError" class="text-sm text-rag-red m-0 mb-3" role="alert" data-testid="campaign-action-error">{{ actionError }}</p>

      <div v-if="archivedDay" class="mb-3 rounded-md border border-calm bg-calm-2/60 px-4 py-2 text-sm text-carbon" data-testid="campaign-archived">
        <b>Archived, as of {{ formatDay(archivedDay) }}.</b>
        <template v-if="r">This is its last result, worked out through {{ formatDay(r.computedThrough) }}.</template>
        It is no longer updated and is not shown on My usage. Restore it to update it again.
      </div>

      <p v-if="r" class="text-xs text-carbon-2 m-0 mb-2" data-testid="campaign-status">
        Worked out through {{ formatDay(r.computedThrough) }} (UTC days).
        <template v-if="pendingPeople > 0">
          <span data-testid="campaign-people-pending">People changed being worked out ({{ pendingPeople }} pending).</span>
        </template>
        {{ MEMBERSHIP_NOTE }}
      </p>
      <UiWarning v-if="r && r.audience.members < CAMPAIGN_MIN_AUDIENCE" class="mb-3" data-testid="campaign-under-five">
        The audience has fewer than {{ CAMPAIGN_MIN_AUDIENCE }} people today ({{ r.audience.members }}), so My usage shows its members the campaign without group figures.
      </UiWarning>

      <FinopsCampaignFacts :campaign="c" :result="r" :clock="data.clock" class="mb-3" />

      <div v-if="!r" class="flex flex-col lg:flex-row gap-3 mb-3 print:block">
        <UiCard class="flex-1 min-w-0" data-testid="campaign-result-unknown">
          <p class="text-sm text-carbon m-0" role="status">{{ data.resultUnknown ?? RESULT_UNKNOWN_FALLBACK }}</p>
        </UiCard>
        <div class="lg:w-[330px] shrink-0 print:mt-3">
          <FinopsCampaignNotes :annotations="data.annotations" :range="windows.chart" :can-edit="canEdit" @add="noteOpen = true" @removed="refresh()" />
        </div>
      </div>

      <div v-else class="flex flex-col lg:flex-row gap-3 mb-3 print:block">
        <FinopsCampaignChart :result="r" :annotations="data.annotations" :clock="data.clock" class="flex-1 min-w-0" />
        <div class="lg:w-[330px] shrink-0 flex flex-col gap-3 print:mt-3">
          <FinopsCampaignNotes :annotations="data.annotations" :range="r.windows.chart" :can-edit="canEdit" @add="noteOpen = true" @removed="refresh()" />
          <UiCard class="!px-5 !py-4 flex-1" data-testid="campaign-second">
            <template v-if="c.secondMeasure">
              <h2 class="text-base font-bold text-carbon m-0 mb-1">Second measure</h2>
              <p class="text-[11px] font-bold uppercase tracking-[0.8px] text-carbon-2 m-0">{{ MEASURE_LABELS[c.secondMeasure] }}</p>
              <dl class="grid grid-cols-[1fr_auto] gap-x-3 gap-y-1.5 mt-2 m-0 text-sm">
                <dt class="font-bold text-brand-harmony">{{ audience }}</dt>
                <dd class="m-0 text-right tabular-nums font-bold">
                  {{ second ? beforeAfterText(second.measure, second.audience) : formatMeasure(c.secondMeasure, secondBaseline?.audience ?? null) + ' before the start' }}
                </dd>
                <template v-if="r.reference">
                  <dt class="text-carbon-2">{{ r.reference.name }}, for reference</dt>
                  <dd class="m-0 text-right tabular-nums text-carbon-2">
                    {{ second?.rest ? beforeAfterText(second.measure, second.rest) : formatMeasure(c.secondMeasure, secondBaseline?.rest ?? null) + ' before the start' }}
                  </dd>
                </template>
              </dl>
              <p v-if="r.current" class="text-xs text-carbon-2 m-0 mt-1">The baseline, then {{ formatDay(r.current.window.from) }} to {{ formatDay(r.current.window.to) }}.</p>
            </template>
            <div :class="c.secondMeasure ? 'mt-3 pt-3 border-t border-calm-2' : ''" class="text-sm leading-relaxed" data-testid="campaign-guardrail">
              <b :class="verdictClass">Guardrail:</b>
              <template v-if="r.guardrail.window">
                {{ guardrailText(r.guardrail) }}
                <b v-if="verdict" data-testid="campaign-guardrail-verdict">{{ GUARDRAIL_VERDICT_TEXT[verdict] }}</b>
              </template>
              <template v-else>active developers, once a day after the start is settled.</template>
            </div>
            <div v-if="remaining" class="mt-3 pt-3 border-t border-calm-2 text-sm" data-testid="campaign-remaining">
              <p class="m-0"><b>Still to gain on {{ c.lever }}:</b> {{ formatRange(remaining.range) }} a month</p>
              <FinopsRangeBar :range="remaining.range" :max="remaining.range.high" class="mt-1.5" />
              <p class="text-xs text-carbon-2 m-0 mt-1">The audience's own lever figure on {{ formatDay(remaining.leverDay) }}.</p>
            </div>
            <div v-else class="mt-3 pt-3 border-t border-calm-2 text-sm" data-testid="campaign-remaining-unknown">
              <p class="m-0"><b>Still to gain on {{ c.lever }}:</b> {{ remainingUnknown }}</p>
            </div>
          </UiCard>
        </div>
      </div>

      <div v-if="r" class="flex flex-col lg:flex-row gap-3 print:hidden" data-testid="campaign-checkpoints">
        <FinopsCheckpointCard
          v-for="cp in r.checkpoints"
          :key="cp.day"
          :checkpoint="cp"
          :measure="c.measure"
          :audience="audience"
          :reference="r.reference?.name ?? null"
          :class="cp.reached ? 'lg:flex-[1.7]' : 'lg:flex-1'"
        />
      </div>

      <table v-if="r" class="hidden print:table w-full text-[11px] mt-3 border-collapse" data-testid="campaign-print-checkpoints">
        <caption class="text-left font-bold text-sm pb-1">Checkpoints: {{ MEASURE_LABELS[c.measure] }}</caption>
        <thead>
          <tr class="text-left border-b border-calm">
            <th scope="col" class="py-1 pr-2">Checkpoint</th>
            <th scope="col" class="py-1 pr-2">{{ audience }}</th>
            <th scope="col" class="py-1 pr-2">{{ r.reference?.name ?? 'Reference' }}</th>
            <th scope="col" class="py-1 pr-2">In dollars</th>
            <th scope="col" class="py-1">People changed</th>
          </tr>
        </thead>
        <tbody>
          <tr v-for="cp in r.checkpoints" :key="cp.day" class="border-b border-calm-2 align-top">
            <th scope="row" class="py-1 pr-2 text-left">
              Day {{ cp.day }}, {{ formatDay(cp.date) }}<template v-if="!cp.reached">, ahead</template>
              <span v-if="cp.early" class="block font-normal">Early: judge at day 60 and 90.</span>
            </th>
            <td class="py-1 pr-2">{{ cp.reached && cp.primary ? beforeAfterText(cp.primary.measure, cp.primary.audience) : '' }}</td>
            <td class="py-1 pr-2">{{ cp.reached && cp.primary?.rest && r.reference ? beforeAfterText(cp.primary.measure, cp.primary.rest) : '' }}</td>
            <td class="py-1 pr-2">{{ cp.reached ? avoidedText(cp) : '' }}</td>
            <td class="py-1">{{ cp.reached && cp.peopleChanged ? peopleChangedText(cp.peopleChanged) : '' }}</td>
          </tr>
        </tbody>
      </table>

      <div class="mt-3 text-sm text-carbon-2 space-y-1">
        <p class="m-0" data-testid="campaign-footnote">{{ REFERENCE_FOOTNOTE }}</p>
        <p class="m-0 text-xs">{{ MEASURE_SOURCE_NOTE }}<template v-if="c.measure === 'cache-reuse'"> {{ CACHE_REUSE_NOTE }}</template></p>
      </div>

      <FinopsAnnotationDialog :open="noteOpen" :campaign-id="c.id" :range="windows.chart" :default-day="noteDefault" @close="noteOpen = false" @saved="noteSaved" />
      <AdminConfirmActionDialog
        :open="archiveOpen"
        eyebrow="Archive campaign"
        :title="c.name"
        confirm-label="Archive"
        testid="campaign-archive-confirm"
        @cancel="archiveOpen = false"
        @confirm="setArchived(true)"
      >
        <p class="m-0">Its result stops updating and it leaves My usage. It stays readable here, under Archived, and you can restore it.</p>
      </AdminConfirmActionDialog>
    </template>
  </div>
</template>

<style scoped>
@media print {
  .campaign-page {
    color: #000;
    background: #fff;
  }
}
</style>
