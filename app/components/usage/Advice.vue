<script setup lang="ts">
import { ref } from 'vue'
import InfoDot from '../ui/InfoDot.vue'
import InsightTrials from './InsightTrials.vue'
import UsageMyCampaigns from './MyCampaigns.vue'
import RecapNotice from './RecapNotice.vue'
import { fmtUsd } from '../../composables/useFormat'
import type { ConsumptionResp } from './types'

defineProps<{ usage: ConsumptionResp; firstName: string }>()
const emit = defineEmits<{ changed: [] }>()

const GROUP_LABEL: Record<string, string> = {
  'tool-mastery': 'Tool mastery',
  'context-management': 'Context management',
  'session-hygiene': 'Session hygiene',
}
const trying = ref<string | null>(null)
async function startTrial(id: string) {
  trying.value = id
  try {
    await $fetch(`/api/v1/me/insights/${id}/try`, { method: 'POST' })
    emit('changed')
  } finally {
    trying.value = null
  }
}
async function stopTrial(id: string) {
  trying.value = id
  try {
    await $fetch(`/api/v1/me/insights/${id}/try`, { method: 'DELETE' })
    emit('changed')
  } finally {
    trying.value = null
  }
}
const dismissing = ref<string | null>(null)
async function dismiss(id: string) {
  dismissing.value = id
  try {
    await $fetch(`/api/v1/me/insights/${id}/ack`, { method: 'POST' })
    emit('changed')
  } finally {
    dismissing.value = null
  }
}
</script>

<template>
  <div class="space-y-4">
          <InsightTrials v-if="usage.trials?.length" :trials="usage.trials" :stopping="trying" @stop="stopTrial" />
          <UsageMyCampaigns />
          <UiCard v-if="usage.insights.length" accent="vision" data-testid="insights-card">
            <UiEyebrow>Observed in your usage</UiEyebrow>
            <p class="text-[11px] text-carbon-3 mt-1 mb-3">
              Patterns from your own last 28 days
              <InfoDot label="About these insights">
                Entirely optional and dismissible. Your organisation's Admins and FinOps team can see your
                practice insights, and each time they open them it is recorded. A manager's reports never
                show them.
              </InfoDot>
            </p>
            <div class="space-y-3">
              <div
                v-for="f in usage.insights"
                :key="f.id"
                class="rounded-lg border border-calm-2 bg-white/70 px-4 py-3"
                :data-testid="`insight-${f.id}`"
              >
                <div class="flex items-start justify-between gap-3">
                  <div class="min-w-0">
                    <div class="flex items-center gap-2">
                      <span
                        class="inline-block w-2 h-2 rounded-full shrink-0"
                        :class="f.severity === 'medium' ? 'bg-rag-amber' : 'bg-cloud'"
                        aria-hidden="true"
                      />
                      <span class="text-[10px] font-bold uppercase tracking-wide text-carbon-3">
                        {{ GROUP_LABEL[f.group] ?? f.group }}
                      </span>
                      <UiBadge v-if="f.estimated_monthly_savings_usd" kind="zeal">
                        ~{{ fmtUsd(f.estimated_monthly_savings_usd) }}/mo if changed
                      </UiBadge>
                    </div>
                    <p class="text-sm text-carbon mt-1.5">{{ f.headline }}</p>
                    <p class="text-[11px] text-carbon-3 mt-1">
                      Levers:
                      <NuxtLink
                        v-for="lever in f.related_levers"
                        :key="lever"
                        :to="`/usage/playbook#${lever}`"
                        class="underline mr-1.5"
                      >{{ lever }}</NuxtLink>
                    </p>
                  </div>
                  <div class="flex flex-col items-end gap-1 shrink-0">
                    <UiButton
                      kind="secondary"
                      size="sm"
                      :disabled="trying === f.id"
                      :data-testid="`try-${f.id}`"
                      @click="startTrial(f.id)"
                    >
                      I'm trying this
                    </UiButton>
                    <UiButton
                      kind="ghost"
                      size="sm"
                      :disabled="dismissing === f.id"
                      :data-testid="`dismiss-${f.id}`"
                      @click="dismiss(f.id)"
                    >
                      Dismiss
                    </UiButton>
                  </div>
                </div>
              </div>
            </div>
          </UiCard>
          <UiCard v-else data-testid="insights-empty">
            <UiEyebrow>Observed in your usage</UiEyebrow>
            <p class="text-sm text-carbon-2 mt-2">
              <template v-if="usage.trials?.length">Nothing else to flag in your last 28 days.</template>
              <template v-else>Nothing to flag in your last 28 days: your usage patterns look healthy.</template> The
              <NuxtLink to="/usage/playbook" class="underline">playbook</NuxtLink> is there if you're curious.
            </p>
          </UiCard>
    <RecapNotice :first-name="firstName" />
    <NuxtLink to="/usage/playbook" class="inline-block text-sm text-brand-harmony font-semibold hover:underline" data-testid="playbook-link">Optimisation playbook</NuxtLink>
  </div>
</template>
