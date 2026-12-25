<script setup lang="ts">
import { computed } from 'vue'
import KitSwitch from '../kit/KitSwitch.vue'
import { ACTION, monthName } from './my-usage'

const props = defineProps<{
  months: readonly string[]
  month: string | null
  currentMonth: string | null
  all: boolean
  showCost: boolean
  downloadHref: string
}>()
const emit = defineEmits<{ pick: [month: string | 'all']; sessions: [] }>()
const basis = defineModel<string>('basis', { default: 'full' })

const at = computed(() => (props.month ? props.months.indexOf(props.month) : -1))
const newestFirst = computed(() => [...props.months].reverse())
const step = (by: number) => {
  const next = props.months[at.value + by]
  if (next) emit('pick', next)
}
const value = computed({
  get: () => (props.all ? '' : (props.month ?? '')),
  set: (v) => v && emit('pick', v),
})
</script>

<template>
  <header class="flex flex-wrap items-center gap-x-4 gap-y-2">
    <h1 class="mr-2 text-[26px] font-bold text-carbon">My usage</h1>
    <div role="group" aria-label="Period" class="inline-flex overflow-hidden rounded-lg border border-calm-2 bg-white">
      <button type="button" class="px-2.5 py-1.5 text-carbon-2 disabled:text-carbon-3 disabled:opacity-50" aria-label="Month before" :disabled="all || at <= 0" @click="step(-1)">‹</button>
      <select v-model="value" aria-label="Month" class="cursor-pointer rounded-md bg-transparent px-1 py-1.5 text-[13px] font-semibold" :class="all ? '' : 'bg-brand-harmony-sheer text-brand-harmony'">
        <option v-if="all" value="" disabled>Pick a month</option>
        <option v-for="m in newestFirst" :key="m" :value="m">{{ monthName(m, currentMonth) }}</option>
      </select>
      <button type="button" class="px-2.5 py-1.5 text-carbon-2 disabled:text-carbon-3 disabled:opacity-50" aria-label="Month after" :disabled="all || at < 0 || at >= months.length - 1" @click="step(1)">›</button>
      <button type="button" class="border-l border-calm-2 px-3 py-1.5 text-[13px]" :class="all ? 'bg-brand-harmony-sheer font-semibold text-brand-harmony' : 'text-carbon-2 hover:bg-paper'" :aria-pressed="all" @click="emit('pick', 'all')">All months</button>
    </div>
    <KitSwitch v-if="showCost" v-model="basis" label="Which money" :options="[{ key: 'full', label: 'At full price' }, { key: 'cost', label: 'What it cost' }]" />
    <div class="ml-auto flex flex-wrap items-center gap-2 print:hidden">
      <button v-if="!all" type="button" :class="ACTION" @click="emit('sessions')">My sessions ↓</button>
      <a :class="ACTION" :href="downloadHref" download data-testid="export-csv">Download</a>
    </div>
  </header>
</template>
