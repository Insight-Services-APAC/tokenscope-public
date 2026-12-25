<script setup lang="ts">
import { computed, ref } from 'vue'
import KitAtLeast from './KitAtLeast.vue'
import { kitPercent, kitFloorUsd, kitUsd } from './format'

export interface KitBarRow {
  key: string
  label: string
  usd: number
  share?: number
  at_least?: boolean
  colour?: string
  detail?: string
  // why(invariant): the person's own part of a budget, drawn as a tick on the bar; 'aside' says how far from it, in words.
  part?: number
  aside?: string
  asideOver?: boolean
  // why(invariant): a row that is never folded away, such as the reader's own.
  keep?: boolean
}

// why(invariant): 'beside' keeps the bar next to the name in a narrow card, without the share column.
const props = withDefaults(defineProps<{ rows: readonly KitBarRow[]; pickable?: boolean; picked?: string | null; limit?: number; label?: string; wrap?: boolean; beside?: boolean }>(), {
  pickable: false,
  picked: null,
  limit: 6,
  label: undefined,
  wrap: false,
  beside: false,
})
defineEmits<{ 'update:picked': [key: string] }>()

const all = ref(false)
const cents = (rows: readonly KitBarRow[]) => rows.reduce((a, r) => a + Math.round(r.usd * 100), 0)
const max = computed(() => Math.max(0, ...props.rows.map((r) => Math.max(r.usd, r.part ?? 0))))
const asides = computed(() => props.rows.some((r) => r.aside))
// why(invariant): in a card too narrow for it the bar goes under the row, and the words stay beside the amount.
const besideColumns = computed(() =>
  asides.value
    ? 'grid-cols-[minmax(0,1fr)_auto_auto]! @xs:grid-cols-[minmax(3.5rem,3fr)_minmax(1.5rem,2fr)_auto_5.5rem]!'
    : 'grid-cols-[minmax(0,1fr)_auto]! @3xs:grid-cols-[minmax(8rem,2fr)_minmax(1.5rem,3fr)_auto]!',
)
const total = computed(() => cents(props.rows) / 100)
// why(invariant): with any row a floor, the whole is not known, so no row has a share of it.
const noShares = computed(() => props.rows.some((r) => r.at_least))
const folds = computed(() => props.rows.length > props.limit + 1)
const shown = computed(() => (all.value || !folds.value ? props.rows : props.rows.filter((r, i) => i < props.limit || r.keep || r.key === props.picked)))
const hidden = computed(() => props.rows.filter((r) => !shown.value.includes(r)))
const hiddenFloor = computed(() => hidden.value.some((r) => r.at_least))
const width = (usd: number) => (max.value > 0 ? Math.max(0.6, (usd / max.value) * 100) : 0.6)
</script>

<template>
  <div class="@container min-w-0 tabular-nums">
    <ul :aria-label="label">
      <li v-for="r in shown" :key="r.key">
        <component
          :is="pickable ? 'button' : 'div'"
          :type="pickable ? 'button' : undefined"
          :aria-pressed="pickable ? r.key === picked : undefined"
          class="grid w-full grid-cols-[minmax(0,1fr)_2.8rem_auto] items-center gap-x-3 rounded-lg px-2 py-1.5 text-left @md:grid-cols-[minmax(0,2fr)_minmax(0,3fr)_2.8rem_auto]"
          :class="[pickable ? (r.key === picked ? 'bg-brand-harmony-sheer' : 'hover:bg-paper') : '', beside ? besideColumns : '']"
          @click="pickable && $emit('update:picked', r.key)"
        >
          <span :class="wrap ? 'line-clamp-2 break-words' : 'truncate'" :title="r.detail ? `${r.label}, ${r.detail}` : r.label">{{ r.label }} <span v-if="r.detail" class="text-[13px] text-carbon-3">{{ r.detail }}</span></span>
          <span class="order-last col-span-full @md:order-none @md:col-span-1" :class="beside ? (asides ? '@xs:order-none! @xs:col-span-1!' : '@3xs:order-none! @3xs:col-span-1!') : ''" aria-hidden="true">
            <span class="relative block">
              <span class="block h-2 rounded-sm" :style="{ width: `${width(r.usd)}%`, background: r.colour ?? 'var(--use)' }" />
              <span v-if="r.part !== undefined" data-testid="part-tick" class="absolute -inset-y-1 -ml-px w-0.5 bg-carbon" :style="{ left: `${max > 0 ? Math.min(99.5, (r.part / max) * 100) : 0}%` }" />
            </span>
          </span>
          <span v-if="!beside" class="text-right text-[13px] text-carbon-3">{{ noShares ? '' : kitPercent(r.share ?? (total > 0 ? r.usd / total : 0)) }}</span>
          <span class="min-w-14 whitespace-nowrap text-right font-semibold">
            <template v-if="r.at_least && r.usd <= 0">No price yet</template>
            <template v-else>{{ r.at_least ? kitFloorUsd(r.usd) : kitUsd(r.usd) }}<KitAtLeast v-if="r.at_least" /></template>
          </span>
          <span v-if="asides" class="whitespace-nowrap text-right text-[13px]" :class="r.asideOver ? 'font-semibold text-rag-red' : 'text-carbon-3'">{{ r.aside }}</span>
        </component>
        <slot name="under" :row="r" />
      </li>
    </ul>
    <button v-if="folds" type="button" class="px-2 py-1.5 font-semibold text-brand-harmony" :aria-expanded="all" @click="all = !all">
      <template v-if="all">Show fewer</template>
      <template v-else>{{ hidden.length }} more, {{ hiddenFloor && cents(hidden) <= 0 ? 'no price yet' : hiddenFloor ? kitFloorUsd(cents(hidden) / 100) : kitUsd(cents(hidden) / 100) }}<KitAtLeast v-if="hiddenFloor && cents(hidden) > 0" /></template>
    </button>
  </div>
</template>
