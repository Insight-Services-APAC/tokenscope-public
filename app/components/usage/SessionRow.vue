<script setup lang="ts">
import { computed, ref, watch } from 'vue'
import KitAtLeast from '../kit/KitAtLeast.vue'
import KitSelect from '../kit/KitSelect.vue'
import { kindLabel } from '#shared/format/kind-label'
import { kitAmount, kitFloorUsd, kitUsd } from '../kit/format'
import { codexLowerBoundUsd } from '#shared/usage/openai-surface'
import { ACTION, KIND_BY_WORDS, LOCKED_WORDS, PROJECT_BY_WORDS, modelNames, rowName, toolDetail, toolName, whenText, type Label } from './my-usage'
import type { ChangeSet } from './session-change'
import type { ProjectOption } from '../../composables/useMySessions'
import type { MySessionRow } from '#shared/schemas/my-month'
import type { SessionDetail } from '#shared/schemas/usage'

const SEVERAL = '__several'

const props = defineProps<{
  row: MySessionRow
  max: number
  ticked: boolean
  busy: boolean
  changed: boolean
  unverified?: boolean
  projects: readonly ProjectOption[]
  kinds: readonly Label[]
}>()
const emit = defineEmits<{
  tick: [on: boolean]
  change: [set: ChangeSet]
  undo: []
  full: []
  opened: []
}>()

const open = ref(false)
const split = ref<SessionDetail['by_kind'] | null>(null)
// why(perf): only a session of several kinds has a split, read the first time its details are opened.
watch(open, async (is) => {
  if (is) emit('opened')
  if (!is || split.value || !props.row.several_kinds || props.row.source !== 'session') return
  try {
    split.value = (await $fetch<SessionDetail>(`/api/v1/me/sessions/${encodeURIComponent(props.row.id)}`)).by_kind
  } catch {
    split.value = null
  }
})
const select = ref<HTMLElement | null>(null)
const detailsId = `session-${props.row.source}-${props.row.id.replace(/[^\w-]/g, '_')}`
const locked = computed(() => (props.row.locked ? LOCKED_WORDS[props.row.locked] : null))
const name = computed(() => rowName(props.row))

// why(invariant): what was picked stands until the server answers; a refusal puts the row's own value back.
const picking = ref<{ project?: string; kind?: string }>({})
const projectValue = computed(() => picking.value.project ?? (props.row.several_projects ? SEVERAL : (props.row.project?.code ?? '')))
const kindValue = computed(() => picking.value.kind ?? (props.row.several_kinds ? SEVERAL : (props.row.kind?.key ?? '')))

const projectOptions = computed(() => {
  const list = props.projects.map((p) => ({ value: p.code, label: p.name }))
  const own = props.row.project
  if (own && !list.some((o) => o.value === own.code)) list.push({ value: own.code, label: own.name })
  if (props.row.several_projects) list.unshift({ value: SEVERAL, label: 'Several projects' })
  return list
})
const kindOptions = computed(() => {
  const list = props.kinds.map((k) => ({ value: k.key, label: kindLabel(k.label) }))
  const own = props.row.kind
  if (own && !list.some((o) => o.value === own.key)) list.push({ value: own.key, label: kindLabel(own.label) })
  if (props.row.several_kinds) list.unshift({ value: SEVERAL, label: 'Several kinds' })
  return list
})

function pickProject(code: string) {
  if (code === SEVERAL) return
  const found = props.projects.find((p) => p.code === code)
  if (code && !found) return
  picking.value = { project: code }
  emit('change', { project: found ?? null })
}
function pickKind(key: string) {
  if (key === SEVERAL) return
  const found = props.kinds.find((k) => k.key === key)
  picking.value = { kind: key }
  emit('change', { kind: key ? (found ?? { key, label: key }) : null })
}
const settle = () => (picking.value = {})
function undo() {
  emit('undo')
  select.value?.querySelector('select')?.focus()
}
defineExpose({ settle })

// why(invariant): the server says the session leaves out usage with no price, not which part of it, so each of its amounts is a floor.
const money = (usd: string) => {
  if (!props.row.at_least) return kitUsd(Number(usd))
  const floor = codexLowerBoundUsd(Number(usd))
  return floor > 0 ? kitFloorUsd(floor) : 'No price yet'
}
const share = computed(() => (props.max > 0 ? Math.max(0.6, (Number(props.row.month_usd) / props.max) * 100) : 0.6))
const several = computed(() => Number(props.row.full_usd) - Number(props.row.month_usd) > 0.005)
</script>

