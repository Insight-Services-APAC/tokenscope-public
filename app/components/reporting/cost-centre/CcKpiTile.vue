<script setup lang="ts">
import { computed } from 'vue'
import { useChartTheme, type RagState } from '../charts/useChartTheme'

const props = withDefaults(
  defineProps<{
    label: string
    value: string
    sub?: string
    hint?: string
    rag?: RagState | 'none'
    muted?: boolean
  }>(),
  { sub: undefined, hint: undefined, rag: undefined, muted: false },
)

const { ragColor, readVar } = useChartTheme()

const dotColor = computed(() => {
  if (props.rag == null) return null
  if (props.rag === 'none') return readVar('--carbon-3')
  return ragColor(props.rag)
})
</script>

<template>
  <div
    class="bg-white rounded-xl border border-calm-2/80 shadow-[0_1px_2px_rgba(62,51,45,0.03)] px-5 py-4 flex flex-col gap-1.5 min-w-0"
    data-testid="cc-kpi-tile"
  >
    <div class="flex items-center gap-2 min-w-0">
      <span
        v-if="dotColor"
        class="inline-block w-2 h-2 rounded-full shrink-0"
        :style="{ background: dotColor }"
        aria-hidden="true"
      />
      <span class="text-[10.5px] font-bold uppercase tracking-[1.1px] text-carbon-3 truncate">
        {{ label }}
      </span>
    </div>

    <div
      class="text-[26px] leading-none font-bold tracking-[-0.5px] tabular-nums"
      :class="muted ? 'text-carbon-3' : 'text-carbon'"
    >
      {{ value }}
    </div>

    <div v-if="sub" class="text-[12px] leading-snug text-carbon-2">{{ sub }}</div>
    <div v-if="hint" class="text-[11px] leading-snug text-carbon-3">{{ hint }}</div>
  </div>
</template>
