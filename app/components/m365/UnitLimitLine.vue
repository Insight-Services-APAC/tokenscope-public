<script setup lang="ts">
import { computed } from 'vue'
import PreviewBadge from './PreviewBadge.vue'
import InfoDot from '../ui/InfoDot.vue'
import { useM365 } from '../../composables/useM365'
import { fmtUtcDay } from '../../composables/useFormat'

interface Body {
  month: string
  count: { asOf: string; partial: boolean; atOrOver: number; onProjectWithBudgetLeft: number; notCountedMixed: number } | null
}

const props = defineProps<{ unitId: string }>()
const { data, absent, ready } = useM365<Body>(
  computed(() => `/api/v1/m365/limits/units/${props.unitId}`).value,
)
const c = computed(() => (ready.value && !absent.value ? (data.value?.count ?? null) : null))
const people = (n: number) => `${n} ${n === 1 ? 'person' : 'people'}`
</script>

<template>
  <p v-if="c" class="text-[12.5px] text-carbon-2 flex flex-wrap items-center gap-x-2 gap-y-1 mb-3" data-testid="m365-unit-limit-line">
    <span class="inline-block w-2 h-2 rounded-full" style="background: var(--lane-m365)" aria-hidden="true" />
    <span>
      {{ people(c.atOrOver) }} at or over their Microsoft 365 Copilot limit by TokenScope's count, as of {{ fmtUtcDay(c.asOf) }}<template v-if="c.atOrOver">; {{ c.onProjectWithBudgetLeft }} of them {{ c.onProjectWithBudgetLeft === 1 ? 'is' : 'are' }} on a project with budget left</template>.
      <template v-if="c.notCountedMixed"> {{ people(c.notCountedMixed) }} not counted: mixed limits.</template>
      <template v-if="c.partial"> Partial: only limits set for everyone are counted, because TokenScope could not read who is in the groups the other limits cover.</template>
    </span>
    <InfoDot label="About this count">
      TokenScope counts each person's credits this month against the lowest limit of the spending
      policies that cover them. Microsoft decides who is actually stopped; each person sees
      Microsoft's own figure on their My usage page.
    </InfoDot>
    <PreviewBadge />
  </p>
</template>