<template>
  <li :data-testid="`session-${row.source}-${row.id}`" :class="changed ? 'bg-real-cost-bg' : ''" :aria-busy="busy || undefined">
    <div class="grid grid-cols-[1.4rem_minmax(0,1fr)_auto] items-center gap-x-3 gap-y-1 border-t border-calm-2 py-1.5 lg:grid-cols-[1.4rem_7rem_minmax(11rem,3fr)_minmax(0,2fr)_minmax(0,18rem)_minmax(0,13rem)_5rem_4.5rem]">
      <input
        type="checkbox"
        class="h-4 w-4 accent-brand-harmony"
        :checked="ticked"
        :disabled="!!row.locked"
        :title="locked ?? undefined"
        :aria-label="`Choose ${name}`"
        @change="emit('tick', ($event.target as HTMLInputElement).checked)"
      >
      <span class="col-start-2 row-start-2 text-[13px] text-carbon-2 lg:col-start-2 lg:row-start-1 lg:text-[15px] lg:text-carbon">{{ whenText(row) }}</span>
      <span class="col-start-2 row-start-1 min-w-0 truncate lg:col-start-3" :title="toolDetail(row)">
        <b class="font-semibold">{{ toolName(row.tool) }}</b> <span class="text-[13px] text-carbon-3">{{ toolDetail(row) }}</span>
      </span>
      <span class="hidden lg:col-start-4 lg:row-start-1 lg:block" aria-hidden="true"><span class="block h-2 rounded-sm opacity-60" :style="{ width: `${share}%`, background: 'var(--use)' }" /></span>
      <div ref="select" class="col-span-2 col-start-2 row-start-3 min-w-0 lg:col-span-1 lg:col-start-5 lg:row-start-1">
        <KitSelect :model-value="projectValue" :options="projectOptions" :label="`Project of ${name}`" none="Without a project" warn :disabled="!!row.locked" :reason="locked ?? undefined" @update:model-value="pickProject" />
      </div>
      <div class="col-span-2 col-start-2 row-start-4 min-w-0 lg:col-span-1 lg:col-start-6 lg:row-start-1">
        <KitSelect :model-value="kindValue" :options="kindOptions" :label="`Kind of work of ${name}`" none="No label yet" :disabled="!!row.locked" :reason="locked ?? undefined" @update:model-value="pickKind" />
      </div>
      <b class="col-start-3 row-start-1 whitespace-nowrap text-right font-semibold tabular-nums lg:col-start-7" :title="several ? `${money(row.full_usd)} for the whole session` : undefined">{{ money(row.month_usd) }}<KitAtLeast v-if="row.at_least && money(row.month_usd) !== 'No price yet'" /></b>
      <span class="col-start-3 row-start-2 flex justify-end gap-3 lg:col-start-8 lg:row-start-1">
        <button v-if="changed" type="button" class="font-semibold text-brand-harmony" :aria-label="`Undo the change to ${name}`" :data-testid="`undo-${row.id}`" @click="undo">Undo</button>
        <button type="button" class="font-semibold text-brand-harmony" :aria-expanded="open" :aria-controls="detailsId" :aria-label="`${open ? 'Close' : 'Details of'} ${name}`" @click="open = !open">{{ open ? 'Close' : 'Details' }}</button>
      </span>
    </div>
    <div v-if="open" :id="detailsId" class="mb-2 grid gap-x-10 gap-y-2 rounded-xl bg-brand-harmony-sheer/40 px-4 py-3 md:grid-cols-[minmax(0,1fr)_auto]" data-testid="session-details">
      <dl class="grid grid-cols-[auto_minmax(0,1fr)] gap-x-6 gap-y-1 text-[15px]">
        <template v-if="several">
          <dt class="text-carbon-3">The whole session</dt>
          <dd>{{ row.at_least ? kitAmount(Number(row.full_usd), true) : money(row.full_usd) }}, {{ row.at_least ? kitAmount(Number(row.month_usd), true) : money(row.month_usd) }} of it in this month</dd>
        </template>
        <dt class="text-carbon-3">Project</dt>
        <dd>{{ row.several_projects ? 'Several projects' : row.project ? (row.project_by ? PROJECT_BY_WORDS[row.project_by] : row.project.name) : 'None' }}</dd>
        <dt class="text-carbon-3">Kind of work</dt>
        <dd v-if="row.several_kinds && split?.length" data-testid="kind-split">
          <ul>
            <li v-for="k in split" :key="k.kind?.key ?? ''">{{ k.kind ? kindLabel(k.kind.label) : 'No label yet' }} {{ row.at_least ? kitAmount(Number(k.usd), true) : money(k.usd) }}<span v-if="k.by" class="text-[13px] text-carbon-3">, {{ KIND_BY_WORDS[k.by] }}</span></li>
          </ul>
        </dd>
        <dd v-else>{{ row.several_kinds ? 'Several kinds of work' : row.kind ? (row.kind_by ? KIND_BY_WORDS[row.kind_by] : kindLabel(row.kind.label)) : 'No label yet' }}</dd>
        <template v-if="row.models.length">
          <dt class="text-carbon-3">{{ row.models.length === 1 ? 'Model' : 'Models' }}</dt>
          <dd>{{ modelNames(row.models) }}</dd>
        </template>
        <template v-if="unverified">
          <dt class="text-carbon-3">Unverified</dt>
          <dd data-testid="unverified">The device sent no heartbeat while this session ran. Reconciliation will confirm or remove it; nothing has been removed.</dd>
        </template>
        <template v-if="locked">
          <dt class="text-carbon-3">Locked</dt>
          <dd>{{ locked }}</dd>
        </template>
      </dl>
      <div class="flex flex-col items-start gap-2">
        <span v-if="row.checked" class="text-[13px] text-carbon-2">Checked by me</span>
        <button v-else-if="!row.locked" type="button" class="rounded-lg bg-brand-harmony px-3 py-1.5 text-[13px] font-semibold text-white" data-testid="confirm-labels" @click="emit('change', { checked: true })">Yes, that's right</button>
        <button v-if="row.source !== 'm365-session' && !row.id.startsWith('lane:')" type="button" :class="ACTION" data-testid="full-details" @click="emit('full')">Full details</button>
      </div>
    </div>
  </li>
</template>
