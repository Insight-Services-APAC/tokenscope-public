<script setup lang="ts">
import { computed, ref, watch } from 'vue'
import UiButton from '../ui/Button.vue'
import UiAuxFetchError from '../ui/AuxFetchError.vue'
import AdminConfirmActionDialog from '../admin/ConfirmActionDialog.vue'
import { apiErrorDetail } from '../../composables/useApiError'
import { useMyAssignmentsRead } from '../../composables/useMyAssignments'
import {
  OWN_TAG_WINS,
  UNTAGGED_GOES,
  choicesForTool,
  coverageNotes,
  coverageSentence,
  defaultEndedNote,
  defaultSentence,
  defaultToolWords,
  draftProblem,
  draftShares,
  leaveConsequences,
  type DraftShare,
  type MyAssignmentsResponse,
  type MyCoverageItem,
  type MyDefault,
  type MyDefaultsResponse,
} from './assignment-notice-copy'

const props = defineProps<{
  withDefault?: boolean
  tools?: readonly string[]
}>()

const emit = defineEmits<{ changed: [] }>()

const coverage = useMyAssignmentsRead<MyAssignmentsResponse>('/api/v1/me/assignments')
const defaults = props.withDefault
  ? useMyAssignmentsRead<MyDefaultsResponse>('/api/v1/me/default-project')
  : {
      data: ref<MyDefaultsResponse | null>(null),
      error: ref<unknown>(null),
      refresh: async () => {},
      absent: computed(() => false),
      ready: computed(() => false),
      failed: computed(() => false),
    }

const busy = ref(false)
const message = ref<string | null>(null)
const failure = ref<string | null>(null)

const assignments = computed(() => coverage.data.value?.assignments ?? [])
const earliestDay = computed(() => coverage.data.value?.earliestDay ?? null)
const myDefaults = computed(() => defaults.data.value?.defaults ?? [])
const choices = computed(() => defaults.data.value?.choices ?? [])

const absent = computed(() => coverage.absent.value || defaults.absent.value)
const showsDefault = computed(() => !!props.withDefault && (defaults.ready.value || defaults.failed.value))
const visible = computed(
  () => !absent.value && (assignments.value.length > 0 || coverage.failed.value || showsDefault.value || !!message.value || !!failure.value),
)

// why(invariant): only someone with no assignment and no default reads this; anyone else already sees where their usage counts in the lines below.
const untaggedLead = computed(
  () => showsDefault.value && coverage.ready.value && defaults.ready.value && !assignments.value.length && !myDefaults.value.length,
)

const leaving = ref<MyCoverageItem | null>(null)

async function leave() {
  const a = leaving.value
  leaving.value = null
  if (!a || busy.value) return
  busy.value = true
  message.value = null
  failure.value = null
  try {
    await $fetch(`/api/v1/assignments/${a.id}/leave`, { method: 'POST' })
    message.value = `You left the assignment ${a.by} made. Your usage no longer counts through it, except usage on a budget that has ended and days too old to change.`
    await Promise.all([coverage.refresh(), defaults.refresh()])
    emit('changed')
  } catch (e) {
    failure.value = `You have not left the assignment. ${apiErrorDetail(e, 'The request failed.')}`
  } finally {
    busy.value = false
  }
}

const editingTool = ref<string | null>(null)
const pickingTool = ref(false)
const draft = ref<DraftShare[]>([])

const toolOptions = computed(() => {
  const known = new Set<string>(props.tools ?? [])
  for (const c of choices.value) for (const t of c.tools ?? []) known.add(t)
  for (const d of myDefaults.value) known.delete(d.tool)
  known.delete('*')
  return [...known].sort()
})
const hasAllToolsDefault = computed(() => myDefaults.value.some((d) => d.tool === '*'))
const editorChoices = computed(() => (editingTool.value === null ? [] : choicesForTool(choices.value, editingTool.value)))
const problem = computed(() => draftProblem(draft.value))
const canAddShare = computed(() => draft.value.length < Math.min(5, editorChoices.value.length))

function openEditor(tool: string, current: MyDefault | null, pick = false) {
  editingTool.value = tool
  pickingTool.value = pick
  message.value = null
  failure.value = null
  const kept = (current?.shares ?? []).filter((s) => !s.projectEnded)
  draft.value = kept.length > 0 ? kept.map((s) => ({ projectId: s.projectId, pct: s.pct })) : [{ projectId: '', pct: 100 }]
}

watch(editingTool, () => {
  const allowed = new Set(editorChoices.value.map((c) => c.projectId))
  for (const row of draft.value) if (row.projectId && !allowed.has(row.projectId)) row.projectId = ''
})

function closeEditor() {
  editingTool.value = null
  pickingTool.value = false
  draft.value = []
}

function addShare() {
  if (!canAddShare.value) return
  if (draft.value.length === 1) draft.value[0]!.pct = 50
  draft.value.push({ projectId: '', pct: draft.value.length === 1 ? 50 : null })
}

