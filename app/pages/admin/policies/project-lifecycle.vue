<script setup lang="ts">
import { computed, onBeforeUnmount, ref, watch } from 'vue'
import { useAdminAccess } from '../../../composables/useAdminAccess'
import { apiErrorDetail } from '../../../composables/useApiError'
import { useUnsavedChangesGuard } from '../../../composables/useUnsavedChangesGuard'
import { formatLifecycleHours, formatLifecycleDays } from '../../../utils/lifecycle-words'
import { warningFromError } from '../../../utils/warning-from-error'
import {
  GRACE_HOURS_HARD_MAX,
  WARN_DAYS_HARD_MAX,
  TOPUP_WARN_MAX_USD,
  formatUsd,
  graceHoursWarning,
  warnDaysWarning,
} from '#shared/override-warnings'

definePageMeta({ layout: 'admin', middleware: 'admin' })

const { isAdmin, isOrgWide, isPlatform } = useAdminAccess()

interface LifecycleResp {
  platform: { grace_hours: number; warn_days: number }
}
const {
  data: lifecycle,
  error: lifecycleFetchError,
  refresh: refreshLifecycle,
} = useLazyFetch<LifecycleResp | null>('/api/v1/admin/settings/project-lifecycle', {
  server: false,
  default: () => null,
  immediate: isAdmin.value,
})

const graceHours = ref<number | null>(null)
const warnDays = ref<number | null>(null)
watch(
  lifecycle,
  (v) => {
    if (v) {
      graceHours.value = v.platform.grace_hours
      warnDays.value = v.platform.warn_days
    }
  },
  { immediate: true },
)

const graceProblem = computed(() => lifecycleProblem(graceHours.value, 0, GRACE_HOURS_HARD_MAX, 'hours'))
const warnProblem = computed(() => lifecycleProblem(warnDays.value, 1, WARN_DAYS_HARD_MAX, 'days'))
const graceWarning = computed(() => (graceProblem.value || graceHours.value === null ? null : graceHoursWarning(graceHours.value)))
const warnWarning = computed(() => (warnProblem.value || warnDays.value === null ? null : warnDaysWarning(warnDays.value)))
function lifecycleProblem(v: number | null, min: number, max: number, unit: string): string | null {
  if (v === null || typeof v !== 'number' || !Number.isFinite(v)) return 'Enter a number.'
  if (!Number.isInteger(v)) return 'Use a whole number.'
  if (v < min || v > max) return `Use ${min} to ${max} ${unit}.`
  return null
}

const changes = computed<string[]>(() => {
  const cur = lifecycle.value?.platform
  if (!cur) return []
  const out: string[] = []
  if (graceHours.value !== null && graceHours.value !== cur.grace_hours && !graceProblem.value) {
    out.push(`Grace period: from ${formatLifecycleHours(cur.grace_hours)} to ${formatLifecycleHours(graceHours.value)}`)
  }
  if (warnDays.value !== null && warnDays.value !== cur.warn_days && !warnProblem.value) {
    out.push(`Warning window: from ${formatLifecycleDays(cur.warn_days)} to ${formatLifecycleDays(warnDays.value)}`)
  }
  return out
})
const dirty = computed(() => {
  const cur = lifecycle.value?.platform
  return !!cur && (graceHours.value !== cur.grace_hours || warnDays.value !== cur.warn_days)
})
useUnsavedChangesGuard(dirty)

const savingLifecycle = ref(false)
const lifecycleError = ref<string | null>(null)
const lifecycleSaved = ref(false)
let savedTimer: ReturnType<typeof setTimeout> | null = null
async function saveLifecycle() {
  if (graceHours.value === null || warnDays.value === null || graceProblem.value || warnProblem.value) return
  savingLifecycle.value = true
  lifecycleError.value = null
  try {
    await $fetch('/api/v1/admin/settings/project-lifecycle', {
      method: 'PUT',
      body: {
        grace_hours: graceHours.value,
        warn_days: warnDays.value,
        acknowledged_warning: [graceWarning.value, warnWarning.value].filter(Boolean).join(' ') || undefined,
      },
    })
    await refreshLifecycle()
    lifecycleSaved.value = true
    if (savedTimer) clearTimeout(savedTimer)
    savedTimer = setTimeout(() => (lifecycleSaved.value = false), 5000)
  } catch (e: unknown) {
    const changed = warningFromError(e)
    lifecycleError.value = changed ? `The warning changed: ${changed} Check it, then save again.` : apiErrorDetail(e, 'Save failed')
  } finally {
    savingLifecycle.value = false
  }
}
onBeforeUnmount(() => { if (savedTimer) clearTimeout(savedTimer); if (topupSavedTimer) clearTimeout(topupSavedTimer) })

