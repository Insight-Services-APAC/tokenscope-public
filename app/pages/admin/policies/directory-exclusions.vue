<script setup lang="ts">
import { useAdminAccess } from '../../../composables/useAdminAccess'
import PlacementIntro from '../../../components/admin/PlacementIntro.vue'
import type { DirectoryExclusionRow } from '../../../components/admin/DirectoryExclusionsSection.vue'

definePageMeta({ layout: 'admin', middleware: 'admin' })

const { isAdmin, isOrgWide, isPlatform } = useAdminAccess()

const {
  data: exclusions,
  error: exclusionsError,
  refresh: refreshExclusions,
} = useLazyFetch<{ patterns: DirectoryExclusionRow[] } | null>('/api/v1/admin/directory-exclusions', {
  server: false,
  default: () => null,
  immediate: isAdmin.value,
})

const {
  data: jobFunction,
  error: jobFunctionError,
  refresh: refreshJobFunction,
} = useLazyFetch<{ jobFunctionField: string } | null>('/api/v1/admin/reporting-lines/setting', {
  server: false,
  default: () => null,
  immediate: isPlatform.value,
})
</script>

<template>
  <div class="max-w-[1600px] mx-auto px-10 py-8 pb-20" data-testid="admin-policy-directory-exclusions" data-admin-page="/admin/policies/directory-exclusions">
    <UiPageHead
      eyebrow="Organisation"
      title="Directory"
      sub="Who to leave out of the lists you pick people from, so privileged and service accounts cannot be made owners or members, and which directory field names a job function."
    />
    <PlacementIntro />
    <UiFetchErrorBanner v-if="exclusionsError" :error="exclusionsError" label="directory exclusions" @retry="refreshExclusions" />
    <AdminPageSkeleton v-else-if="exclusions == null" :rows="4" />
    <AdminDirectoryExclusionsSection
      v-else
      :rows="exclusions.patterns"
      :org-wide="isOrgWide"
      @changed="refreshExclusions()"
    />
    <template v-if="isPlatform">
      <UiFetchErrorBanner v-if="jobFunctionError" class="mt-6" :error="jobFunctionError" label="the job function setting" @retry="refreshJobFunction" />
      <AdminJobFunctionFieldSection
        v-else-if="jobFunction"
        class="mt-6"
        :field="jobFunction.jobFunctionField"
        @saved="refreshJobFunction()"
      />
    </template>
  </div>
</template>
