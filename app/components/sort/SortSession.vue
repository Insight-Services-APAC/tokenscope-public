<script setup lang="ts">
import { kindLabel } from '#shared/format/kind-label'
import { computed, nextTick, ref } from 'vue'
import type { MySessionRow, SessionChangesBody } from '#shared/schemas/my-month'
import type { WorklistBulkResult } from '#shared/schemas/worklist'
import KitSelect from '../kit/KitSelect.vue'
import { kitAmount } from '../kit/format'
import { apiErrorDetail } from '../../composables/useApiError'
import { LOCKED, NOT_FOR_A_PROJECT, applyChanges, daySpan, kindValue, skippedText, toolWords, undoChanges, withOption, type Option } from './sort-changes'

const props = defineProps<{
  row: MySessionRow
  axes: ReadonlyArray<'project' | 'kind'>
  projects: Option[]
  kinds: Option[]
  dismissable?: boolean
}>()
const emit = defineEmits<{ changed: [] }>()

const root = ref<HTMLElement | null>(null)
const ref_ = computed(() => ({ source: props.row.source, id: props.row.id }))
const initialKind = props.row.kind ? kindValue(props.kinds, props.row.kind.label) : ''
const project = ref(props.row.project?.id ?? '')
const kind = ref(initialKind)

// why(invariant): the server undoes the last change only, so what undo shows is what stood before that change, not the first labels.
let saved = { project: project.value, kind: kind.value }
let before = saved

const projectOptions = computed(() => [
  ...withOption(props.projects, props.row.project ? { value: props.row.project.id, label: props.row.project.name } : null),
  { value: NOT_FOR_A_PROJECT, label: 'Not for a project' },
])
const kindOptions = computed(() => withOption(props.kinds, props.row.kind ? { value: initialKind, label: kindLabel(props.row.kind.label) } : null))

const busy = ref(false)
const done = ref<'changed' | 'dismissed' | null>(null)
const message = ref('')
const failed = ref<(() => Promise<void>) | null>(null)

const title = computed(() => `${daySpan(props.row.first_day, props.row.last_day)}, ${toolWords(props.row.tool)}`)
const CHOSEN_BY = { person: 'me', repo: 'the repo', default: 'my default', assignment: 'an assignment' } as const
// why(invariant): with both boxes on screen the line under the title says who chose the project, not the answers again.
const label = computed(() => {
  if (props.axes.length > 1) return props.row.project_by ? `Project chosen by ${CHOSEN_BY[props.row.project_by]}` : ''
  return [props.row.project?.name ?? 'No project', props.row.kind && kindLabel(props.row.kind.label)].filter(Boolean).join(', ')
})

async function focusOn(selector: string) {
  await nextTick()
  root.value?.querySelector<HTMLElement>(selector)?.focus()
}

async function run(again: () => Promise<void>) {
  if (busy.value) return
  busy.value = true
  message.value = ''
  failed.value = null
  try {
    await again()
  } catch (err) {
    message.value = apiErrorDetail(err, 'That did not work.')
    failed.value = again
  } finally {
    busy.value = false
  }
}

const save = (set: SessionChangesBody['set']) =>
  run(async () => {
    const out = await applyChanges([ref_.value], set)
    if (out.failed) throw new Error(out.failed)
    message.value = skippedText(out.skipped)
    if (out.changed.length) {
      done.value = 'changed'
      before = saved
      saved = { project: 'project_id' in set ? (set.project_id ?? NOT_FOR_A_PROJECT) : saved.project, kind: 'kind' in set ? (set.kind ?? '') : saved.kind }
    }
    emit('changed')
  })

function pickProject(value: string) {
  project.value = value
  if (value) void save({ project_id: value === NOT_FOR_A_PROJECT ? null : value })
}
function pickKind(value: string) {
  kind.value = value
  void save({ kind: value || null })
}

const bulk = (action: 'dismiss' | 'restore') =>
  $fetch<WorklistBulkResult>('/api/v1/me/worklist/bulk', {
    method: 'POST',
    body: {
      action,
      sessions: props.row.source === 'session' ? [props.row.id] : [],
      unaccounted: props.row.source === 'provider-day' ? [props.row.id] : [],
      ...(props.row.source === 'm365-session' ? { m365_sessions: [props.row.id] } : {}),
    },
  })

const dismiss = () =>
  run(async () => {
    await bulk('dismiss')
    done.value = 'dismissed'
    emit('changed')
    await focusOn('[data-undo]')
  })

const undo = () =>
  run(async () => {
    if (done.value === 'dismissed') await bulk('restore')
    else {
      const out = await undoChanges([ref_.value])
      if (out.failed) throw new Error(out.failed)
      if (!out.changed.length) {
        message.value = skippedText(out.skipped, 'undone')
        return
      }
      saved = before
      project.value = saved.project
      kind.value = saved.kind
    }
    done.value = null
    emit('changed')
    await focusOn('select')
  })
</script>

<template>
  <div ref="root" class="border-t border-rule py-2" :data-testid="`sort-session-${row.id}`">
    <div class="flex items-baseline justify-between gap-3">
      <span class="min-w-0">
        <span class="block text-[15px] font-semibold text-carbon">{{ title }}</span>
        <span v-if="label" class="block text-[13px] text-carbon-3">{{ label }}</span>
      </span>
      <span class="shrink-0 font-bold tabular-nums">{{ kitAmount(Number(row.month_usd), row.at_least) }}</span>
    </div>
    <p v-if="row.locked" class="text-[13px] text-carbon-3">{{ LOCKED[row.locked] }}</p>
    <div class="mt-1 flex flex-wrap items-center gap-x-3 gap-y-1">
      <template v-if="done !== 'dismissed'">
        <div v-if="axes.includes('project')" class="min-w-0 flex-1 basis-40">
          <KitSelect
            :model-value="project"
            boxed
            :options="projectOptions"
            :none="row.several_projects ? 'Several projects' : 'No project chosen'"
            :label="`Project for ${title}`"
            :disabled="busy || !!row.locked"
            @update:model-value="pickProject"
          />
        </div>
        <div v-if="axes.includes('kind')" class="min-w-0 flex-1 basis-40">
          <KitSelect
            :model-value="kind"
            boxed
            :options="kindOptions"
            :none="row.several_kinds ? 'Several kinds' : 'No kind of work'"
            :label="`Kind of work for ${title}`"
            :disabled="busy || row.locked === 'archived' || row.locked === 'not-taggable'"
            @update:model-value="pickKind"
          />
        </div>
      </template>
      <button v-if="dismissable && !done && !row.locked" type="button" class="rounded-lg px-1 py-1 text-[13px] font-semibold text-brand-harmony hover:underline" :disabled="busy" :aria-label="`Dismiss ${title}`" data-testid="sort-dismiss" @click="dismiss">Dismiss</button>
      <template v-if="done">
        <span class="text-[13px] font-semibold text-rag-green" role="status">{{ done === 'dismissed' ? 'Dismissed' : 'Changed' }}</span>
        <button type="button" data-undo class="rounded-lg px-1 py-1 text-[13px] font-semibold text-brand-harmony hover:underline" :disabled="busy" @click="undo">Undo</button>
      </template>
    </div>
    <p v-if="message" class="text-[13px] text-carbon-2" role="alert">
      {{ message }}
      <button v-if="failed" type="button" class="font-semibold text-brand-harmony hover:underline" @click="run(failed)">Try again</button>
    </p>
  </div>
</template>
