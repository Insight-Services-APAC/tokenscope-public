<script setup lang="ts">
import { computed, ref } from 'vue'
import KitCard from '../../kit/KitCard.vue'
import KitBars, { type KitBarRow } from '../../kit/KitBars.vue'
import { kitUsd } from '../../kit/format'
import KitDrawer from '../../kit/KitDrawer.vue'
import KitExplorer from '../../kit/KitExplorer.vue'
import ProjectTools from '../ProjectTools.vue'
import ProjectPeopleDetail from './ProjectPeopleDetail.vue'
import { rowAmount } from '../../usage/tool-amount'
import { fmtUsd } from '../../../composables/useFormat'
import { peopleCount } from '#shared/usage/assignment-label'
import { CUBE_NONE, foldCube, type CubeDim } from '#shared/usage/cube'
import { allocateCents } from '#shared/usage/allocate-cents'
import { cubeForMe, listsFrom } from './breakdown'
import type { ProjectOutlookResponse } from '#shared/schemas/project-outlook'
import type { ProjectResp } from './team'

const props = defineProps<{
  data: ProjectResp
  outlook: ProjectOutlookResponse | null
  state: 'loading' | 'error' | 'ready'
  me: string | null
  base: string
  windowParams: Record<string, string | undefined>
  askWindow: { month?: string | undefined; from?: string | undefined; to?: string | undefined }
  periodWord: string
  peopleTitle: string
  listTotals: boolean
}>()

const o = computed(() => (props.state === 'ready' ? props.outlook : null))
const cube = computed(() => (o.value?.cube ? cubeForMe(o.value.cube, props.me) : null))
const lists = computed(() => listsFrom(o.value, props.data, props.me))
const frame = computed(() => o.value?.frame)
// why(invariant): the split is counted over the outlook's own days, so where those are not the page's month the headings name them.
const splitWhen = computed(() => (frame.value && !frame.value.closed_month && (frame.value.kind === 'project' || frame.value.range_note) ? `, ${frame.value.since_label}` : ''))
const hasCopilotRow = computed(() => !!cube.value?.tools.some((t) => t.key === 'github-copilot'))
const titles = computed(() => ({
  // why(invariant): the head count is the page's month, so it is left out where the list covers other days.
  person: splitWhen.value ? `Who used it${splitWhen.value}` : `Who used it${props.data.team.member_count ? `, ${peopleCount(props.data.team.member_count)}` : ''}`,
  tool: `With which tools${splitWhen.value}`,
  kind: `What it was for${splitWhen.value}`,
}))
const dims = computed(() => (['person', 'tool', 'kind'] as const).map((key) => ({ key, label: titles.value[key] })))
const by = ref<CubeDim>('tool')
const picked = ref<string | null>(null)
const colourOf = (dim: CubeDim, key: string) => {
  if (dim !== 'person') return undefined
  if (key === CUBE_NONE) return 'var(--tool-other)'
  return key === props.me ? 'var(--use)' : 'var(--use-muted)'
}
const personParts = computed(() => new Map((o.value?.person_parts ?? []).map((p) => [p.person, Number(p.part_usd)])))
// why(invariant): only the people the server listed have a part; nobody else gets a tick or words.
function decorate(dim: CubeDim, row: KitBarRow): Partial<KitBarRow> {
  if (dim !== 'person') return {}
  const own = row.key === props.me || row.key === CUBE_NONE ? { keep: true } : {}
  const part = personParts.value.get(row.key)
  if (part === undefined) return own
  const over = Math.round(row.usd * 100) - Math.round(part * 100)
  const aside = over > 0 ? `${kitUsd(over / 100)} over` : `${row.at_least ? 'up to ' : ''}${kitUsd(-over / 100)} left`
  return { ...own, part, aside, asideOver: over > 0 }
}
// why(invariant): in whole dollars the places still add up to the tool's rounded amount; under $10 every amount here keeps its cents.
const surfaces = computed(() => {
  // why(invariant): the places are the page's own dates; under a split counted over other days they would not add up to it.
  const list = splitWhen.value ? [] : (props.data.copilot_surfaces ?? [])
  const own = list.reduce((a, s) => a + Number(s.cost_usd), 0)
  const tool = (cube.value ? foldCube(cube.value, 'tool') : lists.value.tool).find((r) => r.key === 'github-copilot')?.usd
  const total = tool !== undefined && Math.abs(tool - own) < 1 ? tool : own
  if (total < 10) return list.map((s) => ({ ...s, words: fmtUsd(s.cost_usd) }))
  // why(invariant): the allocator works to the cent, so hundredths of the amounts give whole dollars.
  const whole = allocateCents(list.map((s) => Number(s.cost_usd) / 100), Math.round(total) / 100)
  return list.map((s, i) => ({ ...s, words: fmtUsd(Math.round(whole[i]! * 100), { whole: true }) }))
})
// why(invariant): the agents' run cost is one more line under each of the three lists, so each adds up to the headline.
const runLine = computed(() => {
  const p = o.value?.parts?.find((x) => x.part === 'run')
  return p && (Number(p.cost_usd) > 0 || p.lower_bound || p.under_cent) ? p : null
})
const noSpendWords = computed(() => {
  const when = frame.value?.since_label ?? ''
  if (o.value?.lower_bound) return `The usage ${when} has no price yet.`
  return `No spend ${when}${frame.value?.closed_month ? '' : ' yet'}.`
})
const hiddenPeople = computed(() => props.data.team.member_count - props.data.team.members.length)
const isMember = computed(() => props.data.viewer.access === 'member')

