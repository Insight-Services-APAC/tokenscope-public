<script setup lang="ts">
import type { ProjectAgentsResponse } from '#shared/agent-cost/project-section'
import { fmtUsd } from '../../composables/useFormat'
import { codexUsdText } from '../ai-budget/view-state'
import AgentPartsBars from './AgentPartsBars.vue'

defineProps<{ agents: ProjectAgentsResponse }>()
</script>

<template>
  <section aria-label="Agents on this project" data-testid="project-agents">
    <h2 class="text-[17px] font-extrabold text-carbon mb-1">What {{ agents.this_month.agents.length > 1 ? 'do these agents' : 'does this agent' }} cost in AI: to run, to build, to support?</h2>
    <p class="text-[19px] leading-snug font-semibold text-carbon max-w-[900px] mb-1" data-testid="agents-headline">{{ agents.headline }}</p>
    <ul v-if="agents.incomplete.length" class="list-disc pl-5 text-[13px] font-semibold text-rag-amber mb-3" data-testid="agents-incomplete">
      <li v-for="r in agents.incomplete" :key="r">{{ r }}</li>
    </ul>
    <div class="grid gap-4 lg:grid-cols-3 mt-3">
      <UiCard class="lg:col-span-2" data-testid="agents-bars-card">
        <UiEyebrow>By month, in parts, against the budget</UiEyebrow>
        <div class="mt-2"><AgentPartsBars :months="agents.months" /></div>
        <p v-if="agents.first_day_label" class="text-[12px] text-carbon-2 mt-2" data-testid="agents-first-day">{{ agents.first_day_label }}</p>
      </UiCard>
      <UiCard data-testid="agents-table-card">
        <UiEyebrow>Every agent, {{ agents.this_month.label }}</UiEyebrow>
        <table class="w-full text-sm mt-2">
          <thead>
            <tr class="text-left text-carbon-2 text-[12px]">
              <th scope="col" class="font-semibold">Agent</th>
              <th scope="col" class="font-semibold text-right">Run cost</th>
            </tr>
          </thead>
          <tbody>
            <tr v-for="a in agents.this_month.agents" :key="a.id" :data-testid="`agent-row-${a.id}`">
              <th scope="row" class="text-left font-normal py-1">
                {{ a.name }}
                <span class="block text-[12px] text-carbon-2" :title="a.foundry_resource_id">{{ a.kind_label }}{{ a.foundry_resource ? `, ${a.foundry_resource}` : '' }}</span>
              </th>
              <td class="text-right tabular-nums align-top py-1">
                <span v-if="a.no_per_agent_figure" class="italic text-carbon-2" data-testid="agent-no-figure">No per-agent figure</span>
                <span v-else-if="a.usd_gap === 'all'" class="italic text-carbon-2" data-testid="agent-no-usd">No USD figure yet</span>
                <template v-else-if="a.usd_gap === 'some'">
                  <span data-testid="agent-at-least">At least {{ fmtUsd(a.run_usd) }}</span>
                  <span class="block text-[12px] text-carbon-2 font-normal">Some days have no USD figure</span>
                </template>
                <template v-else>{{ fmtUsd(a.run_usd) }}</template>
              </td>
            </tr>
            <tr class="border-t border-calm-2" data-testid="agents-people-row">
              <th scope="row" class="text-left font-normal py-1">People's AI work on this project</th>
              <td class="text-right tabular-nums py-1">{{ codexUsdText(Number(agents.this_month.people_usd), agents.this_month.people_lower_bound) }}</td>
            </tr>
            <tr class="font-semibold" data-testid="agents-total-row">
              <th scope="row" class="text-left py-1">Project total</th>
              <td class="text-right tabular-nums py-1">
                <template v-if="agents.this_month.total_usd !== null">{{ fmtUsd(agents.this_month.total_usd) }}</template>
                <span v-else class="text-rag-amber font-semibold">Incomplete</span>
              </td>
            </tr>
          </tbody>
        </table>
        <p class="text-[12px] text-carbon-2 mt-2">The people's figure is one number for the whole project. It is not split across agents.</p>
      </UiCard>
    </div>
    <ul class="list-none p-0 mt-3 space-y-1 text-[12.5px] text-carbon-2" data-testid="agents-notes">
      <li v-for="n in agents.notes" :key="n">{{ n }}</li>
    </ul>
  </section>
</template>
