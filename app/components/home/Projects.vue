<script setup lang="ts">
import { computed, ref } from 'vue'
import KitAtLeast from '../kit/KitAtLeast.vue'
import KitCard from '../kit/KitCard.vue'
import KitMonthLine from '../kit/KitMonthLine.vue'
import KitStatePill from '../kit/KitStatePill.vue'
import KitSwitch from '../kit/KitSwitch.vue'
import { CLICK_CARD, CLICK_NAME, CLICK_ROW } from '../kit/clickable'
import { hatch, kitAmount, kitFloorUsd, kitUsd } from '../kit/format'
import ProjectDrawer from './ProjectDrawer.vue'
import { PROJECT_VIEW_OPTIONS, useProjectView } from '../../composables/useProjectView'
import type { MonthPace, ProjectView } from './project-views'
import type { SpendCube } from '#shared/schemas/my-month'

const props = defineProps<{ projects: readonly ProjectView[]; cube: SpendCube; month: string; pace: MonthPace; partial: boolean }>()

const mine = computed(() => props.projects.filter((p) => p.onIt))
// why(invariant): money on projects the person is not on is named in one line, so the month adds up without a card they cannot act on.
const elsewhere = computed(() => {
  const list = props.projects.filter((p) => !p.onIt)
  if (!list.length) return null
  const cents = list.reduce((sum, p) => sum + Math.round(p.used * 100), 0)
  const names = list.length > 3 ? `${list.length} projects` : list.map((p) => p.name).join(', ')
  return { amount: kitAmount(cents / 100, list.some((p) => p.atLeast)), names }
})
const view = useProjectView('home', () => mine.value.length)

const openCode = ref<string | null>(null)
const open = computed(() => mine.value.find((p) => p.code === openCode.value) ?? null)

const columns = computed(() => (mine.value.length === 4 ? 2 : Math.min(3, Math.max(1, mine.value.length))))
const scale = computed(() => Math.max(1, ...mine.value.map((p) => Math.max(p.forecast ?? 0, p.used, p.part ?? 0))) * 1.01)
const pct = (v: number) => (v / scale.value) * 100

function say(p: ProjectView): string | null {
  if (p.forecast === null || p.part === null) return null
  const d = p.forecast - p.part
  return d > 0 ? `${kitUsd(d)} over` : `${kitUsd(-d)} to spare`
}
const EQUAL = 'Nobody set an amount for me, so the budget is split equally'
const partTitle = (p: ProjectView) => (p.part === null ? undefined : `I used ${kitUsd(p.used)}, my part is ${kitUsd(p.part)}${p.equalSplit ? `\n${EQUAL}` : ''}`)
</script>

