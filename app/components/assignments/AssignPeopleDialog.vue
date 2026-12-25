<script setup lang="ts">
import { computed, ref, watch } from 'vue'
import UiButton from '../ui/Button.vue'
import AssignmentPeoplePicker, { type PickedPerson } from './AssignmentPeoplePicker.vue'
import AssignmentProjectPicker, { type PickedProject } from './AssignmentProjectPicker.vue'
import { useModalA11y } from '../../composables/useModalA11y'
import { useDebouncedSearch } from '../../composables/useDebouncedSearch'
import { useViewerZone } from '../../composables/useViewerZone'
import { apiErrorDetail, isConfirmedRejection, mutationErrorDetail } from '../../composables/useApiError'
import { fmtInstant, fmtUtcDay } from '../../composables/useFormat'
import { deviceToolName } from '#shared/schemas/device-name'
import { peopleCount } from '#shared/usage/assignment-label'
import { estimateText, splitProblem } from './assignment-copy'
import {
  CONFIRM_EVERY_DAYS,
  SPLIT_MAX_PEOPLE,
  type AssignmentOptions,
  type AssignmentPreview,
  type AssignmentView,
} from '#shared/schemas/usage-assignment'

export interface AssignSaved {
  id: string
  status: string
  changeId?: string | null
}

const props = withDefaults(
  defineProps<{
    open: boolean
    options: AssignmentOptions | null
    editing?: AssignmentView | null
    presetUnitId?: string | null
    presetProject?: { id: string; name: string } | null
  }>(),
  { editing: null, presetUnitId: null, presetProject: null },
)
const emit = defineEmits<{ close: []; saved: [result: AssignSaved] }>()

interface ShareLine {
  key: number
  project: PickedProject | null
  pct: number
}

const unitIds = ref<string[]>([])
const keptUnits = ref<Array<{ id: string; name: string }>>([])
const people = ref<PickedPerson[]>([])
const fromDay = ref('')
const toDay = ref('')
const openEnded = ref(false)
const shares = ref<ShareLine[]>([])
const allTools = ref(true)
const tools = ref<string[]>([])
const activity = ref('')
const note = ref('')
const unitFilter = ref('')
let shareKey = 0

const estimate = ref<AssignmentPreview | null>(null)
const estimateError = ref<string | null>(null)
const saving = ref(false)
const saveError = ref<string | null>(null)
const inTheWay = ref<string[]>([])
const tried = ref(false)

const dialogRef = ref<HTMLElement | null>(null)
const firstRef = ref<HTMLElement | null>(null)
const { timeZone, isLocal } = useViewerZone()

function seed() {
  const a = props.editing
  const offered = new Set((props.options?.units ?? []).map((u) => u.id))
  tried.value = false
  saveError.value = null
  inTheWay.value = []
  estimate.value = null
  estimateError.value = null
  unitFilter.value = ''
  if (a) {
    unitIds.value = a.units.filter((u) => offered.has(u.id)).map((u) => u.id)
    keptUnits.value = a.units.filter((u) => !offered.has(u.id))
    people.value = a.people.map((p) => ({ id: p.id, name: p.name }))
    fromDay.value = a.fromDay
    toDay.value = a.toDay ?? ''
    openEnded.value = a.toDay === null
    shares.value = a.shares.map((s) => ({
      key: ++shareKey,
      project: { id: s.projectId, name: s.projectName, runs: null },
      pct: s.pct,
    }))
    allTools.value = a.tools === null
    tools.value = a.tools ?? []
    activity.value = a.activity ?? ''
    note.value = a.note ?? ''
    return
  }
  unitIds.value = props.presetUnitId && offered.has(props.presetUnitId) ? [props.presetUnitId] : []
  keptUnits.value = []
  people.value = []
  const today = props.options?.today ?? ''
  const monthStart = today ? `${today.slice(0, 8)}01` : ''
  const floor = props.options?.earliestDay ?? ''
  fromDay.value = monthStart && floor && monthStart < floor ? floor : monthStart
  toDay.value = ''
  openEnded.value = false
  shares.value = [
    {
      key: ++shareKey,
      project: props.presetProject ? { id: props.presetProject.id, name: props.presetProject.name, runs: null } : null,
      pct: 100,
    },
  ]
  allTools.value = true
  tools.value = []
  activity.value = ''
  note.value = ''
}