function removeShare(i: number) {
  draft.value.splice(i, 1)
  if (draft.value.length === 1) draft.value[0]!.pct = 100
}

async function putDefault(tool: string, shares: Array<{ projectId: string; pct: number }> | null, done: string) {
  if (busy.value) return
  busy.value = true
  message.value = null
  failure.value = null
  try {
    await $fetch('/api/v1/me/default-project', { method: 'PUT', body: { shares, tool } })
    message.value = done
    closeEditor()
    await defaults.refresh()
    emit('changed')
  } catch (e) {
    failure.value = `Your default project was not changed. ${apiErrorDetail(e, 'The request failed.')}`
  } finally {
    busy.value = false
  }
}

function saveDefault() {
  if (editingTool.value === null || problem.value) return
  void putDefault(
    editingTool.value,
    draftShares(draft.value),
    'Default project saved. It places the usage you do not tag yourself from today, never earlier days.',
  )
}

function clearDefault(d: MyDefault) {
  void putDefault(
    d.tool,
    null,
    `Default project cleared for ${defaultToolWords(d.tool).toLowerCase()}. From today it places nothing; earlier days stay as they were.`,
  )
}
</script>

<template>
  <section
    v-if="visible"
    class="rounded-xl border border-calm-2 bg-white px-5 py-4 text-sm text-carbon"
    aria-label="Where your usage counts"
    data-testid="assignment-notice"
  >
    <UiAuxFetchError
      :error="coverage.failed.value ? coverage.error.value : null"
      label="the assignments that cover you"
      testid="assignment-notice-error"
      @retry="coverage.refresh()"
    />

    <ul v-if="assignments.length" class="space-y-3" data-testid="assignment-notice-list">
      <li v-for="a in assignments" :key="a.id" :data-testid="`assignment-notice-item-${a.id}`">
        <p class="font-semibold">{{ coverageSentence(a) }}</p>
        <p v-for="note in coverageNotes(a)" :key="note" class="mt-0.5 text-[12px] text-carbon-2">{{ note }}</p>
        <UiButton
          kind="ghost"
          size="sm"
          class="mt-1"
          :disabled="busy"
          :data-testid="`assignment-leave-${a.id}`"
          @click="leaving = a"
        >Leave this assignment</UiButton>
      </li>
    </ul>
    <p v-if="assignments.length" class="mt-2 text-[12px] text-carbon-2" data-testid="assignment-notice-own">{{ OWN_TAG_WINS }}</p>
    <div v-else-if="untaggedLead" data-testid="assignment-notice-none">
      <h3 class="text-[11px] font-bold uppercase tracking-[1.2px] text-carbon-3">Where your untagged usage goes</h3>
      <p class="mt-1 font-semibold">{{ UNTAGGED_GOES }}</p>
    </div>

    <div
      v-if="showsDefault"
      class="mt-3 border-t border-calm-2 pt-3"
      data-testid="default-project"
    >
      <h3 class="text-[11px] font-bold uppercase tracking-[1.2px] text-carbon-3">Your default project</h3>
      <UiAuxFetchError
        :error="defaults.failed.value ? defaults.error.value : null"
        label="your default project"
        testid="default-project-error"
        @retry="defaults.refresh()"
      />
      <template v-if="defaults.ready.value">
        <p v-if="!myDefaults.length && !untaggedLead" class="mt-1 text-carbon-2" data-testid="default-project-none">
          You have no default project. Usage you do not tag yourself counts where an assignment puts it; otherwise it is not broken down.
        </p>
        <ul v-else class="mt-1 space-y-2" data-testid="default-project-list">
          <li v-for="d in myDefaults" :key="d.tool" :data-testid="`default-project-item-${d.tool}`">
            <p>
              <span class="text-carbon-2">{{ defaultToolWords(d.tool) }}:</span>{{ ' ' }}<span class="font-semibold">{{ defaultSentence(d) }}</span>
            </p>
            <p v-if="defaultEndedNote(d)" class="mt-0.5 text-[12px] text-carbon-2" :data-testid="`default-project-ended-${d.tool}`">{{ defaultEndedNote(d) }}</p>
            <div v-if="editingTool === null" class="mt-1 flex flex-wrap gap-1">
              <UiButton kind="ghost" size="sm" :disabled="busy || !choicesForTool(choices, d.tool).length" :data-testid="`default-project-change-${d.tool}`" @click="openEditor(d.tool, d)">Change</UiButton>
              <UiButton kind="ghost" size="sm" :disabled="busy" :data-testid="`default-project-clear-${d.tool}`" @click="clearDefault(d)">Clear</UiButton>
            </div>
          </li>
        </ul>

        <p v-if="!choices.length" class="mt-1 text-[12px] text-carbon-2" data-testid="default-project-no-choices">
          You are not on a project that is still running, so there is none to choose.
        </p>
        <div v-else-if="editingTool === null" class="mt-2 flex flex-wrap gap-1">
          <UiButton
            v-if="!hasAllToolsDefault"
            kind="secondary"
            size="sm"
            :disabled="busy"
            data-testid="default-project-set"
            @click="openEditor('*', null)"
          >Set a default project</UiButton>
          <UiButton
            v-if="toolOptions.length"
            kind="ghost"
            size="sm"
            :disabled="busy"
            data-testid="default-project-set-tool"
            @click="openEditor(toolOptions[0]!, null, true)"
          >Set one for a single tool</UiButton>
        </div>

        <form
          v-if="editingTool !== null"
          class="mt-3 space-y-2 rounded-lg border border-calm-2 bg-calm/20 px-4 py-3"
          data-testid="default-project-editor"
          @submit.prevent="saveDefault"
        >
          <div v-if="pickingTool">
            <label for="default-project-tool" class="block text-[11px] font-bold uppercase tracking-wide text-carbon-3">Tool</label>
            <select
              id="default-project-tool"
              v-model="editingTool"
              class="mt-1 rounded border border-calm-2 bg-white px-2 py-1 text-sm"
              data-testid="default-project-tool"
            >
              <option v-for="t in toolOptions" :key="t" :value="t">{{ defaultToolWords(t) }}</option>
            </select>
          </div>
          <p v-else class="text-[12px] text-carbon-2">For: {{ defaultToolWords(editingTool) }}</p>

          <div v-for="(row, i) in draft" :key="i" class="flex flex-wrap items-end gap-2" :data-testid="`default-project-row-${i}`">
            <div>
              <label :for="`default-project-pick-${i}`" class="block text-[11px] font-bold uppercase tracking-wide text-carbon-3">Project{{ draft.length > 1 ? ` ${i + 1}` : '' }}</label>
              <select
                :id="`default-project-pick-${i}`"
                v-model="row.projectId"
                class="mt-1 max-w-[20rem] rounded border border-calm-2 bg-white px-2 py-1 text-sm"
                :data-testid="`default-project-pick-${i}`"
              >
                <option value="" disabled>Choose a project</option>
                <option v-for="c in editorChoices" :key="c.projectId" :value="c.projectId">{{ c.projectName }}</option>
              </select>
            </div>
            <div v-if="draft.length > 1">
              <label :for="`default-project-pct-${i}`" class="block text-[11px] font-bold uppercase tracking-wide text-carbon-3">Percent</label>
              <input
                :id="`default-project-pct-${i}`"
                v-model.number="row.pct"
                type="number"
                min="1"
                max="99"
                step="1"
                inputmode="numeric"
                class="mt-1 w-20 rounded border border-calm-2 bg-white px-2 py-1 text-sm"
                :data-testid="`default-project-pct-${i}`"
              >
            </div>
            <UiButton v-if="draft.length > 1" kind="ghost" size="sm" :data-testid="`default-project-remove-${i}`" @click="removeShare(i)">Remove</UiButton>
          </div>
          <UiButton v-if="canAddShare" kind="ghost" size="sm" data-testid="default-project-add" @click="addShare">Split with another project</UiButton>

          <p v-if="problem && draft.some((r) => r.projectId)" class="text-[12px] text-carbon-2" data-testid="default-project-problem">{{ problem }}</p>
          <div class="flex flex-wrap gap-2 pt-1">
            <UiButton kind="primary" size="sm" type="submit" :disabled="busy || !!problem" data-testid="default-project-save">Save default</UiButton>
            <UiButton kind="ghost" size="sm" :disabled="busy" data-testid="default-project-cancel" @click="closeEditor">Cancel</UiButton>
          </div>
        </form>

        <p class="mt-2 text-[12px] text-carbon-2" data-testid="default-project-rule">
          A default applies from the day you save it, never to earlier days, and only on days you may use the project. It comes before an assignment. {{ OWN_TAG_WINS }}
        </p>
      </template>
    </div>

    <p v-if="message" class="mt-2 text-[12px] font-semibold text-carbon" role="status" data-testid="assignment-notice-message">{{ message }}</p>
    <p v-if="failure" class="mt-2 text-[12px] font-semibold text-brand-hunger" role="alert" data-testid="assignment-notice-failure">{{ failure }}</p>

    <AdminConfirmActionDialog
      :open="leaving !== null"
      eyebrow="Your usage"
      title="Leave this assignment?"
      confirm-label="Leave this assignment"
      testid="assignment-leave"
      @cancel="leaving = null"
      @confirm="leave"
    >
      <template v-if="leaving">
        <p class="font-semibold">{{ coverageSentence(leaving) }}</p>
        <p v-for="line in leaveConsequences(leaving, earliestDay)" :key="line">{{ line }}</p>
      </template>
    </AdminConfirmActionDialog>
  </section>
</template>
