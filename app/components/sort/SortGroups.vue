<script setup lang="ts">
import { kindLabel } from '#shared/format/kind-label'
import { nextTick, ref } from 'vue'
import type { RepoGroupBindResult } from '#shared/projects/repo-group'
import type { SessionChangesBody } from '#shared/schemas/my-month'
import type { WorklistRepoGroup } from '#shared/schemas/worklist'
import KitSelect from '../kit/KitSelect.vue'
import { kitAmount } from '../kit/format'
import SortInside from './SortInside.vue'
import { apiErrorDetail } from '../../composables/useApiError'
import { NOT_FOR_A_PROJECT, applyChanges, count, itemNoun, kindValue, refKey, skippedText, undoChanges, withOption, type Option } from './sort-changes'
import type { SortRow, SortAxisView } from './sort-rows'

const props = defineProps<{
  view: SortAxisView
  rows: SortRow[]
  month: string
  projects: Option[]
  kinds: Option[]
  repos: WorklistRepoGroup[]
}>()
const emit = defineEmits<{ changed: [outcome: { nothing: string }] }>()

const root = ref<HTMLElement | null>(null)

function base(row: SortRow): Option[] {
  const s = row.group.suggested
  if (props.view === 'project') {
    const extra = s?.project_id && s.project_name ? { value: s.project_id, label: s.project_name } : null
    return [...withOption(props.projects, extra), { value: NOT_FOR_A_PROJECT, label: 'Not for a project' }]
  }
  return withOption(props.kinds, s?.kind ? { value: kindValue(props.kinds, s.kind.label), label: kindLabel(s.kind.label) } : null)
}

function suggestion(row: SortRow): string {
  const s = row.group.suggested
  if (props.view === 'project') return s?.project_id ?? ''
  return s?.kind ? kindValue(props.kinds, s.kind.label) : ''
}
const choiceOf = (row: SortRow): string => row.choice ?? suggestion(row)

// why(invariant): a group is a repository's only when every item in it is one of that repository's sessions; only then does naming a project also set where new work goes.
function repoOf(row: SortRow): WorklistRepoGroup | null {
  if (props.view !== 'project' || row.group.items.length === 0 || !row.group.items.every((i) => i.source === 'session')) return null
  return props.repos.find((g) => row.group.items.every((i) => g.session_ids.includes(i.id))) ?? null
}
// why(invariant): a binding places only members' work, and one held by a project the person is not on is left alone.
function bindable(row: SortRow): WorklistRepoGroup | null {
  const repo = repoOf(row)
  const member = new Set(props.projects.map((p) => p.value))
  const held = repo?.suggested_project
  return repo && member.has(choiceOf(row)) && !(held && !member.has(held.id)) ? repo : null
}

const action = (row: SortRow): string => {
  if (props.view !== 'check') return 'Use it'
  return choiceOf(row) === suggestion(row) ? "Yes, that's right" : 'Change it'
}

function setFor(row: SortRow): SessionChangesBody['set'] {
  const value = choiceOf(row)
  if (props.view === 'project') return { project_id: value === NOT_FOR_A_PROJECT ? null : value }
  if (props.view === 'kind') return { kind: value }
  return value === suggestion(row) ? { checked: true } : { kind: value, checked: true }
}

const chosenLabel = (row: SortRow): string => {
  const value = choiceOf(row)
  const label = base(row).find((o) => o.value === value)?.label ?? value
  if (props.view === 'check') return value === suggestion(row) ? `Right: ${label}` : label
  return props.view === 'project' && value !== NOT_FOR_A_PROJECT ? `On ${label}` : label
}

async function focusIn(row: SortRow, selector: string) {
  await nextTick()
  const el = [...(root.value?.querySelectorAll<HTMLElement>('[data-row]') ?? [])].find((e) => e.dataset.row === row.key)
  el?.querySelector<HTMLElement>(selector)?.focus()
}

async function apply(row: SortRow) {
  if (row.busy || !choiceOf(row)) return
  row.busy = true
  row.error = ''
  row.note = ''
  const items = row.group.items
  const set = setFor(row)
  const repo = bindable(row)
  const label = chosenLabel(row)
  const out = await applyChanges(items, set, {
    onlyUnset: true,
    onProgress: (done, of) => {
      row.progress = `${done} of ${of}`
    },
  })
  row.progress = ''
  row.changed = [...row.changed, ...out.changed]
  row.note = skippedText(out.skipped)
  if (out.failed) {
    row.error = `${out.failed} ${out.changed.length} of ${items.length} changed. Try again for the rest.`
  } else if (out.changed.length) {
    row.done = label
    if (repo) await bind(row, repo)
  }
  row.busy = false
  emit('changed', { nothing: !out.failed && !out.changed.length && out.skipped.length ? row.note : '' })
  await focusIn(row, row.done ? '[data-undo]' : 'select')
}