<template>
  <KitCard title="My projects" data-testid="my-projects">
    <template #actions>
      <KitSwitch v-if="mine.length" v-model="view" :options="PROJECT_VIEW_OPTIONS" label="How projects are shown" />
    </template>

    <p v-if="!mine.length" class="text-carbon-2" data-testid="no-projects">
      I am not on a project yet.
      <NuxtLink to="/projects/request" class="font-semibold text-brand-harmony hover:underline">Ask for one</NuxtLink>
      or ask a project manager to add me.
    </p>

    <div v-else-if="view === 'details'" class="grid grid-cols-1 gap-4 md:grid-cols-2 xl:grid-cols-[repeat(var(--n),minmax(0,1fr))]" :style="{ '--n': columns }" data-testid="project-cards">
      <div v-for="p in mine" :key="p.code" class="relative flex min-w-0 flex-col rounded-xl border border-calm-2 px-4 py-3.5" :class="CLICK_CARD" :data-testid="`project-${p.code}`">
        <div class="flex items-center gap-2">
          <button type="button" class="min-w-0 truncate text-left font-bold after:absolute after:inset-0" :class="CLICK_NAME" @click="openCode = p.code">{{ p.name }}</button>
          <span v-if="p.manages" class="whitespace-nowrap rounded-md bg-brand-harmony-sheer px-1.5 text-xs font-semibold text-brand-harmony">I manage</span>
          <span v-if="p.ended" class="whitespace-nowrap rounded-md bg-calm-2 px-1.5 text-xs font-semibold text-carbon-2">Ended</span>
          <KitStatePill v-if="p.state" :state="p.state" class="ml-auto" />
        </div>
        <p class="mt-1 text-2xl font-bold tracking-tight" :title="partTitle(p)">
          <template v-if="p.atLeast && p.used <= 0">No price yet</template>
          <template v-else>{{ p.atLeast ? kitFloorUsd(p.used) : kitUsd(p.used) }}<KitAtLeast v-if="p.atLeast" /></template>
          <span class="ml-1 text-sm font-medium tracking-normal text-carbon-3">{{ p.part === null ? 'no budget' : `of ${kitUsd(p.part)}` }}</span>
        </p>
        <div class="relative z-10 cursor-pointer" @click="openCode = p.code">
          <KitMonthLine
            compact
            :month="month"
            :days="p.series"
            :days-in-month="pace.daysInMonth"
            :partial-last="partial"
            :forecast="p.forecast"
            :budget="p.part"
            budget-label="My part"
            :at-least="p.atLeast"
          />
        </div>
        <p v-if="say(p)" class="mb-2.5 text-sm text-carbon-2">Heading for <b>{{ kitUsd(p.forecast!) }}</b>, {{ say(p) }}</p>
        <div v-if="p.tools.length" class="mt-auto flex h-2.5 gap-0.5 overflow-hidden rounded-sm" aria-hidden="true">
          <span v-for="t in p.tools" :key="t.key" class="block" :style="{ flex: t.usd, background: t.colour }" />
        </div>
        <ul v-if="p.tools.length" class="mt-1.5 flex flex-wrap justify-between gap-x-4 text-[13px] text-carbon-2">
          <li v-for="t in p.tools" :key="t.key" class="flex items-center gap-1.5">
            <span class="h-3 w-3 rounded-sm" :style="{ background: t.colour }" aria-hidden="true" />
            {{ t.label }} <b>{{ kitUsd(t.usd) }}</b>
          </li>
        </ul>
        <div class="mt-3 border-t border-calm-2 pt-2 text-right">
          <NuxtLink :to="`/projects/${p.code}`" class="relative z-10 text-sm font-semibold text-brand-harmony hover:underline" :data-testid="`project-page-${p.code}`">Project page <span aria-hidden="true">›</span></NuxtLink>
        </div>
      </div>
    </div>

    <div v-else class="min-w-0">
      <div class="hidden grid-cols-[minmax(0,17rem)_minmax(0,1fr)_5rem_5rem_5rem_9.5rem_7.5rem] gap-x-4 border-b border-calm-2 pb-1 text-xs text-carbon-3 lg:grid" aria-hidden="true">
        <span>Project</span><span /><span class="text-right">Used</span><span class="text-right">Month end</span><span class="text-right">My part</span><span /><span />
      </div>
    <ul data-testid="project-rows">
      <li
        v-for="p in mine"
        :key="p.code"
        class="relative grid grid-cols-[minmax(0,1fr)_auto] items-center gap-x-4 gap-y-1 border-t border-calm-2 py-2 first:border-t-0 lg:grid-cols-[minmax(0,17rem)_minmax(0,1fr)_5rem_5rem_5rem_9.5rem_7.5rem]"
        :class="CLICK_ROW"
        :data-testid="`project-${p.code}`"
      >
        <span class="flex min-w-0 items-center gap-2">
          <button type="button" class="min-w-0 truncate text-left font-semibold after:absolute after:inset-0" :class="CLICK_NAME" :title="partTitle(p)" @click="openCode = p.code">{{ p.name }}</button>
          <span v-if="p.manages" class="whitespace-nowrap rounded-md bg-brand-harmony-sheer px-1.5 text-xs font-semibold text-brand-harmony">I manage</span>
          <span v-if="p.ended" class="whitespace-nowrap rounded-md bg-calm-2 px-1.5 text-xs font-semibold text-carbon-2">Ended</span>
        </span>
        <span class="relative col-span-2 block h-2.5 rounded-sm bg-track lg:col-span-1" aria-hidden="true">
          <span class="absolute inset-y-0 left-0 flex gap-px overflow-hidden rounded-sm" :style="{ width: `${pct(p.used)}%` }">
            <span v-for="t in p.tools" :key="t.key" class="block" :style="{ flex: t.usd, background: t.colour }" />
          </span>
          <span v-if="p.forecast !== null && p.forecast > p.used" class="absolute inset-y-0" :style="{ left: `${pct(p.used)}%`, width: `${pct(p.forecast - p.used)}%`, background: hatch('var(--hatch)', 'var(--hatch-bg)') }" />
          <span v-if="p.part !== null" class="absolute -inset-y-1 -ml-px w-0.5 bg-carbon" :style="{ left: `${pct(p.part)}%` }" />
        </span>
        <span class="text-right font-semibold"><span class="sr-only">Used </span>{{ p.atLeast && p.used <= 0 ? 'No price yet' : (p.atLeast ? kitFloorUsd(p.used) : kitUsd(p.used)) }}<KitAtLeast v-if="p.atLeast && p.used > 0" /></span>
        <span class="hidden text-right text-carbon-2 lg:block"><span class="sr-only">Month end </span>{{ p.forecast === null ? '' : kitUsd(p.forecast) }}</span>
        <span class="hidden text-right text-carbon-2 lg:block"><span class="sr-only">My part </span>{{ p.part === null ? 'none' : kitUsd(p.part) }}</span>
        <span class="justify-self-end"><KitStatePill v-if="p.state" :state="p.state" /></span>
        <NuxtLink :to="`/projects/${p.code}`" class="relative z-10 justify-self-end whitespace-nowrap text-sm font-semibold text-brand-harmony hover:underline" :data-testid="`project-page-${p.code}`">Project page <span aria-hidden="true">›</span></NuxtLink>
      </li>
    </ul>
    </div>

    <p v-if="elsewhere" class="mt-3 text-[13px] text-carbon-2" data-testid="projects-elsewhere">
      On projects I am not a member of: {{ elsewhere.amount }} ({{ elsewhere.names }}).
      <NuxtLink to="/usage" class="font-semibold text-brand-harmony hover:underline">See my usage</NuxtLink>
    </p>

    <ProjectDrawer :project="open" :cube="cube" :month="month" :pace="pace" :partial="partial" @close="openCode = null" />
  </KitCard>
</template>
