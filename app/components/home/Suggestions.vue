<script setup lang="ts">
import KitCard from '../kit/KitCard.vue'
import KitSuggestion from '../kit/KitSuggestion.vue'
import { useSortMyWork } from '../../composables/useSortMyWork'
import type { Suggestion } from './pick-suggestions'

defineProps<{ suggestions: readonly Suggestion[]; needs: string | null }>()

const sortWork = useSortMyWork()

function act(s: Suggestion) {
  if (s.sort) sortWork.open(s.sort)
  else if (s.to) void navigateTo(s.to)
}
</script>

<template>
  <KitCard title="What I can do" data-testid="suggestions">
    <template #actions>
      <button type="button" class="rounded-lg border border-rule bg-white px-3 py-1.5 text-[13px] font-semibold text-carbon hover:bg-paper" data-testid="sort-my-work" @click="sortWork.open()">
        Sort my work
      </button>
    </template>
    <!-- why(invariant): the region is there before its words, so a screen reader announces them when the last source has answered. -->
    <p role="status" class="text-carbon-3" data-testid="needs-you">{{ suggestions.length ? '' : (needs ?? '') }}</p>
    <div v-if="suggestions.length" class="grid grid-cols-1 gap-3 lg:grid-cols-[repeat(var(--n),minmax(0,1fr))]" :style="{ '--n': suggestions.length }">
      <KitSuggestion v-for="s in suggestions" :key="s.key" :title="s.title" :detail="s.detail" :action="s.action" :data-testid="`suggestion-${s.key}`" @action="act(s)" />
    </div>
  </KitCard>
</template>
