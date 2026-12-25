<script setup lang="ts">
import { computed, ref } from 'vue'
import type { ProjectCard } from '#shared/schemas/usage'
import { fmtUsd, fmtUtcDay } from '../../../composables/useFormat'
import TotalsFreshnessChip from '../TotalsFreshnessChip.vue'

const props = defineProps<{ projects: ProjectCard[]; period: string }>()

const withSpend = computed(() => props.projects.filter((p) => Number(p.mtd_cost_usd) > 0))
const quiet = computed(() => props.projects.filter((p) => !(Number(p.mtd_cost_usd) > 0)).sort((a, b) => a.code.localeCompare(b.code, 'en')))
const open = ref(false)
const endedOn = (p: ProjectCard) => (p.end_date ? `ended ${fmtUtcDay(p.last_day ?? p.end_date, { year: true })}` : 'ended')
</script>

<template>
  <ul v-if="withSpend.length" class="mt-4 divide-y divide-calm-2 border-y border-calm-2" data-testid="projects-ended-spend">
    <li v-for="p in withSpend" :key="p.id">
      <NuxtLink :to="`/projects/${encodeURIComponent(p.code)}`" class="flex flex-wrap items-center gap-x-3 gap-y-1 py-2.5 text-sm hover:bg-paper" :data-testid="`project-ended-spend-${p.code}`">
        <span class="font-semibold text-carbon">{{ p.display_name }}</span>
        <span class="font-mono text-[11px] text-carbon-3">{{ p.code }}</span>
        <span class="text-[12.5px] text-carbon-2">ended, {{ p.lower_bound || p.dollars_incomplete ? 'at least ' : '' }}{{ fmtUsd(p.mtd_cost_usd) }} {{ period }}</span>
        <TotalsFreshnessChip :freshness="p.totals_freshness" />
        <span class="ml-auto text-[12px] font-semibold text-brand-harmony">Project page ›</span>
      </NuxtLink>
    </li>
  </ul>
  <section v-if="quiet.length" class="mt-4" data-testid="projects-ended-fold">
    <button type="button" class="text-sm font-semibold text-brand-harmony hover:underline" :aria-expanded="open" data-testid="projects-ended-toggle" @click="open = !open">
      {{ open ? '▾' : '▸' }} Ended projects ({{ quiet.length }})
    </button>
    <ul v-if="open" class="mt-2 divide-y divide-calm-2 border-y border-calm-2">
      <li v-for="p in quiet" :key="p.id">
        <NuxtLink :to="`/projects/${encodeURIComponent(p.code)}`" class="flex flex-wrap items-center gap-x-3 gap-y-1 py-2.5 text-sm hover:bg-paper" :data-testid="`project-ended-${p.code}`">
          <span class="font-semibold text-carbon">{{ p.display_name }}</span>
          <span class="font-mono text-[11px] text-carbon-3">{{ p.code }}</span>
          <span class="text-[12.5px] text-carbon-2">{{ endedOn(p) }}</span>
          <span class="ml-auto text-[12px] font-semibold text-brand-harmony">Project page ›</span>
        </NuxtLink>
      </li>
    </ul>
  </section>
</template>
