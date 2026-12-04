<script setup lang="ts">
import { onMounted } from 'vue'
import { settingsRedirectFor } from '#shared/nav/settings-redirect'

definePageMeta({ middleware: 'admin' })

onMounted(() => {
  navigateTo(settingsRedirectFor(window.location.hash), { replace: true })
})
</script>

<template>
  <div class="max-w-[1600px] mx-auto px-10 py-16 text-center text-sm text-carbon-2" data-testid="admin-settings-redirect" data-admin-page="/admin/settings">
    Redirecting…
  </div>
</template>
