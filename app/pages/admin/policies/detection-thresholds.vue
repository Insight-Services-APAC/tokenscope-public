<script setup lang="ts">
import { computed, ref } from 'vue'
import { useAdminAccess } from '../../../composables/useAdminAccess'
import { useUnsavedChangesGuard } from '../../../composables/useUnsavedChangesGuard'
import type { GovernanceDialsData } from '../../../components/admin/GovernanceDialsSection.vue'
import type { BaseAllowanceReading } from '#shared/usage/base-allowance'

definePageMeta({ layout: 'admin', middleware: 'admin' })

const { isAdmin, isOrgWide, isPlatform, regionId } = useAdminAccess()

const {
  data: governance,
  error: governanceError,
  refresh: refreshGovernance,
} = useLazyFetch<(GovernanceDialsData & { base_allowance?: BaseAllowanceReading }) | null>('/api/v1/admin/governance-settings', {
  server: false,
  default: () => null,
  immediate: isAdmin.value,
})

const {
  data: regionsData,
  error: regionsError,
  refresh: refreshRegions,
} = useLazyFetch<{
  regions: { id: string; code: string; display_name: string }[]
} | null>('/api/v1/admin/regions', {
  server: false,
  default: () => null,
  immediate: isAdmin.value && isOrgWide.value,
})

const { data: settings } = useLazyFetch<{ region: { code: string } | null } | null>(
  '/api/v1/admin/settings',
  { server: false, default: () => null, immediate: isAdmin.value && !isOrgWide.value },
)
const regionCode = computed(() => settings.value?.region?.code ?? null)

const hasUnsaved = ref(false)
const allowanceUnsaved = ref(false)
const fyUnsaved = ref(false)
useUnsavedChangesGuard(computed(() => hasUnsaved.value || allowanceUnsaved.value || fyUnsaved.value))
</script>

<template>
  <div class="max-w-[1600px] mx-auto px-10 py-8 pb-20" data-testid="admin-policy-detection-thresholds" data-admin-page="/admin/policies/detection-thresholds">
    <UiPageHead
      eyebrow="Settings"
      title="Thresholds & lifecycle"
      sub="When TokenScope raises an alert and how it compares its figures with the provider's. Which settings a region can change is written under each setting."
    />
    <UiFetchErrorBanner v-if="governanceError" :error="governanceError" label="detection thresholds" @retry="refreshGovernance" />
    <AdminPageSkeleton v-else-if="governance == null" :rows="5" :toolbar="false" />
    <template v-else>
    <AdminBaseAllowanceCard
      v-if="governance.base_allowance"
      :reading="governance.base_allowance"
      :can-edit="isPlatform"
      @update:dirty="allowanceUnsaved = $event"
      @saved="(reading) => { if (governance) governance = { ...governance, base_allowance: reading } }"
    />
    <AdminFinancialYearCard :can-edit="isPlatform" @update:dirty="fyUnsaved = $event" />
    <AdminGovernanceDialsSection
      :data="governance"
      :regions="regionsData?.regions ?? []"
      :regions-error="regionsError"
      :org-wide="isOrgWide"
      :region-id="regionId || null"
      :region-code="regionCode"
      @update:dirty="hasUnsaved = $event"
      @saved="refreshGovernance()"
      @retry-regions="refreshRegions"
    />
    </template>
  </div>
</template>
