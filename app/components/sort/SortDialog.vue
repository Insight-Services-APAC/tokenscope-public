<script setup lang="ts">
import { computed, nextTick, onMounted, ref, watch } from 'vue'
import type { MySortResponse } from '#shared/schemas/my-month'
import type { WorklistResponse } from '#shared/schemas/worklist'
import KitDrawer from '../kit/KitDrawer.vue'
import { kindLabel } from '#shared/format/kind-label'
import { kitAmount, kitFloorUsd, kitUsd } from '../kit/format'
import SortGroups from './SortGroups.vue'
import SortSorted from './SortSorted.vue'
import SortProjectExtras from './SortProjectExtras.vue'
import SortWhereIWork from './SortWhereIWork.vue'
import { apiErrorDetail } from '../../composables/useApiError'
import { refreshAlertCounts } from '../../composables/useAlertCounts'
import { useSortMyWork, type SortTab } from '../../composables/useSortMyWork'
import { mergeRows, type SortAxisView, type SortRow } from './sort-rows'
import type { Option } from './sort-changes'

const { tab, close, sorted } = useSortMyWork()

const data = ref<MySortResponse | null>(null)
const error = ref('')
const notice = ref('')
const rows = ref<Record<SortAxisView, SortRow[]>>({ project: [], kind: [], check: [] })

const projects = ref<Option[]>([])
const projectsKnown = ref(false)
const kinds = ref<Option[]>([])
const worklist = ref<WorklistResponse | null>(null)

async function readSort() {
  error.value = ''
  try {
    const res = await $fetch<MySortResponse>('/api/v1/me/sort')
    data.value = res
    rows.value = {
      project: mergeRows(rows.value.project, res.no_project),
      kind: mergeRows(rows.value.kind, res.no_kind),
      check: mergeRows(rows.value.check, res.check),
    }
    if (tab.value === 'first') {
      tab.value = res.no_project.length ? 'project' : res.no_kind.length ? 'kind' : res.check.length ? 'check' : 'sorted'
    }
  } catch (err) {
    error.value = apiErrorDetail(err, 'Could not read my work.')
  }
}

// why(perf): the list behind the repository offer, the Copilot days and what was dismissed is read only for the tab that shows them.
async function readWorklist() {
  worklist.value = await $fetch<WorklistResponse>('/api/v1/me/sessions/untagged').catch(() => worklist.value)
}

onMounted(() => {
  void readSort()
  void $fetch<{ projects: Array<{ id: string; display_name: string }> }>('/api/v1/me/projects')
    .then((r) => {
      projects.value = r.projects.map((p) => ({ value: p.id, label: p.display_name }))
      projectsKnown.value = true
    })
    .catch(() => {})
  void $fetch<{ activity_types: Array<{ label: string }> }>('/api/v1/me/activity-types')
    .then((r) => {
      kinds.value = r.activity_types.map((a) => ({ value: a.label, label: kindLabel(a.label) }))
    })
    .catch(() => {})
})

const view = computed<SortTab | null>(() => (tab.value === 'first' || tab.value === null ? null : tab.value))
watch(view, (v) => {
  if (v === 'project' && !worklist.value) void readWorklist()
}, { immediate: true })

async function changed(outcome: { nothing: string } = { nothing: '' }) {
  notice.value = outcome.nothing ? `Nothing changed. ${outcome.nothing} Here is the list as it is now.` : ''
  sorted()
  void refreshAlertCounts()
  await Promise.all([readSort(), view.value === 'project' ? readWorklist() : Promise.resolve()])
}

const open = (list: SortRow[]) => list.filter((r) => r.done === null && !r.gone)

const TABS: Array<{ key: SortTab; label: string }> = [
  { key: 'project', label: 'No project' },
  { key: 'kind', label: 'No kind of work' },
  { key: 'check', label: 'Check the labels' },
  { key: 'sorted', label: 'Already sorted' },
]
const figure = (key: SortTab): string => {
  if (!data.value) return '…'
  if (key === 'project') return kitAmount(Number(data.value.totals.no_project_usd), data.value.no_project.some((g) => g.at_least))
  if (key === 'kind') return kitAmount(Number(data.value.totals.no_kind_usd), data.value.no_kind.some((g) => g.at_least))
  if (key === 'check') return String(open(rows.value.check).length)
  return String(data.value.totals.sorted)
}

