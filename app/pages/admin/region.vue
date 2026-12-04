<script setup lang="ts">
definePageMeta({ middleware: 'admin' })

const { session } = useSession()

const route = useRoute()
const qs = new URLSearchParams(route.query as Record<string, string>).toString()
const suffix = qs ? `?${qs}` : ''
const regionId = session.value?.regionId
await navigateTo(
  session.value == null ? '/admin' : regionId ? `/admin/regions/${regionId}${suffix}` : `/admin/regions${suffix}`,
)
</script>

<template>
  <div class="max-w-[1600px] mx-auto px-10 py-16 text-center text-sm text-carbon-2" data-admin-page="/admin/region">
    Redirecting…
  </div>
</template>