interface TopupWarnResp {
  warn_usd: number
  install_default_usd: number
  source: 'admin' | 'install-default'
}
const {
  data: topupWarn,
  error: topupFetchError,
  refresh: refreshTopupWarn,
} = useLazyFetch<TopupWarnResp | null>('/api/v1/admin/settings/topup-warning', {
  server: false,
  default: () => null,
  immediate: isAdmin.value,
})
const topupWarnInput = ref<number | null>(null)
watch(topupWarn, (v) => { if (v) topupWarnInput.value = v.warn_usd }, { immediate: true })
const topupProblem = computed(() => {
  const v = topupWarnInput.value
  if (v === null || typeof v !== 'number' || !Number.isFinite(v)) return 'Enter an amount.'
  if (!Number.isInteger(v)) return 'Use a whole number of dollars.'
  if (v < 1 || v > TOPUP_WARN_MAX_USD) return `Use ${formatUsd(1)} to ${formatUsd(TOPUP_WARN_MAX_USD)}.`
  return null
})
const topupDirty = computed(() => !!topupWarn.value && topupWarnInput.value !== topupWarn.value.warn_usd)
const savingTopup = ref(false)
const topupError = ref<string | null>(null)
const topupSaved = ref(false)
let topupSavedTimer: ReturnType<typeof setTimeout> | null = null
async function saveTopupWarn() {
  if (topupWarnInput.value === null || topupProblem.value) return
  savingTopup.value = true
  topupError.value = null
  try {
    await $fetch('/api/v1/admin/settings/topup-warning', { method: 'PUT', body: { warn_usd: topupWarnInput.value } })
    await refreshTopupWarn()
    topupSaved.value = true
    if (topupSavedTimer) clearTimeout(topupSavedTimer)
    topupSavedTimer = setTimeout(() => (topupSaved.value = false), 5000)
  } catch (e: unknown) {
    topupError.value = apiErrorDetail(e, 'Save failed')
  } finally {
    savingTopup.value = false
  }
}
</script>

