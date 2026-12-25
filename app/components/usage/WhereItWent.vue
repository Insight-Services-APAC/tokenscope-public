<script setup lang="ts">
import { computed, ref, watch } from 'vue'
import KitCard from '../kit/KitCard.vue'
import KitDrawer from '../kit/KitDrawer.vue'
import KitExplorer from '../kit/KitExplorer.vue'
import DayPanel from './DayPanel.vue'
import { ACTION, dayWords, type CubeDimName, type Label } from './my-usage'
import { CUBE_NONE, foldCube } from '#shared/usage/cube'
import type { SpendCube } from '#shared/schemas/my-month'

const props = defineProps<{ cube: SpendCube; mine: readonly string[] }>()
const emit = defineEmits<{ sessions: [by: CubeDimName, row: Label]; 'open-month': [month: string]; tool: [key: string]; activity: [name: string] }>()

const by = ref<CubeDimName>('project')
const picked = ref<string | null>(null)
const day = ref<string | null>(null)
const monthly = computed(() => props.cube.axis === 'month')
const chosen = computed(() => {
  const rows = foldCube(props.cube, by.value)
  return rows.find((r) => r.key === picked.value) ?? rows[0] ?? null
})
const named = computed(() => !!chosen.value && chosen.value.key !== CUBE_NONE)
watch(() => props.cube.points.join(), () => (day.value = null))

function select(_index: number, point: string) {
  if (monthly.value) emit('open-month', point)
  else day.value = point
}
const selected = computed(() => (day.value ? props.cube.points.indexOf(day.value) : null))
</script>

<template>
  <KitCard>
    <KitExplorer v-model:by="by" v-model:picked="picked" heading="Where it went" whose="all my use" wrap-labels :cube="cube" clickable :selected="selected" @select-point="select">
      <template #actions>
        <div v-if="chosen" class="flex flex-wrap items-center gap-2 print:hidden">
          <span v-if="monthly" class="text-[13px] text-carbon-3">Click a month to open it</span>
          <NuxtLink v-if="by === 'project' && named && mine.includes(chosen.key)" :to="`/projects/${chosen.key}`" :class="ACTION" data-testid="project-page">Project page</NuxtLink>
          <button v-if="!monthly && by === 'tool'" type="button" :class="ACTION" data-testid="tool-details-open" @click="emit('tool', chosen.key)">Tool details</button>
          <button v-if="!monthly && by === 'kind' && named" type="button" :class="ACTION" data-testid="activity-open" @click="emit('activity', chosen.key)">How it broke down</button>
          <button v-if="!monthly" type="button" class="font-semibold text-brand-harmony" data-testid="see-sessions" @click="emit('sessions', by, chosen)">See these sessions ↓</button>
        </div>
      </template>
    </KitExplorer>
    <KitDrawer :open="day !== null" :title="day ? dayWords(day) : ''" @close="day = null">
      <DayPanel v-if="day" :day="day" :still-filling="day === cube.partial" @close="day = null" />
    </KitDrawer>
  </KitCard>
</template>
