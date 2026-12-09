<script setup lang="ts">
import { computed } from 'vue'
import { useReportState } from '../../composables/useReportState'
import { lastCompleteMonth } from './period-presets'
import { previousQuarters } from '#shared/reports/financial-year'

const rs = useReportState()

const { today, financial } = useServerClock()
const lastComplete = computed(() => (today.value ? lastCompleteMonth(today.value) : null))

function monthLong(m: string): string {
  const d = new Date(`${m}-01T00:00:00.000Z`)
  return d.toLocaleString('en-US', { month: 'long', year: 'numeric', timeZone: 'UTC' })
}
const months = computed(() => {
  if (!lastComplete.value) return []
  const y0 = Number(lastComplete.value.slice(0, 4))
  const m0 = Number(lastComplete.value.slice(5, 7))
  return Array.from({ length: 12 }, (_, i) => {
    const d = new Date(Date.UTC(y0, m0 - 1 - i, 1))
    const key = `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, '0')}`
    return { value: `m:${key}`, label: monthLong(key) }
  })
})

const quarters = computed(() => {
  if (!financial.value) return []
  return previousQuarters(financial.value, 4).map((q) => ({
    value: `q:${q.from}`,
    label: `${q.label} · ${q.months.replace(' to ', '–')}`,
    from: q.from,
    to: q.to,
  }))
})

const selected = computed(() => {
  if (rs.from.value && rs.to.value) {
    const q = quarters.value.find((x) => x.from === rs.from.value && x.to === rs.to.value)
    if (q) return q.value
  }
  const m = rs.month.value ?? lastComplete.value
  return m ? `m:${m}` : ''
})

function onChange(e: Event) {
  const v = (e.target as HTMLSelectElement).value
  if (v.startsWith('m:')) {
    rs.patch({ month: v.slice(2), from: null, to: null })
  } else {
    const q = quarters.value.find((x) => x.value === v)
    if (q) rs.patch({ from: q.from, to: q.to, month: null })
  }
}
</script>

<template>
  <label class="inline-flex items-center gap-2 print:hidden" data-testid="finance-period-control">
    <span class="text-[11px] font-semibold uppercase tracking-wide text-carbon-3">Billing period</span>
    <select
      :value="selected"
      class="border border-calm-2 rounded-lg bg-white px-3 py-1.5 text-sm font-semibold text-carbon-1 focus:border-brand-harmony cursor-pointer"
      data-testid="finance-period-select"
      @change="onChange"
    >
      <optgroup label="Month">
        <option v-for="m in months" :key="m.value" :value="m.value">{{ m.label }}</option>
      </optgroup>
      <optgroup label="Quarter">
        <option v-for="q in quarters" :key="q.value" :value="q.value">{{ q.label }}</option>
      </optgroup>
    </select>
  </label>
</template>
