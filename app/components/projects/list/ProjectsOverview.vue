<script setup lang="ts">
import { computed } from 'vue'
import KitCard from '../../kit/KitCard.vue'
import KitBudgetBar from '../../kit/KitBudgetBar.vue'
import KitStatePill from '../../kit/KitStatePill.vue'
import { kitUsd } from '../../kit/format'
import { STAND_KEYS, projectsTotal, type ProjectRow, type StandKey } from './model'

const props = defineProps<{ rows: ProjectRow[]; stands: ProjectRow[]; month: string }>()
const filter = defineModel<StandKey | null>('filter', { default: null })

const total = computed(() => projectsTotal(props.rows))
const countOf = (key: StandKey) => props.stands.filter((r) => r.standing.state === key).length
</script>

<template>
  <KitCard :title="`All my projects, ${month}`" data-testid="projects-total">
    <KitBudgetBar :used="total.used" :budget="total.budget" :forecast="total.forecast" :at-least="total.atLeast" budget-label="Budgets" />
    <p v-if="total.unbudgeted > 0" class="mt-2 text-[13px] text-carbon-3" data-testid="projects-total-unbudgeted">
      Plus {{ kitUsd(total.unbudgeted) }} on projects with no budget
    </p>
  </KitCard>
  <KitCard title="Where they stand" data-testid="projects-stand">
    <div class="grid grid-cols-2 gap-2 pt-1">
      <button
        v-for="key in STAND_KEYS"
        :key="key"
        type="button"
        class="flex items-center justify-between gap-2 rounded-lg px-2 py-2 enabled:hover:bg-paper disabled:opacity-50 aria-pressed:bg-brand-harmony-sheer"
        :aria-pressed="filter === key"
        :disabled="countOf(key) === 0"
        :data-testid="`projects-stand-${key}`"
        @click="filter = filter === key ? null : key"
      >
        <KitStatePill :state="key" />
        <b class="tabular-nums">{{ countOf(key) }}</b>
      </button>
    </div>
  </KitCard>
</template>
