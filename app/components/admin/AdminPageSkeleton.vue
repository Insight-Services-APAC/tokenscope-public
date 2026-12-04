<script setup lang="ts">
withDefaults(
  defineProps<{
    tiles?: number
    rows?: number
    toolbar?: boolean
  }>(),
  { tiles: 0, rows: 6, toolbar: true },
)
</script>

<template>
  <div class="animate-pulse space-y-4" data-testid="admin-skeleton" aria-busy="true" role="status">
    <span class="sr-only">Loading…</span>

    <div v-if="tiles > 0" class="grid grid-cols-2 lg:grid-cols-4 gap-3">
      <div v-for="t in tiles" :key="t" class="h-20 rounded-xl bg-calm-2" />
    </div>

    <div v-if="toolbar" class="h-10 w-2/3 rounded-md bg-calm-2" />

    <div class="space-y-2">
      <div v-for="r in rows" :key="r" class="h-8 rounded-md bg-calm-1" />
    </div>
  </div>
</template>
