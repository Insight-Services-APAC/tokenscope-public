<script setup lang="ts">
withDefaults(
  defineProps<{
    kpis?: number
    rows?: number
  }>(),
  { kpis: 4, rows: 6 },
)
</script>

<template>
  <div class="animate-pulse space-y-5" data-testid="report-skeleton" aria-busy="true" role="status">
    <span class="sr-only">Loading report…</span>

    <div class="h-16 rounded-xl bg-calm-2" />

    <div class="grid grid-cols-2 lg:grid-cols-4 gap-3">
      <div v-for="k in kpis" :key="k" class="h-24 rounded-xl bg-calm-2" />
    </div>

    <div class="h-40 rounded-xl bg-calm-2" />

    <div class="space-y-2">
      <div v-for="r in rows" :key="r" class="h-8 rounded-md bg-calm-1" />
    </div>
  </div>
</template>
