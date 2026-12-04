<script setup lang="ts">
defineProps<{
  title: string
  minHeight?: number
}>()
</script>

<template>
  <div
    class="usage-only relative rounded-xl border border-dashed border-calm-2 bg-white/60 px-5 py-6 flex flex-col items-center justify-center text-center gap-1.5"
    :style="minHeight ? { minHeight: `${minHeight}px` } : undefined"
    data-testid="usage-only-card"
    :data-usage-only-title="title"
  >
    <div class="text-[11px] font-bold uppercase tracking-[1.1px] text-carbon-3">{{ title }}</div>
    <p class="text-[12px] text-carbon-3 max-w-[24rem]">
      This view is usage-only — switch to <span class="font-semibold">Usage</span> to see it.
    </p>
    <p class="text-[11px] text-carbon-3">The chargeback lens has no daily, token or model breakdown.</p>
  </div>
</template>

<style scoped>
.usage-only {
  background-image: repeating-linear-gradient(
    45deg,
    color-mix(in srgb, var(--carbon-3, #8a7d76) 6%, transparent) 0,
    color-mix(in srgb, var(--carbon-3, #8a7d76) 6%, transparent) 1px,
    transparent 1px,
    transparent 9px
  );
}
</style>
