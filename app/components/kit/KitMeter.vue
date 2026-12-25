<script setup lang="ts">
import { computed } from 'vue'

const props = withDefaults(defineProps<{ label: string; share: number; value: string; action?: string; colour?: string; detail?: string }>(), {
  action: undefined,
  detail: undefined,
  colour: 'var(--use)',
})
defineEmits<{ action: [] }>()

const pct = computed(() => Math.round(Math.max(0, Math.min(1, props.share)) * 100))
</script>

<template>
  <div class="grid grid-cols-[minmax(0,1fr)_auto] items-center gap-x-4 gap-y-1.5 py-1.5 tabular-nums">
    <div class="col-start-1 flex items-baseline justify-between gap-3">
      <span class="min-w-0" :class="detail ? '' : 'truncate'">{{ label }} <span v-if="detail" class="text-[13px] text-carbon-3">{{ detail }}</span></span>
      <b class="whitespace-nowrap font-semibold">{{ value }}</b>
    </div>
    <div class="col-start-1 h-2 rounded-sm bg-track" role="meter" :aria-label="label" aria-valuemin="0" aria-valuemax="100" :aria-valuenow="pct" :aria-valuetext="value">
      <div class="h-full rounded-sm" :style="{ width: `${pct}%`, background: colour }" />
    </div>
    <button v-if="action" type="button" class="col-start-2 row-span-2 row-start-1 min-w-20 whitespace-nowrap rounded-lg border border-rule bg-white px-3 py-1.5 text-[13px] font-semibold text-brand-harmony hover:bg-brand-harmony-sheer" @click="$emit('action')">
      {{ action }}
    </button>
  </div>
</template>
