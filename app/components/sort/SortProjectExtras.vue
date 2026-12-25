<script setup lang="ts">
import { computed, onMounted, ref } from 'vue'
import type { CopilotDefaultProject } from '#shared/projects/repo-group'
import type { WorklistResponse } from '#shared/schemas/worklist'
import { aiToolClassOf } from '#shared/usage/me-ai-budget'
import KitSelect from '../kit/KitSelect.vue'
import type { MyDefaultsResponse } from '../me/assignment-notice-copy'
import { kitAmount } from '../kit/format'
import { apiErrorDetail } from '../../composables/useApiError'
import { daySpan, toolWords, type Option } from './sort-changes'

const props = defineProps<{ worklist: WorklistResponse | null; projects: Option[]; projectsKnown: boolean }>()
const emit = defineEmits<{ changed: [] }>()

const defaults = ref<MyDefaultsResponse | null>(null)
const copilot = ref<CopilotDefaultProject | null>(null)
const busy = ref(false)
const error = ref('')
const said = ref('')

// why(invariant): both settings are optional parts of the product, so one that cannot be read is not offered, never an error.
async function read() {
  const [d, c] = await Promise.all([
    $fetch<MyDefaultsResponse>('/api/v1/me/default-project').catch(() => null),
    $fetch<CopilotDefaultProject>('/api/v1/me/copilot-default-project').catch(() => null),
  ])
  defaults.value = d
  copilot.value = c
}
onMounted(read)

const all = computed(() => defaults.value?.defaults.find((d) => d.tool === '*') ?? null)
const split = computed(() => (all.value?.shares.length ?? 0) > 1)
const chosen = ref<string | null>(null)
const current = computed(() => chosen.value ?? (split.value ? '' : (all.value?.shares[0]?.projectId ?? '')))
const choices = computed<Option[]>(() => (defaults.value?.choices ?? []).map((c) => ({ value: c.projectId, label: c.projectName })))

const copilotDays = computed(() => (props.worklist?.unaccounted ?? []).filter((d) => aiToolClassOf(d.tool) === 'github-copilot').length)
const offerCopilot = computed(() => !!copilot.value && copilot.value.project === null && copilotDays.value > 0 && props.projects.length > 0)
const copilotChoice = ref('')

async function save(run: () => Promise<unknown>, after: string) {
  if (busy.value) return
  busy.value = true
  error.value = ''
  said.value = ''
  try {
    await run()
    said.value = after
    await read()
    emit('changed')
  } catch (err) {
    error.value = apiErrorDetail(err, 'That was not saved.')
  } finally {
    busy.value = false
  }
}

type Shares = Array<{ projectId: string; pct: number }> | null
const putDefault = (shares: Shares) => $fetch('/api/v1/me/default-project', { method: 'PUT', body: { tool: '*', shares } })
const before = ref<{ shares: Shares } | null>(null)
const defaultSaid = ref('')
const defaultError = ref('')

async function writeDefault(shares: Shares, done: () => void) {
  if (busy.value) return
  busy.value = true
  defaultSaid.value = ''
  defaultError.value = ''
  try {
    await putDefault(shares)
    done()
    await read()
    emit('changed')
  } catch (err) {
    chosen.value = null
    defaultError.value = apiErrorDetail(err, 'That was not saved.')
  } finally {
    busy.value = false
  }
}
function setDefault(value: string) {
  const was = all.value?.shares.map((s) => ({ projectId: s.projectId, pct: s.pct })) ?? null
  chosen.value = value
  void writeDefault(value ? [{ projectId: value, pct: 100 }] : null, () => {
    before.value = { shares: was }
    defaultSaid.value = value ? 'Saved.' : 'No default now.'
  })
}
const undoDefault = () =>
  writeDefault(before.value!.shares, () => {
    before.value = null
    chosen.value = null
    defaultSaid.value = 'Put back.'
  })
const setCopilot = () =>
  save(() => $fetch('/api/v1/me/copilot-default-project', { method: 'PUT', body: { project_id: copilotChoice.value } }), 'Marked as my default. Change it in My account.')

