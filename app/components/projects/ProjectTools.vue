<script setup lang="ts">
import { computed, ref, watch } from 'vue'
import { OUTLOOK_BASES, OUTLOOK_BASIS_LABEL, type OutlookToolRow } from '#shared/schemas/project-outlook'
import type { ProjectToolModels } from '#shared/usage/by-tool'
import { AI_TOOL_LABEL, aiToolClassOf, type AiToolClass } from '#shared/usage/me-ai-budget'
import { TOOL_ROW_RULES } from '#shared/usage/provider-family'
import { fmtUsd, fmtUtcDay } from '../../composables/useFormat'
import { floorAmount, toolAmount } from '../usage/tool-amount'
import { TOOL_LANE_COLOUR } from '../usage/tool-colours'

export interface M365Session {
  day: string
  credits: number
  usd: number | null
  firstAt: string | null
  lastAt: string | null
}

const props = defineProps<{
  tools: OutlookToolRow[]
  base: string
  windowQuery: Record<string, string | undefined>
  from?: string | undefined
  m365Sessions?: M365Session[] | undefined
  periodWord?: string
}>()

const partUsd = (v: string, floor = false) => floorAmount(v, floor)
const add = (a: string, b: string) => ((Math.round(Number(a) * 100) + Math.round(Number(b) * 100)) / 100).toFixed(2)
// why(invariant): one row a tool, as My usage names them, so a provider's older tool names and its models all answer for the row they sit under.
const rows = computed(() => {
  const by = new Map<AiToolClass, { tool: AiToolClass; label: string; total_usd: string; floor: boolean; under: boolean; bases: OutlookToolRow['bases'] }>()
  for (const t of props.tools) {
    const tool = aiToolClassOf(t.tool)
    const row = by.get(tool) ?? { tool, label: AI_TOOL_LABEL[tool], total_usd: '0', floor: false, under: false, bases: [] }
    const bases = new Map([...row.bases, ...t.bases].map((b) => [b.basis, '0']))
    for (const b of [...row.bases, ...t.bases]) bases.set(b.basis, add(bases.get(b.basis)!, b.cost_usd))
    by.set(tool, {
      ...row,
      total_usd: add(row.total_usd, t.total_usd),
      floor: row.floor || t.lower_bound === true,
      under: row.under || t.under_cent === true,
      bases: OUTLOOK_BASES.filter((b) => bases.has(b)).map((b) => ({ basis: b, label: OUTLOOK_BASIS_LABEL[b], cost_usd: bases.get(b)! })),
    })
  }
  return [...by.values()].sort((a, b) => Number(b.total_usd) - Number(a.total_usd))
})
// why(invariant): a tool's older names are cut from the tool's own cents, so a row that adds up to $0.00 cost less than one cent however many of them did.
const totalText = (t: { total_usd: string; floor: boolean; under: boolean }) =>
  t.floor ? partUsd(t.total_usd, true) : toolAmount({ usd: t.total_usd, ...(t.under && Number(t.total_usd) === 0 ? { under_cent: true as const } : {}) })
const max = computed(() => Math.max(0, ...rows.value.map((t) => Number(t.total_usd))))
const width = (v: string) => `${max.value > 0 ? Math.max(1, (Number(v) / max.value) * 100) : 0}%`

const open = ref<AiToolClass[]>([])
const models = ref<ProjectToolModels | null>(null)
const failed = ref(false)
const otherDays = ref(false)
const reading = ref(false)
let asked = 0

// why(perf): one read gives every tool's models, so it is made when the first row is opened and not again for the next.
async function read() {
  const mine = ++asked
  failed.value = false
  otherDays.value = false
  models.value = null
  reading.value = true
  try {
    const got = await $fetch<ProjectToolModels>(`${props.base}/tool-models`, { query: props.windowQuery })
    if (mine !== asked) return
    // why(invariant): a page left open past the end of a month asks for the live month and gets the new one, whose models are not these amounts'.
    if (props.from && got.from !== props.from) otherDays.value = true
    else models.value = got
  } catch {
    if (mine === asked) failed.value = true
  } finally {
    if (mine === asked) reading.value = false
  }
}
function toggle(tool: AiToolClass) {
  if (open.value.includes(tool)) open.value = open.value.filter((t) => t !== tool)
  else {
    open.value = [...open.value, tool]
    if (!models.value && !reading.value) void read()
  }
}
// why(invariant): the models follow the amounts above them, so fresh amounts read them again; with no row open nothing is read.
watch(
  () => props.tools,
  () => {
    asked++
    models.value = null
    reading.value = false
    if (open.value.length) void read()
  },
)

