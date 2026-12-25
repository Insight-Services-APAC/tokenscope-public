<script setup lang="ts">
import { computed } from 'vue'
import KitBars, { type KitBarRow } from './KitBars.vue'
import KitCard from './KitCard.vue'
import KitColumns from './KitColumns.vue'
import KitSwitch from './KitSwitch.vue'
import { toolColour } from '../usage/tool-colours'
import type { SpendCube } from '#shared/schemas/my-month'
import { CUBE_NONE, cubeTotal, foldCube, type CubeDim, type CubeFilter } from '#shared/usage/cube'

const DIMS: ReadonlyArray<{ key: CubeDim; label: string }> = [
  { key: 'project', label: 'Project' },
  { key: 'tool', label: 'Tool' },
  { key: 'model', label: 'Model' },
  { key: 'kind', label: 'Kind of work' },
]

const props = withDefaults(
  defineProps<{
    cube: SpendCube
    dims?: ReadonlyArray<{ key: CubeDim; label: string }>
    filter?: CubeFilter
    clickable?: boolean
    selected?: number | null
    // why(invariant): 'lists' shows every dimension side by side, each a card, over one chart; 'switch' one at a time.
    layout?: 'switch' | 'lists'
    noneLabels?: Partial<Record<CubeDim, string>>
    colours?: (dim: CubeDim, key: string) => string | undefined
    // why(invariant): a page that wants the split switch beside its own heading passes the heading here.
    heading?: string
    // why(invariant): whose use a picked row is picked out of; without it the older wording stands.
    whose?: string
    wrapLabels?: boolean
    // why(invariant): what a page knows about a row beyond the cube, such as a person's part of the budget.
    decorate?: (dim: CubeDim, row: KitBarRow) => Partial<KitBarRow>
  }>(),
  { dims: undefined, filter: () => ({}), clickable: false, selected: null, layout: 'switch', noneLabels: () => ({}), colours: undefined, heading: undefined, whose: undefined, wrapLabels: false, decorate: undefined },
)
const emit = defineEmits<{ 'select-point': [index: number, point: string] }>()

const by = defineModel<CubeDim>('by', { default: 'project' })
const picked = defineModel<string | null>('picked', { default: null })

const dims = computed(() => props.dims ?? DIMS)
const shownBy = computed(() => (dims.value.some((d) => d.key === by.value) ? by.value : dims.value[0]!.key))

// why(invariant): no project is amber and no kind of work is plain grey; a tool keeps its own colour.
function colourOf(dim: CubeDim, key: string): string {
  const own = props.colours?.(dim, key)
  if (own) return own
  if (dim === 'tool') return toolColour(key)
  if (key !== CUBE_NONE) return 'var(--use)'
  if (dim === 'project') return 'var(--heading-soft)'
  return 'var(--line-past)'
}

const total = computed(() => cubeTotal(props.cube, props.filter))
const rowsOf = (dim: CubeDim) =>
  foldCube(props.cube, dim, props.filter).map((r) => {
    const row = {
      ...r,
      ...(r.key === CUBE_NONE && props.noneLabels[dim] ? { label: props.noneLabels[dim]! } : {}),
      colour: colourOf(dim, r.key),
      detail: r.ended ? 'ended' : undefined,
    }
    return { ...row, ...props.decorate?.(dim, row) }
  })
    // why(invariant): people who are not named are not one person, so they stand after everyone who is.
    .sort((a, b) => (dim === 'person' ? Number(a.key === CUBE_NONE) - Number(b.key === CUBE_NONE) : 0))
const rows = computed(() => rowsOf(shownBy.value))
const lists = computed(() => (props.layout === 'lists' ? dims.value.map((d) => ({ ...d, rows: rowsOf(d.key) })) : []))
const chosen = computed(() => rows.value.find((r) => r.key === picked.value) ?? rows.value[0] ?? null)
const per = computed(() => (props.cube.axis === 'day' ? 'Per day' : 'Per month'))

