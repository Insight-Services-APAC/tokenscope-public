<script setup lang="ts">
import { computed, ref, watch } from 'vue'
import { formatMonthWords } from '#shared/format/month-words'
import {
  currentMonth as currentMonthOf,
  lastCompleteMonth as lastCompleteMonthOf,
  monthsWithin,
  monthWithin,
  trailingRange,
  type PeriodBounds,
} from './period-presets'
import { quarterToDate, yearToDate } from '#shared/reports/financial-year'

// why(invariant): with bounds (an ended project's dates) the control offers only the months inside them and a custom range held to them, never a period after the end.
const props = withDefaults(defineProps<{ bounds?: PeriodBounds | null }>(), { bounds: null })

const rs = useReportState()

const { today, settledThrough, financial } = useServerClock()
const clockReady = computed(() => today.value != null && settledThrough.value != null && financial.value != null)
function lastCompleteMonth(): string | null {
  return today.value ? lastCompleteMonthOf(today.value) : null
}
function currentMonth(): string | null {
  return today.value ? currentMonthOf(today.value) : null
}
function currentQuarterRange(): { from: string; to: string } | null {
  return financial.value && settledThrough.value ? quarterToDate(financial.value, settledThrough.value) : null
}
function yearToDateRange(): { from: string; to: string } | null {
  return financial.value && settledThrough.value ? yearToDate(financial.value, settledThrough.value) : null
}
const suffixes = computed<Record<string, string>>(() => {
  const f = financial.value
  const out: Record<string, string> = {}
  if (f) {
    out.quarter = ` ${f.quarter.label} · ${f.quarter.months}`
    out.ytd = ` from ${f.yearStartLabel}`
  }
  return out
})

const from = computed(() => rs.from.value)
const to = computed(() => rs.to.value)

// why(invariant): a preset is active only when both ends equal its range; where two presets share one range the pick the user made wins, else Year to date.
const picked = ref<'quarter' | 'ytd' | null>(null)
const mode = computed<'month' | 'lastMonth' | 'quarter' | 'ytd' | 'custom'>(() => {
  if (from.value && to.value) {
    const q = currentQuarterRange()
    const y = yearToDateRange()
    const isQuarter = q != null && from.value === q.from && to.value === q.to
    const isYear = y != null && from.value === y.from && to.value === y.to
    if (isQuarter && isYear) return picked.value ?? 'ytd'
    if (isQuarter) return 'quarter'
    return isYear ? 'ytd' : 'custom'
  }
  if (rs.month.value) {
    if (rs.month.value === lastCompleteMonth()) return 'lastMonth'
    if (rs.month.value === currentMonth()) return 'month'
    return 'custom'
  }
  return 'month'
})

const PRESETS = [
  { key: 'month', label: 'This month' },
  { key: 'lastMonth', label: 'Last month' },
  { key: 'quarter', label: 'This quarter' },
  { key: 'ytd', label: 'Year to date' },
  { key: 'custom', label: 'Custom' },
] as const

const showCustom = ref(mode.value === 'custom' && !props.bounds)
function defaultDraft(): { from: string; to: string } | null {
  if (props.bounds) return { from: props.bounds.from ?? `${props.bounds.to.slice(0, 7)}-01`, to: props.bounds.to }
  return settledThrough.value ? trailingRange(settledThrough.value, 30) : null
}
const draftFrom = ref(from.value ?? defaultDraft()?.from ?? '')
const draftTo = ref(to.value ?? defaultDraft()?.to ?? '')
watch(settledThrough, (s) => {
  if (!s || from.value || to.value) return
  const d = defaultDraft()
  if (!d) return
  if (!draftFrom.value) draftFrom.value = d.from
  if (!draftTo.value) draftTo.value = d.to
})

watch([from, to, mode], () => {
  if (mode.value === 'custom' && from.value && to.value && !boundedMonth.value) {
    draftFrom.value = from.value
    draftTo.value = to.value
    showCustom.value = true
  }
})

const MAX_RANGE_DAYS = 400
const rangeError = computed<string | null>(() => {
  const f = draftFrom.value
  const t = draftTo.value
  if (!f || !t) return null
  if (f > t) return 'From must be on or before To.'
  const b = props.bounds
  if (b && ((b.from && f < b.from) || t > b.to)) return `Pick days from ${b.from ?? 'the start'} to ${b.to}.`
  const span = (Date.parse(t) - Date.parse(f)) / 86_400_000 + 1
  if (span > MAX_RANGE_DAYS) return `Range too large — pick at most ${MAX_RANGE_DAYS} days.`
  return null
})
const rangeInvalid = computed(() => rangeError.value != null)

function selectPreset(key: (typeof PRESETS)[number]['key']) {
  picked.value = key === 'quarter' || key === 'ytd' ? key : null
  if (key === 'month') {
    rs.patch({ month: null, from: null, to: null })
    showCustom.value = false
  } else if (key === 'lastMonth') {
    const m = lastCompleteMonth()
    if (!m) return
    rs.patch({ month: m, from: null, to: null })
    showCustom.value = false
  } else if (key === 'quarter') {
    const q = currentQuarterRange()
    if (!q) return
    rs.patch({ month: null, from: q.from, to: q.to })
    showCustom.value = false
  } else if (key === 'ytd') {
    const y = yearToDateRange()
    if (!y) return
    rs.patch({ month: null, from: y.from, to: y.to })
    showCustom.value = false
  } else {
    const d = defaultDraft()
    draftFrom.value = from.value ?? d?.from ?? draftFrom.value
    draftTo.value = to.value ?? d?.to ?? draftTo.value
    showCustom.value = true
  }
}