const partKind = computed(() => {
  const t = data.value?.totals
  if (!t || (!t.part_kind_at_least && Number(t.part_kind_usd) < 0.01)) return null
  return Number(t.part_kind_usd) < 0.01 ? 'Some use with no price yet' : `${t.part_kind_at_least ? 'At least another' : 'Another'} ${t.part_kind_at_least ? kitFloorUsd(Number(t.part_kind_usd)) : kitUsd(Number(t.part_kind_usd))}`
})
const LEAD: Record<SortAxisView, string> = {
  project: 'Everything with no project yet, older months too. Choose once for a group, or open a project later. Nothing is blocked while I decide.',
  kind: 'What was the money for? One answer per group is enough.',
  check: 'TokenScope labelled these for me from the branch, the files and the commands. Change any that are wrong.',
}
const EMPTY: Record<SortAxisView, string> = {
  project: 'Nothing left here. Everything has a project.',
  kind: 'Nothing left here. Everything has a kind of work.',
  check: 'Nothing to check.',
}

const tabs = ref<HTMLElement | null>(null)
async function move(event: KeyboardEvent) {
  const step = event.key === 'ArrowRight' ? 1 : event.key === 'ArrowLeft' ? -1 : 0
  if (!step || !view.value) return
  event.preventDefault()
  const at = TABS.findIndex((t) => t.key === view.value)
  const next = TABS[(at + step + TABS.length) % TABS.length]!.key
  tab.value = next
  await nextTick()
  tabs.value?.querySelector<HTMLElement>(`[data-tab="${next}"]`)?.focus()
}
</script>

<template>
  <KitDrawer open wide title="Sort my work" @close="close">
    <div data-testid="sort-dialog">
      <div ref="tabs" role="tablist" aria-label="What to sort" class="grid grid-cols-2 gap-2 sm:grid-cols-4" @keydown="move">
        <button
          v-for="t in TABS"
          :id="`sort-tab-${t.key}`"
          :key="t.key"
          type="button"
          role="tab"
          :data-tab="t.key"
          :aria-selected="view === t.key"
          :aria-controls="view === t.key ? 'sort-panel' : undefined"
          :tabindex="view === t.key || (!view && t.key === 'project') ? 0 : -1"
          class="min-w-0 rounded-xl border px-3 py-2 text-left text-[13px] text-carbon-2"
          :class="view === t.key ? 'border-brand-harmony bg-brand-harmony-sheer' : 'border-rule bg-white'"
          @click="tab = t.key"
        >
          {{ t.label }}
          <b class="block text-lg tabular-nums text-carbon">{{ figure(t.key) }}</b>
        </button>
      </div>
      <p v-if="notice" class="mt-3 text-[14px] text-carbon-2" role="status" data-testid="sort-notice">{{ notice }}</p>
      <p v-if="error" class="mt-3 text-[14px] text-carbon-2" role="alert" data-testid="sort-failed">
        {{ error }} <button type="button" class="font-semibold text-brand-harmony hover:underline" @click="readSort">Try again</button>
      </p>
      <p v-if="!data && !error" class="mt-3 text-carbon-3" role="status">Reading...</p>
      <div v-if="data && view" id="sort-panel" role="tabpanel" :aria-labelledby="`sort-tab-${view}`">
        <template v-if="view !== 'sorted'">
          <p class="my-3 text-[15px]">{{ LEAD[view] }}</p>
          <p v-if="!rows[view].length" class="border-t border-rule py-3 font-semibold text-rag-green" data-testid="sort-empty">{{ view === 'kind' && partKind ? 'No whole session is left to label.' : EMPTY[view] }}</p>
          <SortGroups
            :key="view"
            :view="view"
            :rows="rows[view]"
            :month="data.month"
            :projects="projects"
            :kinds="kinds"
            :repos="worklist?.repo_groups ?? []"
            @changed="changed"
          />
          <p v-if="view === 'kind' && partKind" class="mt-3 border-t border-rule pt-3 text-[13px] text-carbon-2" data-testid="sort-part-kind">
            {{ partKind }} has no label, in sessions where the rest does.
            <NuxtLink to="/usage?show=no-kind#sessions" class="font-semibold text-brand-harmony hover:underline" @click="close">See my sessions</NuxtLink>
          </p>
          <SortProjectExtras v-if="view === 'project'" :worklist="worklist" :projects="projects" :projects-known="projectsKnown" @changed="changed()" />
          <SortWhereIWork :view="view" />
        </template>
        <template v-else>
          <p class="my-3 text-[15px]">Everything with an answer, mine first. Change any of it here.</p>
          <SortSorted :month="data.month" :projects="projects" :kinds="kinds" @changed="changed()" />
        </template>
      </div>
    </div>
  </KitDrawer>
</template>
