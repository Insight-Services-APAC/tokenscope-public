<script setup lang="ts">
import { kindLabel } from '#shared/format/kind-label'
import { computed, ref, watch } from 'vue'
import KitCard from '../kit/KitCard.vue'
import KitSelect from '../kit/KitSelect.vue'
import { kitAmount } from '../kit/format'
import SessionBulkBar from './SessionBulkBar.vue'
import SessionRow from './SessionRow.vue'
import { useDebouncedSearch } from '../../composables/useDebouncedSearch'
import type { MySessions } from '../../composables/useMySessions'
import { ACTION, isFiltered, noFilters, rowKey, type SessionFilters } from './my-usage'
import type { ChangeSet } from './session-change'
import type { MySessionRow, SpendCube } from '#shared/schemas/my-month'
import { CUBE_NONE } from '#shared/usage/cube'

const props = defineProps<{ sessions: MySessions; cube: SpendCube; monthName: string }>()
const emit = defineEmits<{ full: [row: MySessionRow] }>()
const s = props.sessions

const DAYS = [
  { value: '1-7', label: '1st to 7th' },
  { value: '8-14', label: '8th to 14th' },
  { value: '15-21', label: '15th to 21st' },
  { value: '22-31', label: '22nd on' },
]
const SORTS = [
  { value: 'cost', label: 'Biggest first' },
  { value: 'newest', label: 'Newest first' },
  { value: 'smallest', label: 'Smallest first' },
]
const CHIPS = [
  { key: 'all', label: 'All', count: 'all' },
  { key: 'no-project', label: 'No project', count: 'no_project' },
  { key: 'no-kind', label: 'No kind of work', count: 'no_kind' },
  { key: 'mine', label: 'Checked or changed by me', count: 'mine' },
] as const

const named = (list: ReadonlyArray<{ key: string; label: string }>) => list.map((e) => ({ value: e.key, label: e.label }))
const projectChoices = computed(() => [...named(props.cube.projects), { value: 'none', label: 'Without a project' }])
const toolChoices = computed(() => named(props.cube.tools))
const kindChoices = computed(() => [...named(props.cube.kinds).filter((k) => k.value !== CUBE_NONE).map((k) => ({ ...k, label: kindLabel(k.label) })), { value: 'none', label: 'No label yet' }])

const patch = (p: Partial<SessionFilters>) => {
  s.filters.value = { ...s.filters.value, ...p }
  void s.load()
}

const typed = ref(s.filters.value.q)
const search = useDebouncedSearch({ search: async (q: string) => q, apply: (q) => patch({ q }), onError: () => {} })
watch(() => s.filters.value.q, (q) => (typed.value = q))
function type(v: string) {
  typed.value = v
  search.run(v.trim())
}
function clearFilters() {
  search.cancel()
  typed.value = ''
  patch(noFilters())
}

const max = computed(() => Math.max(0, ...s.rows.value.map((r) => Number(r.month_usd))))
const tickable = computed(() => s.rows.value.filter((r) => !r.locked))
const allTicked = computed(() => tickable.value.length > 0 && tickable.value.every((r) => s.selected.value.has(rowKey(r))))
function tick(keys: string[], on: boolean) {
  const next = new Set(s.selected.value)
  for (const k of keys) if (on) next.add(k)
  else next.delete(k)
  s.selected.value = next
}

const rowRefs = new Map<string, InstanceType<typeof SessionRow>>()
async function change(targets: MySessionRow[], set: ChangeSet) {
  await s.change(targets, set)
  for (const t of targets) rowRefs.get(rowKey(t))?.settle()
}
const left = computed(() => s.total.value - s.rows.value.length)
const options = () => void s.loadOptions()
const section = ref<HTMLElement | null>(null)
function show() {
  section.value?.scrollIntoView({ block: 'start', behavior: 'smooth' })
}
defineExpose({ show })
</script>