useModalA11y({
  isOpen: () => props.open,
  dialogEl: dialogRef,
  firstField: firstRef,
  onClose: () => emit('close'),
  onOpen: seed,
})
watch(
  () => [props.open, props.options, props.editing] as const,
  ([open]) => {
    if (open) seed()
  },
  { immediate: true },
)

const unitRows = computed(() => {
  const units = props.options?.units ?? []
  const picked = new Set(unitIds.value)
  const rows: Array<{ id: string; name: string; regionCode: string; depth: number; people: number; through: string | null }> = []
  let cover: { depth: number; region: string; name: string } | null = null
  for (const u of units) {
    if (cover && (u.regionCode !== cover.region || u.depth <= cover.depth)) cover = null
    rows.push({ ...u, through: cover ? cover.name : null })
    if (!cover && picked.has(u.id)) cover = { depth: u.depth, region: u.regionCode, name: u.name }
  }
  return rows
})
const manyUnits = computed(() => (props.options?.units.length ?? 0) > 10)
const minDepth = computed(() => Math.min(...(props.options?.units ?? []).map((u) => u.depth), 99))
const severalRegions = computed(() => new Set((props.options?.units ?? []).map((u) => u.regionCode)).size > 1)
const shownUnits = computed(() => {
  const q = unitFilter.value.trim().toLowerCase()
  return q ? unitRows.value.filter((u) => u.name.toLowerCase().includes(q) || unitIds.value.includes(u.id)) : unitRows.value
})
const namedUnits = computed(() => [
  ...unitRows.value.filter((u) => unitIds.value.includes(u.id) && u.through === null).map((u) => u.id),
  ...keptUnits.value.map((u) => u.id),
])
const whoLine = computed(() => {
  const parts = unitRows.value
    .filter((u) => unitIds.value.includes(u.id) && u.through === null)
    .map((u) => `Everyone in ${u.name} · ${peopleCount(u.people)}`)
  for (const u of keptUnits.value) parts.push(`Everyone in ${u.name}`)
  if (people.value.length) parts.push(`${people.value.length} named ${people.value.length === 1 ? 'person' : 'people'}`)
  return parts.join(', ')
})

function toggleUnit(id: string) {
  unitIds.value = unitIds.value.includes(id) ? unitIds.value.filter((u) => u !== id) : [...unitIds.value, id]
}
function addShare() {
  if (shares.value.length >= 5) return
  if (shares.value.length === 1) shares.value[0]!.pct = 50
  shares.value.push({ key: ++shareKey, project: null, pct: shares.value.length === 1 ? 50 : 1 })
}
function removeShare(key: number) {
  shares.value = shares.value.filter((s) => s.key !== key)
  if (shares.value.length === 1) shares.value[0]!.pct = 100
}
function toggleTool(tool: string) {
  tools.value = tools.value.includes(tool) ? tools.value.filter((t) => t !== tool) : [...tools.value, tool]
}

const problems = computed(() => {
  const out: string[] = []
  const floor = props.options?.earliestDay ?? ''
  if (namedUnits.value.length + people.value.length === 0) out.push('Pick a unit, or at least one person.')
  if (!fromDay.value) out.push('Pick the first day.')
  else if (floor && fromDay.value < floor) out.push(`The first day cannot be before ${fmtUtcDay(floor, { year: true })}: usage is not kept further back.`)
  if (!openEnded.value && !toDay.value) out.push('Pick the last day, or choose no end date.')
  else if (!openEnded.value && fromDay.value && toDay.value < fromDay.value) out.push('The last day is before the first.')
  const split = splitProblem(shares.value.map((s) => ({ projectId: s.project?.id ?? null, pct: Number(s.pct) })))
  if (split) out.push(shares.value.length === 1 ? 'Pick the project it counts towards.' : split)
  if (!allTools.value && tools.value.length === 0) out.push('Pick at least one tool, or choose all tools.')
  return out
})

