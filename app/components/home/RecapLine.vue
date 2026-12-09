<script setup lang="ts">
import { dateTimeFormat } from '#shared/format/date-time-format'
import { computed } from 'vue'
import UiButton from '../ui/Button.vue'
import { habitTrend } from '#shared/usage/month-review'
import type { MonthRecapShown } from './RecapCard.vue'

const props = defineProps<{ recap: MonthRecapShown; busy?: boolean; error?: string | null }>()
defineEmits<{ expand: []; dismiss: [] }>()

// why(invariant): a YYYY-MM is a UTC month, so it is named in UTC.
const monthName = (m: string, long = true) =>
  dateTimeFormat('en-GB', { month: 'long', ...(long ? { year: 'numeric' } : {}), timeZone: 'UTC' }).format(
    new Date(Date.UTC(Number(m.slice(0, 4)), Number(m.slice(5, 7)) - 1, 1)),
  )

// why(invariant): the line says what the full review's headline says, from the same payload: the tone and how many habits went up.
const summary = computed(() => {
  const r = props.recap
  const up = r.habits.filter((h) => habitTrend(h) === 'up').length
  const tone =
    r.tone === 'good' ? 'a good month' : r.tone === 'steady' ? 'a steady month' : r.tone === 'first' ? 'your first month' : 'your review'
  return up > 0 ? `${tone}, ${up} of ${r.habits.length} habits up` : tone
})
</script>

<template>
  <div
    class="mb-4 flex items-center flex-wrap gap-x-3 gap-y-1 rounded-lg border border-calm border-l-4 border-l-brand-harmony px-3 py-2 text-sm"
    data-testid="month-recap-line"
  >
    <span class="text-carbon" data-testid="recap-line-text">
      <strong>{{ monthName(recap.month, false) }}:</strong> {{ summary }}
    </span>
    <span class="flex gap-1 ml-auto">
      <UiButton kind="ghost" size="sm" data-testid="recap-line-expand" @click="$emit('expand')">Show the review</UiButton>
      <UiButton kind="ghost" size="sm" :disabled="busy" data-testid="recap-line-dismiss" @click="$emit('dismiss')">Dismiss</UiButton>
    </span>
    <p v-if="error" class="basis-full text-xs text-rag-red" role="alert" data-testid="recap-line-error">{{ error }}</p>
  </div>
</template>
