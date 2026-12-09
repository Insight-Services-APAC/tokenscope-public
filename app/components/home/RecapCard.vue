<script setup lang="ts">
import { dateTimeFormat } from '#shared/format/date-time-format'
import { computed, ref } from 'vue'
import UiButton from '../ui/Button.vue'
import { fmtUsd } from '../../composables/useFormat'
import { HABIT_LABELS, HABIT_NOTES, habitTrend, pct, type ReviewHabit, type ReviewTone } from '#shared/usage/month-review'

export interface RecapExperimentShown {
  id: string
  text: string
  href: string
  savings_usd: string | null
}

export interface MonthRecapShown {
  show: true
  month: string
  previous_month: string
  first_view: boolean
  total_usd: string
  previous_total_usd: string | null
  change_pct: number | null
  thin: boolean
  habits: ReviewHabit[]
  tone: ReviewTone
  sentence: string
  experiments: RecapExperimentShown[]
}

const props = defineProps<{ recap: MonthRecapShown; firstName: string; busy?: boolean; error?: string | null }>()
defineEmits<{ dismiss: [] }>()

// why(invariant): a YYYY-MM is a UTC month, so it is named in UTC; formatting it in the browser's zone could name the month before.
const monthName = (m: string, long = true) =>
  dateTimeFormat('en-GB', { month: 'long', ...(long ? { year: 'numeric' } : {}), timeZone: 'UTC' }).format(
    new Date(Date.UTC(Number(m.slice(0, 4)), Number(m.slice(5, 7)) - 1, 1)),
  )
const nextMonth = (m: string) => {
  const y = Number(m.slice(0, 4))
  const mm = Number(m.slice(5, 7))
  return mm === 12 ? `${y + 1}-01` : `${y}-${String(mm + 1).padStart(2, '0')}`
}

const month = computed(() => monthName(props.recap.month, false))
const previous = computed(() => monthName(props.recap.previous_month, false))
const headline = computed(() => {
  const name = `Hey ${props.firstName.trim() || 'there'}, `
  if (props.recap.tone === 'good') return `${name}${month.value} was a good month`
  if (props.recap.tone === 'steady') return `${name}${month.value} was a steady month`
  if (props.recap.tone === 'first') return `${name}here's your first month`
  return `${name}here's your ${month.value}`
})

function habitLine(h: ReviewHabit): string {
  const t = habitTrend(h)
  const note = HABIT_NOTES[h.id]
  const compare = t === 'new' ? '' : t === 'same' ? `same as ${previous.value}` : `from ${pct(h.previous_share!)}% in ${previous.value}`
  return [note, compare].filter(Boolean).join(', ')
}
const arrow = { up: '↑', down: '↓', same: '→', new: '' } as const

const index = ref(0)
const experiment = computed(() => props.recap.experiments[index.value % Math.max(1, props.recap.experiments.length)] ?? null)
const nextIdea = () => {
  index.value += 1
}
const coming = computed(() => monthName(nextMonth(props.recap.month), false))
</script>

<template>
  <UiCard accent="harmony" class="mb-4" data-testid="month-recap">
    <div class="flex items-start justify-between gap-3 flex-wrap">
      <div>
        <UiEyebrow>Your {{ month }}</UiEyebrow>
        <h2 class="text-lg font-bold text-carbon mt-1" data-testid="recap-title">{{ headline }}</h2>
      </div>
      <UiButton kind="ghost" size="sm" :disabled="busy" data-testid="recap-dismiss" @click="$emit('dismiss')">
        Dismiss
      </UiButton>
    </div>
    <p v-if="error" class="text-xs text-rag-red mt-2" role="alert" data-testid="recap-error">{{ error }}</p>

    <p class="text-sm text-carbon mt-2" data-testid="recap-sentence">{{ recap.sentence }}</p>

    <template v-if="!recap.thin">
      <ul v-if="recap.habits.length" class="mt-3 divide-y divide-calm border-y border-calm" data-testid="recap-habits" style="font-variant-numeric: tabular-nums">
        <li v-for="h in recap.habits" :key="h.id" class="py-2 flex items-baseline justify-between gap-3 flex-wrap" :data-testid="`recap-habit-${h.id}`">
          <span class="text-sm font-semibold text-carbon">{{ HABIT_LABELS[h.id] }}</span>
          <span class="text-sm text-carbon-2">
            <span class="text-base font-bold text-carbon">{{ pct(h.share) }}%</span>
            <span
              v-if="arrow[habitTrend(h)]"
              :class="habitTrend(h) === 'up' ? 'text-rag-green font-bold' : habitTrend(h) === 'down' ? 'text-rag-amber font-bold' : 'text-carbon-3 font-bold'"
              :data-testid="`recap-trend-${h.id}`"
              :aria-label="habitTrend(h) === 'up' ? 'improved' : habitTrend(h) === 'down' ? 'lower' : 'unchanged'"
            > {{ arrow[habitTrend(h)] }}</span>
            {{ habitLine(h) }}
          </span>
        </li>
      </ul>

      <div class="mt-3 rounded-lg border border-calm p-3" data-testid="recap-experiment">
        <div class="text-[11px] font-bold uppercase tracking-wide text-carbon-3">Your experiment for {{ coming }}</div>
        <template v-if="experiment">
          <p class="text-sm text-carbon mt-1" data-testid="recap-experiment-text">
            {{ experiment.text }}
            <template v-if="experiment.savings_usd !== null && Number(experiment.savings_usd) >= 1">
              Worth about <strong>{{ fmtUsd(experiment.savings_usd, { whole: true }) }}</strong> a month.
            </template>
          </p>
          <div class="flex flex-wrap gap-2 mt-2">
            <UiButton kind="primary" size="sm" :to="experiment.href" data-testid="recap-show-how">Show me how</UiButton>
            <UiButton v-if="recap.experiments.length > 1" kind="ghost" size="sm" data-testid="recap-another" @click="nextIdea">
              Another idea
            </UiButton>
          </div>
        </template>
        <p v-else class="text-sm text-carbon mt-1" data-testid="recap-keep-going">Nothing to change. Keep doing what you're doing.</p>
      </div>
    </template>

    <p class="text-xs text-carbon-3 mt-3" data-testid="recap-footer">
      Only you see this. It's about value for money, never about using less.
    </p>
  </UiCard>
</template>
