<script setup lang="ts">
import { useAdminAccess } from '../../../composables/useAdminAccess'
import type { ReportAccessData } from '../../../components/admin/ReportAccessSection.vue'

definePageMeta({ layout: 'admin', middleware: 'admin' })

const { isOrgWide } = useAdminAccess()

const { data, error, refresh } = useLazyFetch<ReportAccessData | null>('/api/v1/admin/report-access', {
  server: false,
  default: () => null,
  immediate: isOrgWide.value,
})
</script>

<template>
  <div v-if="isOrgWide" class="max-w-[1600px] mx-auto px-10 py-8 pb-20" data-testid="admin-policy-report-access" data-admin-page="/admin/policies/report-access">
    <UiPageHead
      eyebrow="Settings"
      title="Report access"
      sub="Give a named teammate company-wide reporting, on top of what their role already sees."
    />
    <UiFetchErrorBanner v-if="error" :error="error" label="report access grants" @retry="refresh" />
    <AdminPageSkeleton v-else-if="data == null" :rows="5" />
    <AdminReportAccessSection v-else :data="data" @changed="refresh()" />
  </div>
  <div v-else class="max-w-[1600px] mx-auto px-10 py-16 text-center" data-admin-page="/admin/policies/report-access">
    <div class="text-lg font-bold text-carbon">Admin access required.</div>
  </div>
</template>
