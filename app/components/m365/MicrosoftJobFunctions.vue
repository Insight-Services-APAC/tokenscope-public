<script setup lang="ts">
import { computed, ref } from 'vue'
import UiCard from '../ui/Card.vue'
import PreviewBadge from './PreviewBadge.vue'
import type { MicrosoftCreditsBody } from '#shared/reports/microsoft-page'
import { formatDayShort } from '../../utils/finops-format'
import { compactCredits, peopleDaysMissing } from '../../utils/m365-page'
import { monthLabel } from '../reporting/window-labels'

const props = defineProps<{ jobFunctions: MicrosoftCreditsBody['jobFunctions']; month: string }>()

const LIST_ROWS = 10
const all = ref(false)
const rows = computed(() => (all.value ? props.jobFunctions.rows : props.jobFunctions.rows.slice(0, LIST_ROWS)))
const widest = computed(() => Math.max(1, ...props.jobFunctions.rows.map((r) => r.perPerson)))
const perPerson = (n: number) => (n < 1 ? compactCredits(n) : Math.round(n).toLocaleString('en-US'))
</script>

<template>
  <UiCard class="!px-6 !py-5" data-testid="microsoft-job-functions">
    <div class="flex flex-wrap items-center gap-2">
      <h3 class="text-base font-bold text-carbon m-0">Per active user, by job function</h3>
      <PreviewBadge />
    </div>
    <p class="text-sm text-carbon-2 mt-1 mb-3">
      Credits each in {{ monthLabel(month) }}<template v-if="jobFunctions.asOf">, to {{ formatDayShort(jobFunctions.asOf) }}</template>. Microsoft's per-person data is a preview, not yet seen on a real tenant.
      <template v-if="jobFunctions.built">Job function is the directory field "{{ jobFunctions.fieldLabel }}".</template>
    </p>

    <p v-if="jobFunctions.asOf && jobFunctions.missingDays" class="text-xs text-rag-amber mt-0 mb-3" data-testid="microsoft-job-functions-missing">{{ peopleDaysMissing(jobFunctions.missingDays) }}</p>

    <p v-if="!jobFunctions.built" class="text-sm text-carbon-2 m-0" data-testid="microsoft-job-functions-unread">
      The directory's job functions (the field "{{ jobFunctions.fieldLabel }}") have not been read, so credits cannot be grouped by them.
    </p>
    <p v-else-if="!rows.length" class="text-sm text-carbon-2 m-0" data-testid="microsoft-job-functions-none">Microsoft has given no person's credits for {{ monthLabel(month) }} yet.</p>
    <template v-else>
      <ul class="list-none m-0 p-0 space-y-2">
        <li v-for="r in rows" :key="r.key" class="grid grid-cols-[minmax(0,2fr)_minmax(0,3fr)_auto] items-center gap-3 text-sm" data-testid="microsoft-job-function-row">
          <span class="text-carbon break-words">{{ r.label }} <span class="block text-xs text-carbon-2">{{ r.people.toLocaleString('en-US') }} {{ r.people === 1 ? 'person' : 'people' }}</span></span>
          <span class="h-2.5 rounded bg-calm-2 overflow-hidden" aria-hidden="true">
            <span class="block h-full rounded" :style="{ background: 'var(--lane-m365)', width: `${(r.perPerson / widest) * 100}%` }" />
          </span>
          <span class="text-right font-bold tabular-nums min-w-12">{{ perPerson(r.perPerson) }}<span class="sr-only"> credits each</span></span>
        </li>
      </ul>
      <button
        v-if="jobFunctions.rows.length > LIST_ROWS"
        type="button"
        class="mt-3 text-sm font-semibold text-brand-harmony hover:underline focus-visible:outline-2 focus-visible:outline-brand-harmony"
        :aria-expanded="all"
        data-testid="microsoft-job-functions-more"
        @click="all = !all"
      >{{ all ? 'Show fewer' : `Show all ${jobFunctions.rows.length} job functions` }}</button>
    </template>
  </UiCard>
</template>