function pickRow(dim: CubeDim, key: string) {
  by.value = dim
  picked.value = key
}

function pickDim(key: string) {
  picked.value = null
  by.value = key as CubeDim
}
</script>

<template>
  <div v-if="layout === 'lists'" class="min-w-0 space-y-4">
    <div class="grid grid-cols-1 gap-4 md:grid-cols-2 xl:grid-cols-3">
      <KitCard v-for="l in lists" :key="l.key" :title="l.label" :data-testid="`explorer-${l.key}`">
        <p v-if="!l.rows.length" class="py-2 text-carbon-3">Nothing recorded yet.</p>
        <KitBars v-else :rows="l.rows" pickable beside :wrap="wrapLabels" :picked="l.key === shownBy ? chosen?.key : null" :label="l.label" @update:picked="pickRow(l.key, $event)">
          <template #under="{ row }"><slot :name="`under-${l.key}`" :row="row" /></template>
        </KitBars>
        <slot :name="`list-${l.key}`" />
      </KitCard>
    </div>
    <KitCard>
      <h3 class="text-[15px] font-bold">{{ per }} <span v-if="chosen && rows.length > 1" class="font-medium text-carbon-3">with {{ chosen.label }} picked out</span></h3>
      <KitColumns
        :points="cube.points"
        :series="total.series"
        :picked="chosen && rows.length > 1 ? { label: chosen.label, series: chosen.series, colour: chosen.colour, atLeast: chosen.at_least } : null"
        :colour="rows.length > 1 ? 'var(--use)' : chosen?.colour"
        :partial="cube.partial"
        :at-least="total.at_least"
        :label="`${per}${chosen ? `, ${chosen.label} picked out` : ''}`"
      />
    </KitCard>
  </div>
  <div v-else class="min-w-0">
    <div :class="heading ? 'flex flex-wrap items-center justify-between gap-x-4 gap-y-2' : ''">
      <h2 v-if="heading" class="text-[15px] font-bold text-carbon">{{ heading }}</h2>
      <KitSwitch v-if="dims.length > 1" :model-value="shownBy" :options="dims" label="Split by" @update:model-value="pickDim" />
    </div>
    <p v-if="!rows.length" class="py-4 text-carbon-3">Nothing recorded yet.</p>
    <div v-else class="mt-3 grid grid-cols-1 gap-7 xl:grid-cols-[minmax(0,5fr)_minmax(0,7fr)]">
      <KitBars :rows="rows" :wrap="wrapLabels" pickable :picked="chosen?.key" label="Where it went" @update:picked="picked = $event" />
      <div class="min-w-0">
        <div class="flex flex-wrap items-center justify-between gap-x-4 gap-y-1">
          <h3 v-if="whose && chosen && rows.length > 1" class="text-[15px] font-bold">{{ chosen.label }} <span class="text-[13px] font-medium text-carbon-3">picked out of {{ whose }}, {{ per.toLowerCase() }}</span></h3>
          <h3 v-else class="text-[15px] font-bold">{{ per }} <span v-if="chosen && rows.length > 1" class="font-medium text-carbon-3">with {{ chosen.label }} picked out</span></h3>
          <slot name="actions" />
        </div>
        <KitColumns
          :points="cube.points"
          :series="total.series"
          :picked="chosen && rows.length > 1 ? { label: chosen.label, series: chosen.series, colour: chosen.colour, atLeast: chosen.at_least } : null"
          :colour="rows.length > 1 ? 'var(--use)' : chosen?.colour"
          :partial="cube.partial"
          :at-least="total.at_least"
          :clickable="clickable"
          :selected="selected"
          :label="`${per}${chosen ? `, ${chosen.label} picked out` : ''}`"
          @select="emit('select-point', $event, cube.points[$event] ?? '')"
        />
      </div>
    </div>
  </div>
</template>