const drawer = ref<'people' | 'tools' | null>(null)
const people = ref<InstanceType<typeof ProjectPeopleDetail> | null>(null)
const openButton = 'mt-auto self-start px-2 pt-2 text-[13px] font-semibold text-brand-harmony'
defineExpose({ refresh: () => people.value?.refresh() })
</script>

<template>
  <div data-testid="project-breakdown">
    <KitExplorer v-if="cube" v-model:by="by" v-model:picked="picked" :cube="cube" :dims="dims" layout="lists" wrap-labels :none-labels="{ person: 'Other people' }" :colours="colourOf" :decorate="decorate">
      <template #list-person>
        <p v-if="runLine" class="flex justify-between gap-3 px-2 pt-2 text-[13px] text-carbon" data-testid="outlook-person-agent-run"><span>{{ runLine.label }}</span><b class="tabular-nums">{{ rowAmount(runLine) }}</b></p>
        <p v-if="hiddenPeople > 0" class="px-2 pt-2 text-[12px] text-carbon-3">Only the project's own people see who.</p>
        <button type="button" :class="openButton" data-testid="open-people" @click="drawer = 'people'">People and sessions</button>
      </template>
      <template #under-tool="{ row }">
        <ul v-if="row.key === 'github-copilot' && surfaces.length" class="m-0 list-none py-0 pl-6 pr-2 text-[13px] text-carbon-2" data-testid="copilot-surfaces">
          <li v-for="s in surfaces" :key="s.surface" class="flex justify-between gap-3" :data-testid="`copilot-surface-${s.surface}`"><span>{{ s.label }}</span><span class="tabular-nums">{{ s.words }}</span></li>
        </ul>
      </template>
      <template #list-tool>
        <ul v-if="surfaces.length && !hasCopilotRow" class="px-2 pt-1 text-[13px] text-carbon-2" data-testid="copilot-surfaces">
          <li v-for="s in surfaces" :key="s.surface" class="flex justify-between gap-3" :data-testid="`copilot-surface-${s.surface}`"><span>{{ s.label }}</span><span class="tabular-nums">{{ s.words }}</span></li>
        </ul>
        <p v-if="runLine" class="flex justify-between gap-3 px-2 pt-2 text-[13px] text-carbon" data-testid="outlook-tool-agent-run"><span>{{ runLine.label }}</span><b class="tabular-nums">{{ rowAmount(runLine) }}</b></p>
        <button type="button" :class="openButton" data-testid="open-tools" @click="drawer = 'tools'">Models and details</button>
      </template>
      <template #list-kind>
        <p v-if="runLine" class="flex justify-between gap-3 px-2 pt-2 text-[13px] text-carbon" data-testid="outlook-kind-agent-run"><span>{{ runLine.label }}</span><b class="tabular-nums">{{ rowAmount(runLine) }}</b></p>
        <template v-if="o?.parts">
          <h3 class="px-2 pt-3 text-[13px] font-bold text-carbon">In parts</h3>
          <ul class="px-2 text-[13px]" data-testid="outlook-parts">
            <li v-for="p in o.parts" :key="p.part" class="flex justify-between gap-3" :data-testid="`outlook-part-${p.part}`"><span>{{ p.label }}</span><span class="tabular-nums">{{ rowAmount(p) }}</span></li>
          </ul>
        </template>
        <NuxtLink v-if="isMember" to="/usage" :class="openButton" data-testid="label-my-part">Label my part of it</NuxtLink>
      </template>
    </KitExplorer>
    <div v-else class="grid grid-cols-1 gap-4 md:grid-cols-2 xl:grid-cols-3">
        <KitCard :title="titles.person" data-testid="explorer-person">
          <p v-if="!lists.person.length" class="py-2 text-carbon-3">No spend in this period yet.</p>
          <KitBars v-else :rows="lists.person" :label="titles.person" />
          <p v-if="runLine" class="flex justify-between gap-3 px-2 pt-2 text-[13px] text-carbon" data-testid="outlook-person-agent-run"><span>{{ runLine.label }}</span><b class="tabular-nums">{{ rowAmount(runLine) }}</b></p>
          <p v-if="hiddenPeople > 0" class="px-2 pt-2 text-[12px] text-carbon-3">Only the project's own people see who.</p>
          <button type="button" :class="openButton" data-testid="open-people" @click="drawer = 'people'">People and sessions</button>
        </KitCard>
        <KitCard :title="titles.tool" data-testid="explorer-tool">
          <p v-if="state === 'loading'" class="py-2 text-carbon-3" role="status">Loading…</p>
          <p v-else-if="!lists.tool.length && !runLine" class="py-2 text-carbon-3" data-testid="outlook-bought-empty">{{ noSpendWords }}</p>
          <KitBars v-else :rows="lists.tool" :label="titles.tool" />
          <ul v-if="surfaces.length" class="px-2 pt-1 text-[13px] text-carbon-2" data-testid="copilot-surfaces">
            <li v-for="s in surfaces" :key="s.surface" class="flex justify-between gap-3" :data-testid="`copilot-surface-${s.surface}`"><span>{{ s.label }}</span><span class="tabular-nums">{{ s.words }}</span></li>
          </ul>
          <p v-if="runLine" class="flex justify-between gap-3 px-2 pt-2 text-[13px] text-carbon" data-testid="outlook-tool-agent-run"><span>{{ runLine.label }}</span><b class="tabular-nums">{{ rowAmount(runLine) }}</b></p>
          <button v-if="o?.by_tool.length" type="button" :class="openButton" data-testid="open-tools" @click="drawer = 'tools'">Models and details</button>
        </KitCard>
        <KitCard :title="titles.kind" data-testid="explorer-kind">
          <p v-if="state === 'loading'" class="py-2 text-carbon-3" role="status">Loading…</p>
          <p v-else-if="!lists.kind.length && !runLine" class="py-2 text-carbon-3">{{ noSpendWords }}</p>
          <KitBars v-else :rows="lists.kind" :label="titles.kind" />
          <p v-if="runLine" class="flex justify-between gap-3 px-2 pt-2 text-[13px] text-carbon" data-testid="outlook-kind-agent-run"><span>{{ runLine.label }}</span><b class="tabular-nums">{{ rowAmount(runLine) }}</b></p>
          <template v-if="o?.parts">
            <h3 class="px-2 pt-3 text-[13px] font-bold text-carbon">In parts</h3>
            <ul class="px-2 text-[13px]" data-testid="outlook-parts">
              <li v-for="p in o.parts" :key="p.part" class="flex justify-between gap-3" :data-testid="`outlook-part-${p.part}`"><span>{{ p.label }}</span><span class="tabular-nums">{{ rowAmount(p) }}</span></li>
            </ul>
          </template>
          <NuxtLink v-if="isMember" to="/usage" :class="openButton" data-testid="label-my-part">Label my part of it</NuxtLink>
        </KitCard>
    </div>

    <KitDrawer :open="drawer === 'people'" title="People and sessions" @close="drawer = null">
      <ProjectPeopleDetail ref="people" :data="data" :me="me" :title="peopleTitle" :base="base" :window-params="windowParams" :list-totals="listTotals" :ask-window="askWindow" />
    </KitDrawer>
    <KitDrawer :open="drawer === 'tools'" title="Models and details" @close="drawer = null">
      <ProjectTools v-if="o" :tools="o.by_tool" :base="base" :window-query="{ month: o.frame.closed_month }" :from="o.frame.from" :m365-sessions="data.m365_sessions" :period-word="periodWord" />
    </KitDrawer>
  </div>
</template>
