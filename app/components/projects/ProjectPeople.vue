<script setup lang="ts">
import { computed, nextTick, ref } from 'vue'
import DrillName from '../reporting/DrillName.vue'
import type { DrillTarget } from '../reporting/drill-contract'
import { codexUsdText } from '../ai-budget/view-state'
import { PEOPLE_TOP as TOP, PEOPLE_WHOLE as WHOLE, type StatedAmount } from '#shared/projects/people-list'
import { focusRow } from './focus-row'
import PersonLines from './PersonLines.vue'

export interface PersonRow {
  id: string
  name: string
  // why(invariant): the viewer's own row reads "You" and is still found by their name.
  alias?: string
  usd: string
  // why(invariant): some of this person's usage has no price, so their amount is a floor, and Unknown when nothing of it is known.
  floor?: boolean
  facts?: string[]
  opensTo?: string[]
  change?: string | null
  opens: boolean
  target?: DrillTarget | null
}

const props = defineProps<{
  title: string
  rows: PersonRow[]
  base: string
  windowQuery: Record<string, string | undefined>
  total?: string | null
  // why(invariant): what the people past the first five cost, from the server: added up here, rounded amounts would drift from it.
  restAmount?: StatedAmount | null
}>()

const amount = (r: PersonRow) => codexUsdText(Number(r.usd), r.floor === true)

const long = computed(() => props.rows.length > WHOLE)
const all = ref(false)
const find = ref('')
const found = computed(() => {
  const q = find.value.trim().toLowerCase()
  return q ? props.rows.filter((r) => `${r.name} ${r.alias ?? ''}`.toLowerCase().includes(q)) : null
})
const shown = computed(() => found.value ?? (long.value && !all.value ? props.rows.slice(0, TOP) : props.rows))
const rest = computed(() => (found.value || all.value || !long.value ? [] : props.rows.slice(TOP)))

const list = ref<HTMLElement | null>(null)
async function showAll() {
  all.value = true
  await nextTick()
  focusRow(list.value, TOP)
}

const open = ref<string[]>([])
const toggle = (id: string) => {
  open.value = open.value.includes(id) ? open.value.filter((x) => x !== id) : [...open.value, id]
}
const lineRefs = ref<InstanceType<typeof PersonLines>[]>([])
defineExpose({ refresh: () => Promise.all(lineRefs.value.map((l) => l.refresh())) })
</script>

<template>
  <UiCard data-testid="project-people">
    <div class="flex items-center justify-between gap-3 flex-wrap mb-1">
      <h2 class="text-[15px] font-bold text-carbon">{{ title }}</h2>
      <div class="flex items-center gap-3 flex-wrap">
        <slot name="actions" />
        <label v-if="long" class="text-[12px] text-carbon-2">
          <span class="sr-only">Find a person</span>
          <input v-model="find" type="search" placeholder="Find a person" class="w-44 px-2 py-1.5 text-sm border border-calm-2 rounded-md" data-testid="people-find">
        </label>
      </div>
    </div>
    <slot name="lead" />
    <ul ref="list" class="list-none p-0 m-0 divide-y divide-calm-2">
      <li v-for="r in shown" :key="r.id" :data-testid="`person-${r.id}`">
        <div class="py-2 flex items-start justify-between gap-3 text-sm text-carbon">
          <button
            v-if="r.opens"
            type="button"
            class="min-w-0 flex-1 text-left"
            :aria-expanded="open.includes(r.id)"
            :aria-label="[r.name, ...(r.facts ?? []), amount(r), open.includes(r.id) ? 'hide sessions' : 'show sessions'].join(', ')"
            :data-testid="`person-toggle-${r.id}`"
            @click="toggle(r.id)"
          >
            <span aria-hidden="true">{{ open.includes(r.id) ? '▾' : '▸' }}</span> <strong class="font-semibold">{{ r.name }}</strong>
            <span v-if="r.facts?.length" class="text-[12px] text-carbon-3"> · {{ r.facts.join(' · ') }}</span>
          </button>
          <span v-else class="min-w-0 flex-1">
            {{ r.name }}<span v-if="r.facts?.length" class="text-[12px] text-carbon-3"> · {{ r.facts.join(' · ') }}</span>
          </span>
          <span class="whitespace-nowrap text-right tabular-nums">
            <span v-if="r.change" class="mr-3 text-[12px] text-carbon-2" :data-testid="`person-change-${r.id}`">{{ r.change }}</span>
            <strong>{{ amount(r) }}</strong>
          </span>
        </div>
        <div v-if="open.includes(r.id)">
          <p v-if="r.opensTo?.length || r.target?.kind === 'link'" class="pl-4 pb-1 text-[12px] text-carbon-2" :data-testid="`person-facts-${r.id}`">
            {{ (r.opensTo ?? []).join(' · ') }}<template v-if="r.opensTo?.length && r.target?.kind === 'link'"> · </template>
            <DrillName v-if="r.target?.kind === 'link'" :target="r.target" label="All their usage" />
          </p>
          <PersonLines :key="Object.values(windowQuery).join('|')" ref="lineRefs" :base="base" :person="r.id" :name="r.name" :window-query="windowQuery" />
        </div>
      </li>
      <li v-if="rest.length">
        <button type="button" class="w-full py-2 flex justify-between gap-3 text-sm font-semibold text-brand-harmony hover:underline" data-testid="people-more" @click="showAll">
          <span>{{ rest.length }} more people</span><span v-if="restAmount" class="tabular-nums">{{ codexUsdText(Number(restAmount.cost_usd), restAmount.lower_bound === true) }}</span>
        </button>
      </li>
      <li v-if="found && !found.length" class="py-2 text-sm text-carbon-3" role="status" data-testid="people-none">Nobody listed here has that name.</li>
      <slot />
    </ul>
    <p v-if="total" class="pt-2 mt-1 border-t border-calm-2 flex justify-between text-sm font-bold text-carbon" data-testid="people-total">
      <span>In all</span><span class="tabular-nums">{{ total }}</span>
    </p>
    <slot name="foot" />
  </UiCard>
</template>