const dismissed = computed(() => {
  const d = props.worklist?.dismissed
  return [
    ...(d?.sessions ?? []).map((s) => ({ key: `s:${s.session_id}`, when: daySpan(s.session_first.slice(0, 10), s.session_last.slice(0, 10)), tool: s.tool, usd: s.cost_usd, body: { sessions: [s.session_id], unaccounted: [] as string[] } })),
    ...(d?.unaccounted ?? []).map((u) => ({ key: `d:${u.id}`, when: daySpan(u.day, u.day), tool: u.tool, usd: u.cost_usd, body: { sessions: [] as string[], unaccounted: [u.id] } })),
    ...(d?.m365_sessions ?? []).map((m) => ({ key: `m:${m.id}`, when: daySpan(m.day, m.day), tool: m.tool, usd: m.cost_usd, body: { sessions: [] as string[], unaccounted: [] as string[], m365_sessions: [m.id] } })),
  ]
})
const showDismissed = ref(false)
const restore = (body: object) => save(() => $fetch('/api/v1/me/worklist/bulk', { method: 'POST', body: { action: 'restore', ...body } }), 'Back on the list.')
</script>

<template>
  <div>
    <p v-if="projectsKnown && !projects.length" class="border-t border-rule py-3 text-[14px] text-carbon-2" data-testid="sort-join">
      To join a project, ask its manager. <NuxtLink to="/projects/request" class="font-semibold text-brand-harmony hover:underline">Ask for a new project</NuxtLink>
    </p>
    <div v-if="choices.length" class="grid grid-cols-1 items-center gap-2 border-t border-rule py-3 sm:grid-cols-[minmax(0,1fr)_12.5rem]" data-testid="sort-default">
      <span class="min-w-0">
        <strong class="block text-[15px] font-semibold">From now on</strong>
        <span class="block text-[13px] text-carbon-3">
          Anything I leave goes to my default project<template v-if="split">, now split</template>
          <template v-if="split">. <NuxtLink to="/usage#default-project" class="font-semibold text-brand-harmony hover:underline">See it</NuxtLink></template>
        </span>
      </span>
      <KitSelect :model-value="current" boxed :options="choices" :none="split ? 'Split' : 'No default'" label="Default project" :disabled="busy" @update:model-value="setDefault" />
      <p v-if="defaultSaid" class="text-[13px] font-semibold text-rag-green sm:col-span-2" role="status" data-testid="sort-default-said">
        {{ defaultSaid }} <button v-if="before" type="button" class="font-semibold text-brand-harmony hover:underline" :disabled="busy" aria-label="Undo default project" @click="undoDefault">Undo</button>
      </p>
      <p v-if="defaultError" class="text-[13px] text-rag-red sm:col-span-2" role="alert">{{ defaultError }}</p>
    </div>
    <div v-if="offerCopilot" class="grid grid-cols-1 items-center gap-2 border-t border-rule py-3 sm:grid-cols-[minmax(0,1fr)_12.5rem_8.6rem]" data-testid="sort-copilot-default">
      <span class="min-w-0">
        <strong class="block text-[15px] font-semibold">Copilot days with no repo</strong>
        <span class="block text-[13px] text-carbon-3">{{ copilotDays }} {{ copilotDays === 1 ? 'day' : 'days' }}</span>
      </span>
      <KitSelect v-model="copilotChoice" boxed :options="projects" none="Choose a project" label="Project for my Copilot days with no repo" :disabled="busy" />
      <button type="button" class="rounded-lg border border-rule bg-white px-3 py-1.5 text-sm font-semibold hover:bg-paper disabled:text-carbon-3" :disabled="busy || !copilotChoice" @click="setCopilot">Use it</button>
    </div>
    <p v-if="said" class="py-1 text-[13px] font-semibold text-rag-green" role="status">{{ said }}</p>
    <p v-if="error" class="py-1 text-[13px] text-rag-red" role="alert">{{ error }}</p>
    <div v-if="dismissed.length" class="border-t border-rule py-2" data-testid="sort-dismissed">
      <button type="button" class="rounded text-[13px] font-semibold text-carbon-3 hover:underline" :aria-expanded="showDismissed" @click="showDismissed = !showDismissed">{{ dismissed.length }} dismissed, {{ showDismissed ? 'hide' : 'show' }}</button>
      <ul v-if="showDismissed">
        <li v-for="d in dismissed" :key="d.key" class="flex items-center justify-between gap-3 py-1 text-[13px]">
          <span class="min-w-0">{{ d.when }}, {{ toolWords(d.tool) }}</span>
          <span class="flex shrink-0 items-center gap-3 tabular-nums">{{ kitAmount(Number(d.usd)) }}
            <button type="button" class="font-semibold text-brand-harmony hover:underline" :disabled="busy" :aria-label="`Restore ${d.when}`" @click="restore(d.body)">Restore</button>
          </span>
        </li>
      </ul>
    </div>
  </div>
</template>