const body = computed(() => {
  if (problems.value.length > 0) return null
  return {
    shares: shares.value.map((s) => ({ projectId: s.project!.id, pct: Number(s.pct) })),
    people: people.value.map((p) => p.id),
    units: namedUnits.value,
    fromDay: fromDay.value,
    toDay: openEnded.value ? null : toDay.value,
    tools: allTools.value ? null : [...tools.value].sort(),
    activity: activity.value.trim() || null,
    note: note.value.trim() || null,
  }
})
const ESTIMATE_FAILED = 'The estimate could not be worked out. You can still save.'
const estimateKey = computed(() => {
  const b = body.value
  if (!b) return null
  return JSON.stringify({ shares: b.shares, people: b.people, units: b.units, fromDay: b.fromDay, toDay: b.toDay, tools: b.tools })
})

const { run: runEstimate, cancel: cancelEstimate, pending: estimating } = useDebouncedSearch<AssignmentPreview>({
  delayMs: 450,
  search: (key) =>
    $fetch<AssignmentPreview>('/api/v1/assignments/preview', {
      method: 'POST',
      body: { ...JSON.parse(key), ...(props.editing ? { assignmentId: props.editing.id } : {}) },
    }),
  apply: (p) => {
    estimate.value = p
    estimateError.value = null
  },
  onError: (e: unknown) => {
    estimate.value = null
    estimateError.value = mutationErrorDetail(e, ESTIMATE_FAILED, ESTIMATE_FAILED)
  },
})
watch(
  [estimateKey, () => props.open],
  ([key, open]) => {
    if (!open || key === null) {
      cancelEstimate()
      estimate.value = null
      estimateError.value = null
      return
    }
    runEstimate(key)
  },
  { immediate: true },
)

const projectNames = computed(
  () => new Map(shares.value.flatMap((s) => (s.project ? [[s.project.id, s.project.name] as const] : []))),
)
const estimateWords = computed(() => {
  const p = estimate.value
  if (!p || !body.value) return null
  return estimateText(p, {
    names: projectNames.value,
    fromDay: body.value.fromDay,
    toDay: body.value.toDay,
    today: props.options?.today ?? body.value.fromDay,
    asOfText: `${fmtInstant(p.asOf, timeZone.value)}${isLocal.value ? '' : ' UTC'}`,
  })
})
const splitTooLarge = computed(
  () => shares.value.length > 1 && (estimate.value?.coveredCount ?? 0) > SPLIT_MAX_PEOPLE,
)

async function save() {
  tried.value = true
  saveError.value = null
  inTheWay.value = []
  const b = body.value
  if (!b || saving.value) return
  saving.value = true
  try {
    const a = props.editing
    const result = a
      ? await $fetch<AssignSaved>(`/api/v1/assignments/${encodeURIComponent(a.id)}`, { method: 'PUT', body: { ...b, version: a.version } })
      : await $fetch<AssignSaved>('/api/v1/assignments', { method: 'POST', body: b })
    emit('saved', result)
  } catch (e: unknown) {
    const way = (e as { data?: { data?: { inTheWay?: unknown } } } | null)?.data?.data?.inTheWay
    inTheWay.value = Array.isArray(way) ? way.filter((x): x is string => typeof x === 'string') : []
    saveError.value = isConfirmedRejection(e)
      ? apiErrorDetail(e, 'The assignment was not saved.')
      : 'The save did not finish, so it may or may not have been made. Close this and check the list before trying again.'
  } finally {
    saving.value = false
  }
}
</script>