async function bind(row: SortRow, repo: WorklistRepoGroup) {
  const ids = new Set(row.group.items.map((i) => i.id))
  try {
    await $fetch<RepoGroupBindResult>('/api/v1/me/repo-groups/bind', {
      method: 'POST',
      body: { repo_fingerprint: repo.repo_fingerprint, project_id: choiceOf(row), session_ids: repo.session_ids.filter((id) => ids.has(id)) },
    })
    row.follows = true
  } catch (err) {
    row.note = `${row.note} New work from this repository was not set: ${apiErrorDetail(err, 'it did not work')}`.trim()
  }
}

async function undo(row: SortRow) {
  if (row.busy) return
  row.busy = true
  row.error = ''
  const out = await undoChanges(row.changed)
  const undone = new Set(out.changed.map(refKey))
  row.changed = row.changed.filter((c) => !undone.has(refKey(c)))
  row.note = skippedText(out.skipped, 'undone')
  if (out.failed) row.error = out.failed
  if (!row.changed.length) {
    row.done = null
    // why(invariant): undo puts the sessions back; the repository keeps the project it was given.
    if (row.follows) row.note = `${row.note} New work from this repository still goes to the project I chose.`.trim()
  }
  row.busy = false
  emit('changed', { nothing: '' })
  await focusIn(row, row.done ? '[data-undo]' : 'select')
}

const meta = (row: SortRow): string => {
  const noun = count(row.group.sessions, itemNoun(row.group.items))
  const counted = row.group.detail.startsWith(`${row.group.sessions} `) ? '' : `${noun}, ${count(row.group.days, 'day')}`
  return [counted, row.group.detail].filter(Boolean).join('. ')
}
</script>

<template>
  <div ref="root">
    <div v-for="row in rows" :key="row.key" :data-row="row.key" class="border-t border-rule py-3" data-testid="sort-group">
      <div class="grid grid-cols-[minmax(0,1fr)_auto] items-center gap-x-3 gap-y-2 sm:grid-cols-[minmax(0,1fr)_4.4rem_12.5rem_8.6rem]">
        <div class="min-w-0">
          <strong class="block text-[15px] font-semibold" :class="row.done ? 'text-carbon-3' : 'text-carbon'">{{ row.group.title }}</strong>
          <span class="block text-[13px] text-carbon-3">{{ meta(row) }}<template v-if="!row.done && bindable(row)">. New work from it will follow</template></span>
          <button type="button" class="rounded text-[13px] font-semibold text-brand-harmony hover:underline" :aria-expanded="row.open" data-testid="sort-look" @click="row.open = !row.open">
            {{ row.open ? 'Hide' : 'Look inside' }}<span class="sr-only"> {{ row.group.title }}</span>
          </button>
        </div>
        <b class="text-right tabular-nums" :class="row.done ? 'text-carbon-3' : 'text-carbon'">{{ kitAmount(Number(row.group.usd), row.group.at_least) }}</b>
        <template v-if="row.done">
          <span class="min-w-0 text-[14px] font-semibold text-rag-green" role="status" data-testid="sort-done">{{ row.done }}<span v-if="row.follows" class="block text-[13px] font-normal text-carbon-3">New work follows.</span></span>
          <button type="button" data-undo class="justify-self-end rounded-lg px-2 py-1.5 text-sm font-semibold text-brand-harmony hover:underline" :disabled="row.busy" :aria-label="`Undo ${row.group.title}`" @click="undo(row)">Undo</button>
        </template>
        <span v-else-if="row.gone" class="col-span-2 text-[14px] font-semibold text-rag-green">Nothing left to choose here</span>
        <template v-else>
          <div class="col-span-2 min-w-0 sm:col-span-1">
            <KitSelect
              :model-value="choiceOf(row)"
              boxed
              :options="base(row)"
              :none="view === 'project' ? 'Choose a project' : base(row).length ? 'Choose' : 'No kinds of work set up yet'"
              :label="`${view === 'project' ? 'Project' : 'Kind of work'} for ${row.group.title}`"
              :disabled="row.busy || !base(row).length"
              @update:model-value="row.choice = $event"
            />
          </div>
          <button
            type="button"
            class="col-span-2 rounded-lg border px-3 py-1.5 text-sm font-semibold sm:col-span-1"
            :class="choiceOf(row) ? 'border-brand-harmony bg-brand-harmony text-white' : 'border-rule bg-white text-carbon-3'"
            :disabled="!choiceOf(row) || row.busy"
            data-testid="sort-apply"
            @click="apply(row)"
          >{{ row.busy ? (row.progress || 'Saving...') : action(row) }}</button>
        </template>
      </div>
      <p v-if="row.note" class="mt-1 text-[13px] text-carbon-2" role="status" data-testid="sort-note">{{ row.note }}</p>
      <p v-if="row.error" class="mt-1 text-[13px] text-rag-red" role="alert" data-testid="sort-error">
        {{ row.error }}
        <button v-if="!row.done && row.changed.length" type="button" data-undo class="font-semibold text-brand-harmony hover:underline" :disabled="row.busy" @click="undo(row)">Undo {{ row.changed.length }}</button>
      </p>
      <SortInside
        v-if="row.open"
        :items="row.group.items"
        :view="view"
        :month="month"
        :projects="projects"
        :kinds="kinds"
        @changed="emit('changed', { nothing: '' })"
      />
    </div>
  </div>
</template>
