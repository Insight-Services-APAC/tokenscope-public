<script setup lang="ts">
import { computed, ref, watch } from 'vue'
import KitSelect from '../kit/KitSelect.vue'
import { kindLabel } from '#shared/format/kind-label'
import { kitUsd } from '../kit/format'
import type { ChangeSet } from './session-change'
import type { ProjectOption } from '../../composables/useMySessions'
import type { Label } from './my-usage'
import type { MySessionRow } from '#shared/schemas/my-month'

const NONE = '__none'

const props = defineProps<{ chosen: readonly MySessionRow[]; projects: readonly ProjectOption[]; kinds: readonly Label[] }>()
const emit = defineEmits<{ apply: [set: ChangeSet]; clear: [] }>()

const project = ref('')
const kind = ref('')
watch(() => props.chosen.length === 0, () => {
  project.value = ''
  kind.value = ''
})
const total = computed(() => props.chosen.reduce((a, r) => a + Number(r.month_usd), 0))
const projectOptions = computed(() => [{ value: NONE, label: 'Without a project' }, ...props.projects.map((p) => ({ value: p.code, label: p.name }))])
const kindOptions = computed(() => [{ value: NONE, label: 'No label' }, ...props.kinds.map((k) => ({ value: k.key, label: kindLabel(k.label) }))])

function apply() {
  const set: ChangeSet = {}
  if (project.value) set.project = props.projects.find((p) => p.code === project.value) ?? null
  if (kind.value) set.kind = props.kinds.find((k) => k.key === kind.value) ?? null
  emit('apply', set)
}
</script>

<template>
  <div class="sticky top-0 z-20 my-2 flex flex-wrap items-center gap-3 rounded-xl bg-brand-harmony-sheer px-3 py-2" style="box-shadow: var(--shadow-kit)" data-testid="bulk-bar">
    <b class="whitespace-nowrap">{{ chosen.length }} chosen, {{ kitUsd(total) }}</b>
    <div class="w-56 max-w-full"><KitSelect v-model="project" :options="projectOptions" label="Move to a project" none="Move to a project" /></div>
    <div class="w-56 max-w-full"><KitSelect v-model="kind" :options="kindOptions" label="Say what it was for" none="Say what it was for" /></div>
    <button type="button" class="rounded-lg bg-brand-harmony px-3 py-1.5 text-[13px] font-semibold text-white disabled:opacity-50" :disabled="!project && !kind" data-testid="bulk-apply" @click="apply">Change {{ chosen.length }}</button>
    <button type="button" class="font-semibold text-brand-harmony" @click="emit('clear')">Clear</button>
  </div>
</template>
