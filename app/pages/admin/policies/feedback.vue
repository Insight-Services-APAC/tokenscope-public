<script setup lang="ts">
import FeedbackSettingsCard from '../../../components/admin/FeedbackSettingsCard.vue'
import { useAdminAccess } from '../../../composables/useAdminAccess'

definePageMeta({ layout: 'admin', middleware: 'admin' })

const { isPlatform } = useAdminAccess()
</script>

<template>
  <div class="max-w-[1600px] mx-auto px-10 py-8 pb-20" data-testid="admin-policy-feedback" data-admin-page="/admin/policies/feedback">
    <UiPageHead eyebrow="Settings" title="Feedback settings" sub="What people can send, and where its GitHub issue is made." />
    <p v-if="!isPlatform" class="text-sm text-carbon-2">Only an Admin can view or change the feedback settings.</p>
    <FeedbackSettingsCard v-else />
  </div>
</template>