<template>
  <div id="my-sessions" ref="section" class="scroll-mt-4" @pointerenter="options" @focusin="options" @touchstart.passive="options">
    <KitCard :title="`My sessions, ${monthName}`">
      <template #actions>
        <button v-if="isFiltered(s.filters.value)" type="button" class="font-semibold text-brand-harmony" data-testid="clear-filters" @click="clearFilters">Clear filters</button>
      </template>
      <div class="flex flex-wrap gap-2">
        <input type="search" class="min-w-0 grow basis-60 rounded-lg border border-rule bg-white px-3 py-1.5" placeholder="Search project, tool, model or kind of work" aria-label="Search my sessions" :value="typed" @input="type(($event.target as HTMLInputElement).value)" >
        <div class="min-w-32 grow sm:grow-0"><KitSelect boxed :model-value="s.filters.value.project" :options="projectChoices" label="Project filter" none="Any project" @update:model-value="patch({ project: $event })" /></div>
        <div class="min-w-32 grow sm:grow-0"><KitSelect boxed :model-value="s.filters.value.tool" :options="toolChoices" label="Tool filter" none="Any tool" @update:model-value="patch({ tool: $event })" /></div>
        <div class="min-w-32 grow sm:grow-0"><KitSelect boxed :model-value="s.filters.value.kind" :options="kindChoices" label="Kind of work filter" none="Any kind of work" @update:model-value="patch({ kind: $event })" /></div>
        <div class="min-w-28 grow sm:grow-0"><KitSelect boxed :model-value="s.filters.value.days" :options="DAYS" label="When" none="Whole month" @update:model-value="patch({ days: $event as SessionFilters['days'] })" /></div>
        <div class="min-w-28 grow sm:grow-0"><KitSelect boxed :model-value="s.filters.value.sort" :options="SORTS" label="Order" @update:model-value="patch({ sort: $event as SessionFilters['sort'] })" /></div>
      </div>
      <div class="my-2 flex flex-wrap gap-2" role="group" aria-label="Which sessions">
        <button
          v-for="c in CHIPS"
          :key="c.key"
          type="button"
          class="rounded-full border px-3 py-1 text-[13px]"
          :class="s.filters.value.show === c.key ? 'border-brand-harmony/30 bg-brand-harmony-sheer font-semibold text-brand-harmony' : 'border-calm-2 bg-white text-carbon-2'"
          :aria-pressed="s.filters.value.show === c.key"
          :data-testid="`chip-${c.key}`"
          @click="patch({ show: c.key })"
        >
          {{ c.label }} <b v-if="!s.loading.value || s.counts.value.all" class="ml-1">{{ s.counts.value[c.count] }}</b>
        </button>
        <button
          v-if="s.filters.value.model"
          type="button"
          class="rounded-full border border-brand-harmony/30 bg-brand-harmony-sheer px-3 py-1 text-[13px] font-semibold text-brand-harmony"
          :aria-label="`Remove the model filter ${s.filters.value.model.label}`"
          data-testid="chip-model"
          @click="patch({ model: null })"
        >
          {{ s.filters.value.model.label }} ×
        </button>
      </div>

      <p role="status" aria-live="polite" class="flex flex-wrap items-center gap-x-3 text-[13px] text-carbon-2" data-testid="change-notice">
        <template v-if="s.notice.value">
          <span>{{ s.notice.value.text }}</span>
          <button v-if="s.notice.value.undo.length" type="button" class="font-semibold text-brand-harmony" data-testid="undo-all" @click="s.undo(s.notice.value.undo)">Undo</button>
        </template>
      </p>

      <SessionBulkBar v-if="s.chosen.value.length" :chosen="s.chosen.value" :projects="s.projects.value" :kinds="s.kinds.value" @apply="change(s.chosen.value, $event)" @clear="s.selected.value = new Set()" />

      <p v-if="s.failure.value" role="alert" class="py-4 text-carbon-2" data-testid="sessions-error">
        {{ s.failure.value }} <button type="button" class="font-semibold text-brand-harmony" @click="s.load()">Try again</button>
      </p>
      <p v-else-if="s.loading.value && !s.rows.value.length" class="py-4 text-carbon-3" role="status" data-testid="sessions-loading">Loading sessions…</p>
      <p v-else-if="!s.rows.value.length" class="py-4 text-carbon-3" data-testid="sessions-empty">{{ isFiltered(s.filters.value) ? 'No session matches.' : 'Nothing recorded yet.' }}</p>
      <template v-else>
        <div class="hidden grid-cols-[1.4rem_7rem_minmax(11rem,3fr)_minmax(0,2fr)_minmax(0,18rem)_minmax(0,13rem)_5rem_4.5rem] items-center gap-x-3 py-1 text-[13px] text-carbon-3 lg:grid">
          <input type="checkbox" class="h-4 w-4 accent-brand-harmony" aria-label="Choose all shown" :checked="allTicked" @change="tick(tickable.map(rowKey), ($event.target as HTMLInputElement).checked)" >
          <span>When</span><span>Tool</span><span /><span>Project</span><span>Kind of work</span><span class="text-right">Cost</span><span />
        </div>
        <ul aria-label="My sessions">
          <SessionRow
            v-for="r in s.rows.value"
            :key="rowKey(r)"
            :ref="(el) => (el ? rowRefs.set(rowKey(r), el as InstanceType<typeof SessionRow>) : rowRefs.delete(rowKey(r)))"
            :row="r"
            :max="max"
            :ticked="s.selected.value.has(rowKey(r))"
            :busy="s.busy.value.has(rowKey(r))"
            :unverified="r.source === 'session' && s.unverified.value.has(r.id)"
            :changed="s.kept.value.has(rowKey(r))"
            :projects="s.projects.value"
            :kinds="s.kinds.value"
            @tick="tick([rowKey(r)], $event)"
            @change="change([r], $event)"
            @undo="s.undo([rowKey(r)])"
            @full="emit('full', r)"
            @opened="s.loadUnverified()"
          />
        </ul>
        <div class="mt-3 flex flex-wrap items-center justify-between gap-3 text-[13px] text-carbon-3">
          <span data-testid="sessions-shown">Showing {{ s.rows.value.length }} of {{ s.total.value }}<template v-if="isFiltered(s.filters.value)">, {{ kitAmount(Number(s.totalUsd.value), s.totalAtLeast.value) }}</template></span>
          <button v-if="left > 0" type="button" :class="ACTION" :disabled="s.loading.value" data-testid="show-more" @click="s.more()">Show more</button>
        </div>
      </template>
    </KitCard>
  </div>
</template>
