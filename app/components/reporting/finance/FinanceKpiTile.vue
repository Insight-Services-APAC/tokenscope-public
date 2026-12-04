<script setup lang="ts">
withDefaults(
  defineProps<{
    label: string
    value: string
    sub?: string
  }>(),
  { sub: undefined },
)
</script>

<template>
  <div
    class="bg-white rounded-xl border border-calm-2/80 shadow-[0_1px_2px_rgba(62,51,45,0.03)] px-5 py-4 flex flex-col gap-1.5 min-w-0"
    data-testid="finance-kpi-tile"
  >
    <div class="flex items-center justify-between gap-2 min-w-0">
      <span class="text-[10.5px] font-bold uppercase tracking-[1.1px] text-carbon-3 truncate">
        {{ label }}
      </span>
      <slot name="badge" />
    </div>

    <div class="text-[26px] leading-none font-bold tracking-[-0.5px] tabular-nums text-carbon">
      {{ value }}
    </div>

    <div v-if="sub || $slots.sub" class="text-[12px] leading-snug text-carbon-2">
      <slot name="sub">{{ sub }}</slot>
    </div>
  </div>
</template>