<template>
  <div
    v-if="open"
    class="fixed inset-0 z-50 flex items-center justify-center bg-carbon/40 p-4"
    data-testid="assign-overlay"
    @click.self="emit('close')"
  >
    <div
      ref="dialogRef"
      class="w-full max-w-2xl bg-white rounded-xl shadow-xl max-h-[90vh] overflow-y-auto"
      role="dialog"
      aria-modal="true"
      aria-labelledby="assign-title"
      data-testid="assign-dialog"
    >
      <div class="px-6 py-4 border-b border-calm-2">
        <p class="text-xs font-bold uppercase tracking-[1.4px] text-brand-harmony">Assignments</p>
        <h2 id="assign-title" class="text-lg font-bold text-carbon mt-0.5">
          {{ editing ? 'Change this assignment' : 'Put people on a budget' }}
        </h2>
        <p class="text-[13px] text-carbon-2 mt-1">
          Their usage counts towards the project for the period, unless they say otherwise: a person's own tag
          or default always comes first. It gives nobody access to the project.
        </p>
      </div>

      <form class="px-6 py-4 space-y-5" novalidate @submit.prevent="save">
        <fieldset data-testid="assign-who">
          <legend class="text-sm font-bold text-carbon">Who</legend>
          <template v-if="options?.orgTree && options.units.length">
            <p class="text-[12px] text-carbon-2 mt-1" data-testid="assign-unit-rule">
              A unit means the people in it when the assignment is saved, each from the assignment's start,
              plus anyone who joins later, from the day they join. Someone who leaves stops counting the day
              they leave. Sub-units are included.
            </p>
            <input
              v-if="manyUnits"
              v-model="unitFilter"
              type="search"
              placeholder="Filter units"
              aria-label="Filter units"
              class="mt-2 w-full px-3 py-1.5 text-sm border border-calm-2 rounded-md focus:border-brand-harmony"
              data-testid="assign-unit-filter"
            >
            <ul class="mt-2 border border-calm-2 rounded-md max-h-48 overflow-y-auto divide-y divide-calm-2" data-testid="assign-units">
              <li
                v-for="(u, i) in shownUnits"
                :key="u.id"
                class="flex items-center gap-2 px-3 py-1.5"
                :style="{ paddingLeft: `${12 + (u.depth - minDepth) * 16}px` }"
              >
                <input
                  :id="`assign-unit-${u.id}`"
                  :ref="(el) => { if (i === 0) firstRef = el as HTMLElement | null }"
                  type="checkbox"
                  class="accent-[var(--brand-harmony)]"
                  :checked="unitIds.includes(u.id) || u.through !== null"
                  :disabled="u.through !== null"
                  :data-testid="`assign-unit-${u.id}`"
                  @change="toggleUnit(u.id)"
                >
                <label :for="`assign-unit-${u.id}`" class="text-sm text-carbon flex-1 min-w-0 truncate">
                  {{ u.name }}
                  <span v-if="severalRegions" class="text-[11px] text-carbon-3"> · {{ u.regionCode }}</span>
                  <span v-if="u.through" class="text-[11px] text-carbon-3"> · included through {{ u.through }}</span>
                </label>
                <span class="text-[12px] text-carbon-3 tabular-nums whitespace-nowrap">{{ peopleCount(u.people) }}</span>
              </li>
              <li v-if="!shownUnits.length" class="px-3 py-2 text-[12px] text-carbon-3">No unit matches that.</li>
            </ul>
            <p v-if="options.unitsMore" class="mt-1 text-[12px] text-carbon-2" data-testid="assign-units-more">
              Only the first {{ options.units.length.toLocaleString('en-US') }} units are listed. For a unit that is
              not here, name its people below.
            </p>
          </template>
          <p v-else-if="options && !options.orgTree" class="text-[12px] text-carbon-2 mt-1" data-testid="assign-no-tree">
            This deployment has no org tree, so there are no units to pick: name the people.
          </p>
          <ul v-if="keptUnits.length" class="mt-2 text-[12px] text-carbon-2" data-testid="assign-kept-units">
            <li v-for="u in keptUnits" :key="u.id">
              Everyone in {{ u.name }} stays on it (it is outside what you can pick, and is kept as it is).
            </li>
          </ul>
          <p class="text-[13px] font-bold text-carbon mt-3">Or pick people</p>
          <p class="text-[12px] text-carbon-2 mb-1.5">A named person comes before their unit's assignment.</p>
          <AssignmentPeoplePicker v-model="people" />
          <p v-if="whoLine" class="text-[13px] text-carbon mt-2" data-testid="assign-who-line">{{ whoLine }}</p>
        </fieldset>

        <fieldset data-testid="assign-period">
          <legend class="text-sm font-bold text-carbon">From and to</legend>
          <div class="mt-1.5 flex flex-wrap items-end gap-3">
            <div>
              <label for="assign-from" class="block text-[12px] text-carbon-2">First day</label>
              <input
                id="assign-from"
                v-model="fromDay"
                type="date"
                :min="options?.earliestDay"
                class="px-3 py-1.5 text-sm border border-calm-2 rounded-md focus:border-brand-harmony"
                data-testid="assign-from"
              >
            </div>
            <div>
              <label for="assign-to" class="block text-[12px] text-carbon-2">Last day</label>
              <input
                id="assign-to"
                v-model="toDay"
                type="date"
                :min="fromDay || options?.earliestDay"
                :disabled="openEnded"
                class="px-3 py-1.5 text-sm border border-calm-2 rounded-md focus:border-brand-harmony disabled:bg-calm-1 disabled:text-carbon-3"
                data-testid="assign-to"
              >
            </div>
            <label class="inline-flex items-center gap-2 text-sm text-carbon pb-1.5">
              <input v-model="openEnded" type="checkbox" class="accent-[var(--brand-harmony)]" data-testid="assign-open-ended">
              No end date
            </label>
          </div>
          <p class="text-[12px] text-carbon-2 mt-1.5">
            Days are UTC days, as the providers report them.
            <template v-if="options?.earliestDay">
              The first day can go back to {{ fmtUtcDay(options.earliestDay, { year: true }) }}.
            </template>
            <template v-if="openEnded">
              With no end date you are asked every {{ CONFIRM_EVERY_DAYS }} days whether it is still right.
            </template>
          </p>
        </fieldset>

        <fieldset data-testid="assign-towards">
          <legend class="text-sm font-bold text-carbon">Counts towards</legend>
          <div v-for="(s, i) in shares" :key="s.key" class="mt-1.5 flex items-start gap-2" :data-testid="`assign-share-${i}`">
            <div class="flex-1 min-w-0">
              <AssignmentProjectPicker
                v-model="s.project"
                :testid="`assign-project-${i}`"
                :exclude="shares.filter((o) => o.key !== s.key && o.project).map((o) => o.project!.id)"
              />
            </div>
            <template v-if="shares.length > 1">
              <label class="sr-only" :for="`assign-pct-${i}`">Share in percent</label>
              <input
                :id="`assign-pct-${i}`"
                v-model.number="s.pct"
                type="number"
                min="1"
                max="100"
                step="1"
                class="w-20 px-2 py-2 text-sm text-right border border-calm-2 rounded-md focus:border-brand-harmony tabular-nums"
                :data-testid="`assign-pct-${i}`"
              >
              <span class="text-sm text-carbon-2 pt-2">%</span>
              <UiButton kind="ghost" size="sm" :data-testid="`assign-share-remove-${i}`" @click="removeShare(s.key)">Remove</UiButton>
            </template>
          </div>
          <div class="mt-2 flex items-center gap-3">
            <UiButton v-if="shares.length < 5" kind="ghost" size="sm" data-testid="assign-share-add" @click="addShare">
              Split with another project
            </UiButton>
            <span v-if="shares.length > 1" class="text-[12px] text-carbon-2">
              Two to five projects, whole percents adding to 100. Nothing counts until every project has accepted.
              A split covers at most {{ SPLIT_MAX_PEOPLE }} people.
            </span>
          </div>
          <p v-if="splitTooLarge" class="text-[12px] text-rag-red mt-1" data-testid="assign-split-too-large">
            This split would cover {{ peopleCount(estimate?.coveredCount ?? 0) }}. Above {{ SPLIT_MAX_PEOPLE }}, only an
            Admin can save it.
          </p>
        </fieldset>

        <fieldset data-testid="assign-tools">
          <legend class="text-sm font-bold text-carbon">Tools and kind of work</legend>
          <label class="mt-1.5 flex items-center gap-2 text-sm text-carbon">
            <input v-model="allTools" type="checkbox" class="accent-[var(--brand-harmony)]" data-testid="assign-all-tools">
            All tools, including ones connected later
          </label>
          <ul v-if="!allTools" class="mt-1.5 flex flex-wrap gap-x-4 gap-y-1" data-testid="assign-tool-list">
            <li v-for="t in options?.tools ?? []" :key="t">
              <label class="inline-flex items-center gap-1.5 text-sm text-carbon">
                <input
                  type="checkbox"
                  class="accent-[var(--brand-harmony)]"
                  :checked="tools.includes(t)"
                  :data-testid="`assign-tool-${t}`"
                  @change="toggleTool(t)"
                >
                {{ deviceToolName(t) }}
              </label>
            </li>
          </ul>
          <label for="assign-activity" class="block text-[12px] text-carbon-2 mt-3">
            Kind of work (optional): used only where a person's usage has none of its own
          </label>
          <input
            id="assign-activity"
            v-model="activity"
            type="text"
            maxlength="64"
            class="mt-0.5 w-full sm:w-72 px-3 py-1.5 text-sm border border-calm-2 rounded-md focus:border-brand-harmony"
            data-testid="assign-activity"
          >
          <label for="assign-note" class="block text-[12px] text-carbon-2 mt-3">
            Note (optional): shown to the people it covers and to whoever must accept it
          </label>
          <textarea
            id="assign-note"
            v-model="note"
            maxlength="500"
            rows="2"
            class="mt-0.5 w-full px-3 py-1.5 text-sm border border-calm-2 rounded-md focus:border-brand-harmony"
            data-testid="assign-note"
          />
        </fieldset>

        <section class="rounded-lg bg-brand-harmony-sheer/50 px-4 py-3" aria-live="polite" data-testid="assign-estimate">
          <p class="text-xs font-bold uppercase tracking-[1.2px] text-carbon-2">What this would do</p>
          <p v-if="!body" class="text-[13px] text-carbon-2 mt-1" data-testid="assign-estimate-empty">
            The estimate appears once who, the days and the project are set.
          </p>
          <p v-else-if="estimating && !estimateWords" class="text-[13px] text-carbon-2 mt-1">Working out the estimate…</p>
          <p v-else-if="estimateError" class="text-[13px] text-rag-red mt-1" data-testid="assign-estimate-error">{{ estimateError }}</p>
          <template v-else-if="estimateWords">
            <p class="text-[14px] text-carbon mt-1" :class="{ 'opacity-60': estimating }" data-testid="assign-estimate-headline">
              {{ estimateWords.headline }}
            </p>
            <ul v-if="estimateWords.lines.length" class="mt-1.5 space-y-1">
              <li
                v-for="l in estimateWords.lines"
                :key="l.key"
                class="text-[13px]"
                :class="l.warn ? 'text-carbon font-bold' : 'text-carbon-2'"
                :data-testid="`assign-estimate-${l.key.split(':')[0]}`"
              >
                {{ l.text }}
              </li>
            </ul>
            <p class="text-[11px] text-carbon-3 mt-1.5">
              An estimate from the usage counted so far. The amount actually applied is recorded when it is saved.
            </p>
          </template>
        </section>

        <ul v-if="tried && problems.length" class="text-[13px] text-rag-red space-y-0.5" role="alert" data-testid="assign-problems">
          <li v-for="p in problems" :key="p">{{ p }}</li>
        </ul>
        <div v-if="saveError" class="text-[13px] text-rag-red" role="alert" data-testid="assign-save-error">
          <p>{{ saveError }}</p>
          <ul v-if="inTheWay.length" class="mt-1 space-y-0.5">
            <li v-for="(id, i) in inTheWay" :key="id">
              <NuxtLink :to="`/assignments?id=${id}`" class="underline" :data-testid="`assign-in-the-way-${i}`">
                Open the assignment that is in the way{{ inTheWay.length > 1 ? ` (${i + 1})` : '' }}
              </NuxtLink>
            </li>
          </ul>
        </div>

        <div class="flex justify-end gap-2 pt-1">
          <UiButton kind="ghost" data-testid="assign-cancel" @click="emit('close')">Cancel</UiButton>
          <UiButton kind="primary" type="submit" :disabled="saving" data-testid="assign-save">
            {{ saving ? 'Saving…' : editing ? 'Save the change' : estimate?.needsAcceptance.length ? 'Ask to assign' : 'Assign' }}
          </UiButton>
        </div>
      </form>
    </div>
  </div>
</template>