const boundedMonths = computed(() => (props.bounds ? monthsWithin(props.bounds) : []))
const boundedMonth = computed<string>(() => {
  const b = props.bounds
  if (!b) return ''
  return (
    boundedMonths.value.find((m) => {
      const p = monthWithin(m, b)
      return p.month ? rs.month.value === m && !from.value : from.value === p.from && to.value === p.to
    }) ?? ''
  )
})
function selectBoundedMonth(month: string) {
  if (!props.bounds || !month) return
  rs.patch(monthWithin(month, props.bounds))
  showCustom.value = false
}
const monthName = (m: string) =>
  formatMonthWords('en-GB', { month: 'short', year: 'numeric', timeZone: 'UTC' }, new Date(`${m}-01T00:00:00Z`))
if (props.bounds && mode.value === 'custom' && !boundedMonth.value) showCustom.value = true
const customMin = computed(() => props.bounds?.from ?? undefined)
const customMax = computed(() => props.bounds?.to ?? undefined)

function applyCustom() {
  if (!draftFrom.value || !draftTo.value || rangeInvalid.value) return
  rs.patch({ from: draftFrom.value, to: draftTo.value, month: null })
}

function isActive(key: string): boolean {
  if (key === 'custom') return showCustom.value || (mode.value === 'custom' && !boundedMonth.value)
  return mode.value === key && !showCustom.value
}
function isDisabled(key: string): boolean {
  if (key === 'quarter') return currentQuarterRange() == null
  if (key === 'ytd') return yearToDateRange() == null
  return !clockReady.value && key === 'lastMonth'
}
function disabledReason(key: string): string | undefined {
  if (!isDisabled(key)) return undefined
  if (!clockReady.value) return 'Waiting for the server clock.'
  if (key === 'ytd') return 'This financial year has no completed day yet — the first day is still filling.'
  return 'This quarter has no completed day yet — the first day is still filling.'
}
</script>

<template>
  <div
    class="inline-flex flex-col gap-2 max-w-full print:hidden"
    role="group"
    aria-label="Reporting period"
    data-testid="date-range-control"
  >
    <div v-if="bounds" class="inline-flex flex-wrap items-center gap-2" data-testid="date-range-bounded">
      <label class="text-xs font-semibold text-carbon-2" for="date-range-month">Month</label>
      <select
        id="date-range-month"
        :value="boundedMonth"
        class="border border-calm-2 rounded-md px-2 py-1 text-sm text-carbon-1 bg-white focus:border-brand-harmony"
        data-testid="date-range-bounded-month"
        @change="selectBoundedMonth(($event.target as HTMLSelectElement).value)"
      >
        <option v-if="!boundedMonth" value="" disabled>Custom range</option>
        <option v-for="m in boundedMonths" :key="m" :value="m">{{ monthName(m) }}</option>
      </select>
      <button
        type="button"
        :aria-pressed="isActive('custom')"
        class="px-3 py-1.5 text-xs font-semibold rounded-md transition-colors whitespace-nowrap"
        :class="isActive('custom') ? 'bg-white text-brand-harmony shadow-sm' : 'text-carbon-2 hover:text-brand-harmony'"
        data-testid="date-range-custom"
        @click="selectPreset('custom')"
      >
        Custom
      </button>
    </div>
    <div v-else class="inline-flex flex-wrap p-0.5 bg-calm-2 rounded-lg gap-0.5 w-fit max-w-full">
      <button
        v-for="p in PRESETS"
        :key="p.key"
        type="button"
        :aria-pressed="isActive(p.key)"
        :disabled="isDisabled(p.key)"
        :title="disabledReason(p.key)"
        class="px-3 py-1.5 text-xs font-semibold rounded-md transition-colors whitespace-nowrap disabled:opacity-50 disabled:cursor-not-allowed"
        :class="
          isActive(p.key)
            ? 'bg-white text-brand-harmony shadow-sm'
            : 'text-carbon-2 hover:text-brand-harmony'
        "
        :data-testid="`date-range-${p.key}`"
        @click="selectPreset(p.key)"
      >
        {{ p.label }}<small v-if="suffixes[p.key]" class="font-normal text-carbon-2" :data-testid="`date-range-${p.key}-suffix`">{{ suffixes[p.key] }}</small>
      </button>
    </div>

    <div v-if="showCustom" class="inline-flex items-center gap-2 flex-wrap" data-testid="date-range-editor">
      <input
        v-model="draftFrom"
        type="date"
        :min="customMin"
        :max="draftTo || customMax"
        aria-label="From date"
        class="border border-calm-2 rounded-md px-2 py-1 text-sm text-carbon-1 bg-white focus:border-brand-harmony"
        data-testid="date-range-from"
        @change="applyCustom"
      >
      <span class="text-carbon-3 text-xs">to</span>
      <input
        v-model="draftTo"
        type="date"
        :min="draftFrom || customMin"
        :max="customMax"
        aria-label="To date"
        class="border border-calm-2 rounded-md px-2 py-1 text-sm text-carbon-1 bg-white focus:border-brand-harmony"
        data-testid="date-range-to"
        @change="applyCustom"
      >
      <span v-if="rangeError" class="text-[11px] text-rag-red" data-testid="date-range-invalid">
        {{ rangeError }}
      </span>
    </div>
  </div>
</template>
