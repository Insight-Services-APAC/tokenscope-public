<script setup lang="ts">
import { fmtUsd, fmtUtcDay } from '../../composables/useFormat'
import { TRIAL_DAYS, TRIAL_MAX_DAYS, type InsightTrial, type TrialMeasure } from '#shared/usage/insight-trial'

defineProps<{ trials: InsightTrial[]; stopping: string | null }>()
defineEmits<{ stop: [id: string] }>()

function fmtMeasure(m: TrialMeasure, v: number): string {
  return m.unit === 'share' ? `${Math.round(v * 100)}%` : v.toFixed(1)
}
</script>

<template>
  <UiCard accent="zeal" data-testid="insight-trials">
    <UiEyebrow>What you're trying</UiEyebrow>
    <div class="space-y-3 mt-2">
      <div
        v-for="t in trials"
        :key="t.finding_id"
        class="rounded-lg border border-calm-2 bg-white/70 px-4 py-3"
        :data-testid="`trial-${t.finding_id}`"
      >
        <div class="flex items-start justify-between gap-3">
          <div class="min-w-0">
            <p class="text-sm font-semibold text-carbon">You're trying {{ t.title }}</p>
            <p class="text-[11px] text-carbon-3 mt-0.5">
              Since {{ fmtUtcDay(t.started_on) }} · {{ t.settled_days }} settled {{ t.settled_days === 1 ? 'day' : 'days' }}
            </p>
            <p v-if="!t.ready" class="text-[12px] text-carbon-2 mt-1.5" :data-testid="`trial-progress-${t.finding_id}`">
              The comparison with the fortnight before appears after {{ TRIAL_DAYS }} settled days
              ({{ TRIAL_DAYS - t.settled_days }} to go).
            </p>
            <template v-else-if="t.measure">
              <p class="text-[12px] text-carbon-2 mt-1.5" style="font-variant-numeric: tabular-nums" :data-testid="`trial-measure-${t.finding_id}`">
                {{ t.measure.label }}: {{ fmtMeasure(t.measure, t.measure.before) }} → {{ fmtMeasure(t.measure, t.measure.after) }}<template v-if="t.settled_days > TRIAL_MAX_DAYS"> (over its first {{ TRIAL_MAX_DAYS }} days)</template>
              </p>
              <p class="text-[12px] mt-1" :data-testid="`trial-verdict-${t.finding_id}`">
                <template v-if="t.verdict === 'working'">
                  <span class="font-semibold text-rag-green">It's working</span><template v-if="t.saved_usd">: about {{ fmtUsd(t.saved_usd) }} saved{{ t.settled_days > TRIAL_MAX_DAYS ? ` in its first ${TRIAL_MAX_DAYS} days` : ' so far' }}.</template><template v-else>.</template>
                </template>
                <span v-else-if="t.verdict === 'worse'" class="text-carbon-2">It moved the wrong way so far. Worth another look at the playbook.</span>
                <span v-else class="text-carbon-2">It hasn't moved yet.</span>
              </p>
            </template>
            <p v-else class="text-[12px] text-carbon-2 mt-1.5" :data-testid="`trial-nodata-${t.finding_id}`">
              Not enough usage on both sides of {{ fmtUtcDay(t.started_on) }} to compare yet.
            </p>
          </div>
          <UiButton
            kind="ghost"
            size="sm"
            :disabled="stopping === t.finding_id"
            :data-testid="`trial-stop-${t.finding_id}`"
            @click="$emit('stop', t.finding_id)"
          >
            Stop trying
          </UiButton>
        </div>
      </div>
    </div>
  </UiCard>
</template>