<template>
  <div class="max-w-[1600px] mx-auto px-10 py-8 pb-20" data-testid="admin-policy-project-lifecycle" data-admin-page="/admin/policies/project-lifecycle">
    <UiPageHead
      eyebrow="Settings"
      title="Thresholds & lifecycle"
      sub="What happens around a project's end date. These are the company defaults; a region can use its own values on its region page."
    />
    <UiFetchErrorBanner v-if="lifecycleFetchError" :error="lifecycleFetchError" label="the project lifecycle policy" @retry="refreshLifecycle" />
    <AdminPageSkeleton v-else-if="lifecycle == null" :rows="3" :toolbar="false" class="max-w-4xl" />
    <UiCard v-else accent="zeal" class="max-w-4xl" data-testid="admin-settings-lifecycle">
      <UiEyebrow>End dates</UiEyebrow>
      <div class="divide-y divide-calm-2 mt-3">
        <div class="py-4 first:pt-0 grid gap-x-8 gap-y-2 md:grid-cols-[minmax(0,1fr)_minmax(0,200px)_minmax(0,240px)] items-start">
          <div>
            <label for="lifecycle-grace" class="text-sm font-semibold text-carbon">Grace period</label>
            <p class="text-xs text-carbon-3 leading-relaxed mt-0.5">
              How long after a project ends its late spend still counts to it. After that it moves to unallocated.
            </p>
          </div>
          <div class="text-xs">
            <span class="text-sm font-bold text-carbon" data-testid="admin-settings-lifecycle-grace-now">{{ formatLifecycleHours(lifecycle.platform.grace_hours) }}</span>
            <span class="ml-2 text-carbon-3">company default</span>
          </div>
          <div>
            <div class="flex items-center gap-2">
              <input
                id="lifecycle-grace"
                v-model.number="graceHours"
                type="number"
                min="0"
                :disabled="!isOrgWide"
                :aria-invalid="graceProblem ? 'true' : undefined"
                data-testid="admin-settings-lifecycle-grace"
                class="w-24 px-3 py-2 text-sm border border-calm-2 rounded-md focus:border-brand-harmony disabled:bg-calm-1 disabled:text-carbon-3"
              >
              <span class="text-sm text-carbon-2">hours</span>
            </div>
            <p v-if="graceProblem" class="text-xs text-rag-red mt-1" role="alert">{{ graceProblem }}</p>
            <UiWarning v-if="graceWarning" class="mt-2" data-testid="admin-settings-lifecycle-grace-warning">{{ graceWarning }}</UiWarning>
          </div>
        </div>
        <div class="py-4 last:pb-0 grid gap-x-8 gap-y-2 md:grid-cols-[minmax(0,1fr)_minmax(0,200px)_minmax(0,240px)] items-start">
          <div>
            <label for="lifecycle-warn" class="text-sm font-semibold text-carbon">Warning window</label>
            <p class="text-xs text-carbon-3 leading-relaxed mt-0.5">
              How many days before a project's end date the people assigned to it are warned.
            </p>
          </div>
          <div class="text-xs">
            <span class="text-sm font-bold text-carbon" data-testid="admin-settings-lifecycle-warn-now">{{ formatLifecycleDays(lifecycle.platform.warn_days) }}</span>
            <span class="ml-2 text-carbon-3">company default</span>
          </div>
          <div>
            <div class="flex items-center gap-2">
              <input
                id="lifecycle-warn"
                v-model.number="warnDays"
                type="number"
                min="1"
                :disabled="!isOrgWide"
                :aria-invalid="warnProblem ? 'true' : undefined"
                data-testid="admin-settings-lifecycle-warn"
                class="w-24 px-3 py-2 text-sm border border-calm-2 rounded-md focus:border-brand-harmony disabled:bg-calm-1 disabled:text-carbon-3"
              >
              <span class="text-sm text-carbon-2">days</span>
            </div>
            <p v-if="warnProblem" class="text-xs text-rag-red mt-1" role="alert">{{ warnProblem }}</p>
            <UiWarning v-if="warnWarning" class="mt-2" data-testid="admin-settings-lifecycle-warn-warning">{{ warnWarning }}</UiWarning>
          </div>
        </div>
      </div>

      <div v-if="isOrgWide" class="mt-6 pt-4 border-t border-calm-2">
        <div v-if="changes.length > 0" data-testid="admin-settings-lifecycle-changes">
          <div class="text-xs font-semibold text-carbon mb-1">
            {{ changes.length === 1 ? '1 change to save' : `${changes.length} changes to save` }}
          </div>
          <ul class="list-disc pl-5 text-xs text-carbon-2 space-y-0.5 mb-3">
            <li v-for="c in changes" :key="c">{{ c }}</li>
          </ul>
        </div>
        <p v-else class="text-xs text-carbon-3 mb-3">No changes yet.</p>
        <p v-if="lifecycleError" class="text-xs text-rag-red mb-2" role="alert">{{ lifecycleError }}</p>
        <p v-if="lifecycleSaved" class="text-xs text-brand-harmony mb-2" data-testid="admin-settings-lifecycle-saved">Saved.</p>
        <UiButton
          kind="primary"
          size="sm"
          :disabled="!dirty || !!graceProblem || !!warnProblem || savingLifecycle"
          data-testid="admin-settings-lifecycle-save"
          @click="saveLifecycle"
        >
          {{ savingLifecycle ? 'Saving…' : 'Save' }}
        </UiButton>
      </div>
      <p v-else class="mt-4 text-xs text-carbon-3 italic">
        Only a company-wide admin can change the company default. You can use your own values for your region on its page.
      </p>
    </UiCard>
    <UiCard v-if="topupWarn" accent="zeal" class="max-w-4xl mt-6" data-testid="admin-settings-topup-warning">
      <UiEyebrow>Budgets</UiEyebrow>
      <div class="py-4 grid gap-x-8 gap-y-2 md:grid-cols-[minmax(0,1fr)_minmax(0,200px)_minmax(0,240px)] items-start">
        <div>
          <label for="topup-warn" class="text-sm font-semibold text-carbon">Warn when a top-up is more than</label>
          <p class="text-xs text-carbon-3 leading-relaxed mt-0.5">
            A larger top-up is still allowed. The person sees a red warning first and the choice is recorded in the audit log.
          </p>
        </div>
        <div class="text-xs">
          <span class="text-sm font-bold text-carbon" data-testid="admin-settings-topup-warn-now">{{ formatUsd(topupWarn.warn_usd) }}</span>
          <span class="ml-2 text-carbon-3">company default</span>
        </div>
        <div>
          <div class="flex items-center gap-2">
            <span class="text-sm text-carbon-2">$</span>
            <input
              id="topup-warn"
              v-model.number="topupWarnInput"
              type="number"
              min="1"
              step="1"
              :disabled="!isPlatform"
              :aria-invalid="topupProblem ? 'true' : undefined"
              data-testid="admin-settings-topup-warn"
              class="w-32 px-3 py-2 text-sm border border-calm-2 rounded-md focus:border-brand-harmony disabled:bg-calm-1 disabled:text-carbon-3"
            >
          </div>
          <p v-if="topupProblem" class="text-xs text-rag-red mt-1" role="alert">{{ topupProblem }}</p>
        </div>
      </div>
      <div v-if="isPlatform" class="pt-4 border-t border-calm-2">
        <p v-if="topupError" class="text-xs text-rag-red mb-2" role="alert">{{ topupError }}</p>
        <p v-if="topupSaved" class="text-xs text-brand-harmony mb-2" data-testid="admin-settings-topup-saved">Saved.</p>
        <UiButton kind="primary" size="sm" :disabled="!topupDirty || !!topupProblem || savingTopup" data-testid="admin-settings-topup-save" @click="saveTopupWarn">
          {{ savingTopup ? 'Saving…' : 'Save' }}
        </UiButton>
      </div>
      <p v-else class="text-xs text-carbon-3 italic">Only a company-wide admin can change this amount.</p>
    </UiCard>
    <UiFetchErrorBanner v-else-if="topupFetchError" :error="topupFetchError" label="the top-up warning amount" @retry="refreshTopupWarn" />
  </div>
</template>
