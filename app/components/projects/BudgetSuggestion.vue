<script setup lang="ts">
import { onMounted, ref, watch } from 'vue'
import { fmtUsd } from '../../composables/useFormat'

interface Suggestion {
  count: number
  median_usd: string
  min_usd: string
  max_usd: string
}

const props = defineProps<{ type: string; regionId: string; testid: string }>()
const emit = defineEmits<{ use: [amount: string] }>()

const suggestion = ref<Suggestion | null>(null)
let asked = 0

async function load() {
  const mine = ++asked
  suggestion.value = null
  if (!props.type || !props.regionId) return
  try {
    const r = await $fetch<{ suggestion: Suggestion | null }>('/api/v1/pickers/suggested-budget', {
      query: { type: props.type, region_id: props.regionId },
    })
    if (mine === asked) suggestion.value = r.suggestion
  } catch {
    if (mine === asked) suggestion.value = null
  }
}

onMounted(load)
watch(() => [props.type, props.regionId], load)
</script>

<template>
  <p v-if="suggestion" class="text-[11px] text-carbon-3 mt-3 leading-relaxed" :data-testid="testid">
    Similar ended projects spent about {{ fmtUsd(suggestion.median_usd, { whole: true }) }} a month
    ({{ suggestion.count }} projects, {{ fmtUsd(suggestion.min_usd, { whole: true }) }} to
    {{ fmtUsd(suggestion.max_usd, { whole: true }) }}).
    <button
      type="button"
      class="font-bold text-brand-harmony underline"
      :data-testid="`${testid}-use`"
      @click="emit('use', suggestion.median_usd)"
    >
      Use this
    </button>
  </p>
</template>
