<script setup lang="ts">
import { computed, onMounted, ref, watch } from 'vue'
import KitAtLeast from '../kit/KitAtLeast.vue'
import KitBars from '../kit/KitBars.vue'
import KitCard from '../kit/KitCard.vue'
import KitColumns from '../kit/KitColumns.vue'
import { kitPercent, kitFloorUsd, kitUsd } from '../kit/format'
import { toolColour } from '../usage/tool-colours'
import { hasPlaces } from '#shared/usage/provider-capabilities'
import type { AiToolClass } from '#shared/usage/me-ai-budget'
import { toolLabel } from '#shared/usage/surface'
import { cubeTotal, foldCube } from '#shared/usage/cube'
import type { SpendCube } from '#shared/schemas/my-month'
import type { ToolDetail } from '#shared/usage/by-tool'

const CARDS_UP_TO = 4

const props = defineProps<{ cube: SpendCube; month: string; budget: number | null }>()

const rows = computed(() => foldCube(props.cube, 'tool').map((r) => ({ ...r, colour: toolColour(r.key) })))
const picked = ref<string | null>(null)
const chosen = computed(() => rows.value.find((r) => r.key === picked.value) ?? rows.value[0] ?? null)
const total = computed(() => cubeTotal(props.cube))
const few = computed(() => rows.value.length <= CARDS_UP_TO)

// why(perf): where inside a tool is its own read, made after the page has drawn, and only for the tool on show when it can have more than one place.
const read = ref<Record<string, ToolDetail | 'loading' | 'failed'>>({})
const places = computed(() => !!chosen.value && hasPlaces(chosen.value.key as AiToolClass))
const at = (key: string) => `${props.month}:${key}`
async function load(key: string) {
  const id = at(key)
  const have = read.value[id]
  if (have && have !== 'failed') return
  read.value = { ...read.value, [id]: 'loading' }
  try {
    const detail = await $fetch<ToolDetail>('/api/v1/me/usage/tool', { query: { tool: key, month: props.month } })
    read.value = { ...read.value, [id]: detail }
  } catch {
    read.value = { ...read.value, [id]: 'failed' }
  }
}
const wanted = () => {
  if (places.value) void load(chosen.value!.key)
}
onMounted(() => {
  watch(() => [places.value, chosen.value?.key, props.month], wanted, { immediate: true })
})
function pick(key: string) {
  picked.value = key
  if (read.value[at(key)] === 'failed') void load(key)
}

const state = computed(() => (chosen.value ? read.value[at(chosen.value.key)] : undefined))
const where = computed(() => {
  const d = state.value
  if (!d || typeof d === 'string') return []
  const surfaces = d.copilot?.surfaces
  const items = d.claude?.surfaces.map((s) => ({ key: s.tool, label: toolLabel(s.tool), usd: Number(s.usd) }))
    ?? (surfaces?.mode === 'money' ? surfaces.items.map((s) => ({ key: s.surface, label: s.label, usd: Number(s.usd) })) : [])
  return items.filter((s) => s.usd > 0).sort((a, b) => b.usd - a.usd).map((s) => ({ ...s, colour: chosen.value!.colour }))
})
const models = computed(() => (chosen.value ? foldCube(props.cube, 'model', { tool: chosen.value.key }).map((r) => ({ ...r, colour: chosen.value!.colour })) : []))
const others = computed(() => rows.value.filter((r) => r.key !== chosen.value?.key).map((r) => ({ series: r.series, colour: r.colour })))
const budgetShare = (usd: number) => (props.budget ? usd / props.budget : 0)
</script>

<template>
  <KitCard title="By tool" data-testid="by-tool">
    <div v-if="few" class="grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-[repeat(var(--n),minmax(0,1fr))]" :style="{ '--n': rows.length }" data-testid="tool-cards">
      <button
        v-for="r in rows"
        :key="r.key"
        type="button"
        class="rounded-xl border bg-white px-3.5 pb-3 pt-2.5 text-left"
        :class="r.key === chosen?.key ? 'border-brand-harmony bg-brand-harmony-sheer/40' : 'border-calm-2 hover:bg-paper'"
        :aria-pressed="r.key === chosen?.key"
        :data-testid="`tool-${r.key}`"
        @click="pick(r.key)"
      >
        {{ r.label }}
        <span class="mt-0.5 flex flex-wrap items-baseline justify-between gap-2">
          <b class="text-xl">
            <template v-if="r.at_least && r.usd <= 0">No price yet</template>
            <template v-else>{{ r.at_least ? kitFloorUsd(r.usd) : kitUsd(r.usd) }}<KitAtLeast v-if="r.at_least" /></template>
          </b>
          <span v-if="budget && !r.at_least" class="text-[13px] text-carbon-3">{{ kitPercent(budgetShare(r.usd)) }} of budget</span>
        </span>
        <span class="mt-2 block h-1.5 overflow-hidden rounded-sm bg-track" aria-hidden="true">
          <span class="block h-full rounded-sm" :style="{ width: `${Math.min(100, (budget ? budgetShare(r.usd) : r.share) * 100)}%`, background: r.colour }" />
        </span>
      </button>
    </div>
    <KitBars v-else :rows="rows" pickable :picked="chosen?.key" label="Tools" data-testid="tool-list" @update:picked="pick" />

    <div v-if="chosen" class="mt-4 grid grid-cols-1 gap-7 xl:grid-cols-[minmax(0,5fr)_minmax(0,7fr)]">
      <div class="min-w-0">
        <div v-if="places && !(typeof state === 'object' && where.length < 2)" class="mb-4 min-h-24" data-testid="tool-places">
          <h3 class="text-[15px] font-bold">Where in {{ chosen.label }}</h3>
          <p v-if="state === 'failed'" class="py-1 text-sm text-carbon-2" role="alert">
            Couldn't read this.
            <button type="button" class="font-semibold text-brand-harmony hover:underline" @click="load(chosen.key)">Try again</button>
          </p>
          <KitBars v-else-if="where.length" :rows="where" label="Where" data-testid="tool-where" />
          <p v-else class="py-1 text-sm text-carbon-3" role="status">Loading</p>
        </div>
        <h3 class="text-[15px] font-bold">Models</h3>
        <KitBars :rows="models" label="Models" data-testid="tool-models" />
      </div>
      <div class="min-w-0">
        <h3 class="text-[15px] font-bold">Per day, {{ rows.length > 1 ? `all tools, with ${chosen.label} picked out` : chosen.label }}</h3>
        <KitColumns
          :points="cube.points"
          :series="total.series"
          :picked="{ label: chosen.label, series: chosen.series, colour: chosen.colour, atLeast: chosen.at_least }"
          :others="others"
          :partial="cube.partial"
          :at-least="total.at_least"
          :label="`Per day, ${chosen.label} picked out`"
        />
      </div>
    </div>
  </KitCard>
</template>
