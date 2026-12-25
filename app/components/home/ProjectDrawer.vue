<script setup lang="ts">
import { computed } from 'vue'
import KitAtLeast from '../kit/KitAtLeast.vue'
import KitBars from '../kit/KitBars.vue'
import KitDrawer from '../kit/KitDrawer.vue'
import KitMonthLine from '../kit/KitMonthLine.vue'
import KitStatePill from '../kit/KitStatePill.vue'
import { kitFloorUsd, kitUsd } from '../kit/format'
import { toolColour } from '../usage/tool-colours'
import type { MonthPace, ProjectView } from './project-views'
import type { SpendCube } from '#shared/schemas/my-month'
import { CUBE_NONE, foldCube, type CubeDim } from '#shared/usage/cube'

const props = defineProps<{ project: ProjectView | null; cube: SpendCube; month: string; pace: MonthPace; partial: boolean }>()
defineEmits<{ close: [] }>()

function rowsOf(by: CubeDim) {
  const code = props.project?.code
  if (!code) return []
  return foldCube(props.cube, by, { project: code })
    .filter((r) => r.usd > 0 || r.at_least)
    .map((r) => ({
      ...r,
      colour: by === 'tool' ? toolColour(r.key) : by === 'kind' && r.key === CUBE_NONE ? 'var(--line-past)' : 'var(--use)',
    }))
}
const tools = computed(() => rowsOf('tool'))
const models = computed(() => rowsOf('model'))
const kinds = computed(() => rowsOf('kind'))
const over = computed(() => props.project?.state === 'over-part' || props.project?.state === 'heading-over')
const diff = computed(() => {
  const p = props.project
  if (!p || p.forecast === null || p.part === null) return null
  const d = p.forecast - p.part
  return d > 0 ? `${kitUsd(d)} over my part` : `${kitUsd(-d)} to spare`
})
</script>

<template>
  <KitDrawer :open="project !== null" :title="project?.name ?? ''" @close="$emit('close')">
    <div v-if="project" data-testid="project-drawer">
      <p class="text-3xl font-bold tracking-tight">
        <template v-if="project.atLeast && project.used <= 0">No price yet</template>
        <template v-else>{{ project.atLeast ? kitFloorUsd(project.used) : kitUsd(project.used) }}<KitAtLeast v-if="project.atLeast" /></template>
        <span class="ml-1 text-base font-medium tracking-normal text-carbon-3">{{ project.part === null ? 'no budget' : `of my ${kitUsd(project.part)}` }}</span>
      </p>
      <div class="mt-2 flex flex-wrap items-center justify-between gap-2">
        <KitStatePill v-if="project.state" :state="project.state" />
        <NuxtLink :to="`/projects/${project.code}`" class="ml-auto rounded-lg bg-brand-harmony px-3.5 py-2 text-sm font-semibold text-white hover:opacity-90" data-testid="drawer-project-page">Go to project page <span aria-hidden="true">›</span></NuxtLink>
      </div>
      <p v-if="diff" class="mt-3 text-carbon-2">Heading for <b>{{ kitUsd(project.forecast!) }}</b>, {{ diff }}</p>
      <KitMonthLine
        compact
        :month="month"
        :days="project.series"
        :days-in-month="pace.daysInMonth"
        :partial-last="partial"
        :forecast="project.forecast"
        :budget="project.part"
        budget-label="My part"
        :at-least="project.atLeast"
      />
      <p v-if="project.equalSplit" class="mt-2 text-[13px] text-carbon-3" data-testid="drawer-equal-split">Nobody set an amount for me, so the budget is split equally. The project manager can set one.</p>

      <p v-if="!tools.length" class="mt-4 text-carbon-3">Nothing recorded on this project this month.</p>
      <template v-else>
        <h3 class="mt-5 text-[15px] font-bold">My tools here</h3>
        <KitBars :rows="tools" label="My tools here" />
        <h3 class="mt-4 text-[15px] font-bold">Models</h3>
        <KitBars :rows="models" label="Models" />
        <h3 class="mt-4 text-[15px] font-bold">What it was for</h3>
        <KitBars :rows="kinds" label="What it was for" />
      </template>

      <div class="mt-5 flex flex-wrap gap-2">
        <NuxtLink v-if="over" :to="`/projects/${project.code}`" class="rounded-lg border border-rule bg-white px-3 py-1.5 text-sm font-semibold text-brand-harmony hover:bg-brand-harmony-sheer" data-testid="drawer-ask">Ask for budget</NuxtLink>
        <NuxtLink :to="`/usage?project=${encodeURIComponent(project.code)}#sessions`" class="rounded-lg border border-rule bg-white px-3 py-1.5 text-sm font-semibold text-carbon hover:bg-paper" data-testid="drawer-sessions">My sessions here</NuxtLink>
      </div>
    </div>
  </KitDrawer>
</template>
