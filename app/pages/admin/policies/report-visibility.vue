<script setup lang="ts">
definePageMeta({ middleware: 'admin' })
await navigateTo('/admin/policies/report-access', { redirectCode: 302, replace: true })
</script>

<template>
  <div class="max-w-[1600px] mx-auto px-10 py-16 text-center text-sm text-carbon-2" data-admin-page="/admin/policies/report-visibility">Redirecting…</div>
</template>
