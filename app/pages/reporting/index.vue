<script setup lang="ts">
import { computed, onMounted, ref, watch } from 'vue'
import type { ReportScope } from '#shared/reports/types'
import { BU_LABEL_PLURAL } from '#shared/reports/vocabulary'
import { REPORT_ACCESS_PERMISSION_LABELS, type AiBudgetAudienceKind, type ReportAccessPermission } from '#shared/auth/report-visibility'
import { providePrintFacts } from '../../components/reporting/print-facts'
import ReportPrintHeader from '../../components/reporting/ReportPrintHeader.vue'
import ReportingLineCard from '../../components/reporting/ReportingLineCard.vue'

interface ReportMetaResp {
  scopes: ReportScope[]
  defaultScope: ReportScope | null
  monthFloors: { usage: string | null; bill: string | null; reconciliation: string | null; overall: string }
  copilotMode: 'pool-utilisation' | 'chargeback'
  aiBudget?: { audience: AiBudgetAudienceKind | null; canSetBudgets: boolean } | null
  permissions?: ReportAccessPermission[]
}

const SCOPE_LABEL: Record<ReportScope, string> = {
  'ai-budget': 'AI budget',
  region: 'Region',
  'cost-centre': BU_LABEL_PLURAL,
  finance: 'Finance',
}

const printFacts = providePrintFacts()
const { clock } = useServerClock()

const { data: meta, error: metaError } = await useFetch<ReportMetaResp>('/api/v1/reports/meta', {
  key: 'reports-meta',
  retry: false,
})

const metaResolved = computed<boolean>(() => Array.isArray(meta.value?.scopes))
const granted = computed<ReportScope[]>(() => (Array.isArray(meta.value?.scopes) ? meta.value.scopes : []))
const hasScopes = computed<boolean>(() => granted.value.length > 0)
const bestScope = computed<ReportScope>(() => meta.value?.defaultScope ?? granted.value[0] ?? 'region')

const rs = useReportState({
  scope: bestScope.value,
})

// why(invariant): null until "My team" has answered; someone with people under them and no report grant sees their team, not a refusal.
const team = ref<boolean | null>(null)
const ungrantedNotice = ref<string | null>(null)
function clampScope() {
  if (granted.value.length === 0) return
  if (!granted.value.includes(rs.scope.value)) {
    ungrantedNotice.value = `You don't have access to the "${SCOPE_LABEL[rs.scope.value] ?? rs.scope.value}" report — showing ${SCOPE_LABEL[bestScope.value]}.`
    rs.patch({ scope: bestScope.value, region: null, ou: null, cc: null, axis: null, month: null, from: null, to: null })
  } else {
    ungrantedNotice.value = null
  }
}
function canonicaliseLegacyScope() {
  if (!rs.isLegacyScope?.value) return
  rs.patch({ scope: rs.scope.value, region: rs.region.value })
}
onMounted(() => {
  canonicaliseLegacyScope()
  clampScope()
})
watch(() => rs.scope.value, clampScope)

const activeScope = computed<ReportScope>(() =>
  granted.value.includes(rs.scope.value) ? rs.scope.value : bestScope.value,
)

const visibilityChip = computed<string | null>(() => {
  const permissions = meta.value?.permissions
  if (!permissions?.length) return null
  const labels = permissions.map((p) => REPORT_ACCESS_PERMISSION_LABELS[p] ?? p)
  return `Elevated access: ${labels.join(', ')} · granted`
})

const tabs = computed(() => granted.value.map((s) => ({ key: s, label: SCOPE_LABEL[s] })))
const tabModel = computed<string>({
  get: () => activeScope.value,
  set: (v) => {
    rs.patch({ scope: v as ReportScope, region: null, ou: null, cc: null, axis: null, month: null, from: null, to: null })
  },
})
</script>

<template>
  <div class="max-w-[1400px] mx-auto px-4 sm:px-10 py-8 pb-20">
    <UiPageHead
      eyebrow="Reporting"
      title="Reporting"
      sub="The parts of the company you can see."
    />
    <ReportPrintHeader :facts="printFacts" :as-of="clock?.now ?? null" />

    <div
      v-if="visibilityChip"
      class="-mt-2 mb-4 inline-flex items-center gap-1.5 text-[12px] font-medium text-brand-vision-ink bg-brand-vision-sheer border border-brand-vision/30 rounded-full px-3 py-1"
      data-testid="reporting-visibility-chip"
    >
      {{ visibilityChip }}
    </div>

    <div id="my-team" class="scroll-mt-6" :class="team ? 'mb-4' : ''">
      <ReportingLineCard
        :usage-only="rs.lane?.value === 'chargeback'"
        endpoint="/api/v1/me/reporting-lines"
        :params="{ month: rs.month.value, from: rs.from.value, to: rs.to.value }"
        wrapped
        title="My team"
        testid="me-reporting-line"
        @team="team = $event"
      />
    </div>

    <UiFetchErrorBanner v-if="metaError" :error="metaError" class="mb-4" />

    <template v-else-if="metaResolved">
      <template v-if="hasScopes">
        <UiTabs v-if="tabs.length" v-model="tabModel" :tabs="tabs" class="print:hidden" data-testid="reporting-scope-tabs" />

        <div
          v-if="ungrantedNotice"
          class="mb-4 text-[12px] text-brand-heart bg-brand-hunger-lite rounded-md px-3 py-2"
          data-testid="reporting-scope-notice"
          role="status"
        >
          {{ ungrantedNotice }}
        </div>

        <ReportingScopeAiBudget
          v-if="activeScope === 'ai-budget'"
          :audience="meta?.aiBudget?.audience ?? 'all'"
          :can-set-budgets="meta?.aiBudget?.canSetBudgets === true"
        />
        <ReportingScopeRegion v-else-if="activeScope === 'region'" />
        <ReportingScopeCostCentre v-else-if="activeScope === 'cost-centre'" />
        <ReportingScopeFinance v-else-if="activeScope === 'finance'" />
      </template>

      <UiEmptyState
        v-else-if="team === false"
        data-testid="reporting-no-scopes"
        headline="You don't have access to any reports"
        sub="Reports are granted by role. If you think you should have access, ask your workspace admin."
      />
    </template>

  </div>
</template>