const modelsOf = (tool: AiToolClass) => models.value?.tools.find((t) => t.tool === tool)?.models ?? []
// why(invariant): the models are read when the row is opened, so on a day still filling they can hold more than the amount read with the page. A floor is rounded down where its models are not, so there two cents are no new usage.
const grew = (tool: AiToolClass, shown: string, floor: boolean) =>
  modelsOf(tool).reduce((n, m) => n + Math.round(Number(m.usd) * 100), 0) > Math.round(Number(shown) * 100) + (floor ? 2 : 0)
const time = (iso: string) => iso.slice(11, 16)
</script>

<template>
  <ul class="list-none p-0 m-0 divide-y divide-calm-2" data-testid="outlook-tools">
    <li v-for="t in rows" :key="t.tool" :data-testid="`outlook-tool-${t.tool}`">
      <button
        type="button"
        class="w-full py-2 text-left"
        :aria-expanded="open.includes(t.tool)"
        :aria-label="`${t.label}, ${totalText(t)}${TOOL_ROW_RULES[t.tool].estimated ? ' estimated' : ''}, ${open.includes(t.tool) ? 'hide models' : 'show models'}`"
        :data-testid="`tool-toggle-${t.tool}`"
        @click="toggle(t.tool)"
      >
        <span class="flex justify-between gap-3 text-sm text-carbon">
          <span><span aria-hidden="true">{{ open.includes(t.tool) ? '▾' : '▸' }}</span> {{ t.label }}<span v-if="TOOL_ROW_RULES[t.tool].estimated" class="text-[12px] text-carbon-3"> · estimated</span></span>
          <span class="font-bold tabular-nums">{{ totalText(t) }}</span>
        </span>
        <span class="block h-[6px] rounded bg-calm-2 mt-1" aria-hidden="true">
          <span class="block h-full rounded" :style="{ width: width(t.total_usd), background: TOOL_LANE_COLOUR[t.tool] }" />
        </span>
      </button>
      <div v-if="open.includes(t.tool)" class="pb-3 pl-4 text-[13px] text-carbon space-y-2" :data-testid="`tool-opened-${t.tool}`">
        <p v-if="failed" data-testid="tool-models-error">
          Couldn't load the models. <button type="button" class="underline" @click="read()">Try again</button>
        </p>
        <p v-else-if="otherDays" data-testid="tool-models-other-days">A new month has started since this page loaded. Reload the page to see its models.</p>
        <p v-else-if="!models" class="text-carbon-3" role="status">Loading the models…</p>
        <ul v-else class="list-none p-0 m-0" data-testid="tool-models">
          <li v-for="m in modelsOf(t.tool)" :key="m.key" class="flex justify-between gap-3 py-0.5">
            <span class="min-w-0 break-words">{{ m.label }}</span>
            <span class="whitespace-nowrap tabular-nums">{{ toolAmount(m) }}</span>
          </li>
        </ul>
        <p v-if="grew(t.tool, t.total_usd, t.floor)" class="text-[12px] text-carbon-3" data-testid="tool-models-newer">Includes usage that arrived after this page loaded.</p>
        <p v-if="t.bases.length" class="text-[12px] text-carbon-2" :data-testid="`tool-bases-${t.tool}`">
          How it got here: <span v-for="(b, i) in t.bases" :key="b.basis">{{ i > 0 ? ' · ' : '' }}{{ b.label }} {{ partUsd(b.cost_usd, t.floor) }}</span>
        </p>
        <div v-if="TOOL_ROW_RULES[t.tool].card === 'credits' && m365Sessions?.length" data-testid="project-m365-sessions">
          <p class="text-[12px] text-carbon-2">Largest sessions{{ periodWord ? `, ${periodWord}` : '' }}</p>
          <ul class="list-none p-0 m-0 tabular-nums">
            <li v-for="(s, i) in m365Sessions" :key="i" :data-testid="`project-m365-session-${i}`">
              {{ fmtUtcDay(s.day) }} ·
              <template v-if="s.firstAt">{{ time(s.firstAt) }}<template v-if="s.lastAt"> to {{ time(s.lastAt) }}</template> UTC</template>
              <template v-else>time not reported</template>
              · {{ Math.round(s.credits).toLocaleString('en-US') }} credits
              · <template v-if="s.usd !== null">{{ fmtUsd(s.usd) }} (estimated)</template><template v-else>dollars not priced</template>
            </li>
          </ul>
        </div>
      </div>
    </li>
  </ul>
</template>
