<script setup lang="ts">
import { computed } from 'vue'
import KitCard from '../kit/KitCard.vue'
import KitMeter from '../kit/KitMeter.vue'
import { kitUsd } from '../kit/format'
import { ACTION } from './my-usage'
import { coveredShares, cubeTotal } from '#shared/usage/cube'
import type { SpendCube } from '#shared/schemas/my-month'
import { OVER_ALLOWANCE_NOTHING_TO_DO } from '#shared/usage/usage-sentence'

const props = defineProps<{
  cube: SpendCube
  monthName: string
  // why(invariant): how many sessions have none, when the list is unfiltered and so counts the whole month.
  noProjectSessions?: number | null
  noKindSessions?: number | null
  overQuiet?: boolean
  // why(invariant): groups of labels put on for the person and not yet checked; none shows no row.
  toCheck?: number
  // why(invariant): the allowance ask in one line: how far over, and whether only a project's manager can move it.
  overUsd?: number | null
  askFor?: 'assign' | 'join' | null
}>()
const emit = defineEmits<{ sort: []; label: []; check: [] }>()

// why(invariant): a meter says 100% only when nothing remains; a part of a cent is nothing.
function meter(share: number, rest: number) {
  const left = Math.round(rest * 100) > 0
  const value = left ? Math.min(0.99, share) : 1
  return { share: value, text: `${Math.round(value * 100)}%`, left }
}

const meters = computed(() => {
  const covered = coveredShares(props.cube)
  const noProject = cubeTotal(props.cube, { project: null }).usd
  const noKind = cubeTotal(props.cube, { kind: null }).usd
  return {
    project: { ...meter(covered.project, noProject), usd: noProject },
    kind: { ...meter(covered.kind, noKind), usd: noKind },
  }
})

const sessions = (n: number | null | undefined) => (n ? ` in ${n} ${n === 1 ? 'session' : 'sessions'}` : '')
</script>

<template>
  <KitCard :title="`Do I know what ${monthName} was for?`">
    <KitMeter
      label="On a project"
      :detail="meters.project.left ? `${kitUsd(meters.project.usd)}${sessions(noProjectSessions)} is not${overUsd ? `, ${kitUsd(overUsd)} over my allowance` : ''}` : 'All done'"
      :share="meters.project.share"
      :value="meters.project.text"
      :action="meters.project.left ? 'Sort it' : undefined"
      colour="color-mix(in srgb, var(--rag-green) 55%, white)"
      @action="emit('sort')"
    />
    <p v-if="askFor" class="mb-1 text-[13px] text-carbon-2" data-testid="allowance-ask-for">
      {{ askFor === 'join' ? "To join a project I ask its manager, or" : "I ask a project's manager to assign my usage, or" }}
      <NuxtLink to="/projects/request" :class="ACTION">ask for a new project</NuxtLink>
    </p>
    <KitMeter
      label="Has a kind of work"
      :detail="meters.kind.left ? `${kitUsd(meters.kind.usd)}${sessions(noKindSessions)} has no label yet` : 'All done'"
      :share="meters.kind.share"
      :value="meters.kind.text"
      :action="meters.kind.left ? 'Label it' : undefined"
      colour="color-mix(in srgb, var(--rag-green) 55%, white)"
      @action="emit('label')"
    />
    <div v-if="toCheck" class="flex items-center justify-between gap-4 border-t border-calm-2 py-2" data-testid="labelled-for-me">
      <span class="min-w-0">Labelled for me<span class="block text-[13px] text-carbon-3">{{ toCheck }} {{ toCheck === 1 ? 'group' : 'groups' }} to check</span></span>
      <button type="button" :class="ACTION" data-testid="labelled-check" @click="emit('check')">Check</button>
    </div>
    <p v-if="overQuiet" class="mt-1 text-[13px] text-carbon-2" data-testid="over-allowance-quiet">{{ OVER_ALLOWANCE_NOTHING_TO_DO }}</p>
  </KitCard>
</template>
