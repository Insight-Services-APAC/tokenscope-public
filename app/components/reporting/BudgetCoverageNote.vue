<script setup lang="ts">
import { computed } from 'vue'
import { fmtUsd, fmtSharePct } from '../../composables/useFormat'
import type { UsageBudgetCoverage } from '#shared/reports/types'
import { BU_LABEL, BU_LABEL_LOWER } from '#shared/reports/vocabulary'

const props = defineProps<{
  coverage: UsageBudgetCoverage
}>()

const c = computed(() => props.coverage)
const scopeLabel = computed(() => c.value.scopeLabel)
const hasUsage = computed(() => c.value.totalUsd > 0 && scopeLabel.value !== null)
const coveredShare = computed(() => (hasUsage.value ? c.value.budgetedUsd / c.value.totalUsd : 0))

const segments = computed(() => [
  { key: 'budgeted', label: 'on a budget', usd: c.value.budgetedUsd, colour: 'var(--brand-harmony)' },
  {
    key: 'tagged-no-budget',
    label: 'on a project with no budget',
    usd: c.value.taggedNoBudgetUsd,
    colour: 'var(--rag-amber)',
  },
  { key: 'untagged', label: 'not on a project', usd: c.value.untaggedUsd, colour: 'var(--brand-vision)' },
  {
    key: 'untaggable',
    label: 'cannot carry a project tag',
    usd: c.value.untaggableUsd,
    colour: 'var(--calm)',
  },
])

const drawn = computed(() =>
  segments.value.map((s) => ({
    ...s,
    widthPct: c.value.totalUsd > 0 ? Math.max((s.usd / c.value.totalUsd) * 100, s.usd > 0 ? 0.6 : 0) : 0,
  })),
)
</script>

<template>
  <section
    class="rounded-xl border border-calm-2 bg-white/60 px-4 py-3 space-y-2"
    data-testid="budget-coverage-note"
    :data-total-usd="c.totalUsd"
    :data-budgeted-usd="c.budgetedUsd"
    :data-tagged-no-budget-usd="c.taggedNoBudgetUsd"
    :data-untagged-usd="c.untaggedUsd"
    :data-untaggable-usd="c.untaggableUsd"
  >
    <template v-if="hasUsage">
      <p class="text-[15px] font-bold leading-snug text-carbon" data-testid="budget-coverage-claim">
        {{ fmtSharePct(coveredShare) }} of usage in {{ scopeLabel }} is on a project with a budget
      </p>
      <p class="text-[12px] text-carbon-3" data-testid="budget-coverage-denominator">
        of <span class="tabular-nums">{{ fmtUsd(c.totalUsd) }}</span> attributed usage this period
      </p>

      <div class="flex h-[26px] rounded-md overflow-hidden mt-1" data-testid="budget-coverage-bar">
        <i
          v-for="s in drawn"
          :key="s.key"
          class="block h-full"
          :style="{ width: `${s.widthPct}%`, background: s.colour }"
          :data-testid="`budget-coverage-seg-${s.key}`"
          :data-usd="s.usd"
        />
      </div>

      <div
        class="flex flex-wrap gap-x-4 gap-y-1 text-[11.5px] text-carbon-2 tabular-nums"
        data-testid="budget-coverage-outside"
      >
        <span v-for="s in drawn" :key="s.key" class="inline-flex items-center gap-1.5">
          <span
            class="inline-block w-2 h-2 rounded-sm shrink-0"
            :style="{ background: s.colour }"
            aria-hidden="true"
          />
          <template v-if="s.key === 'untagged' && c.untaggedOutsideScope">
            <span data-testid="budget-coverage-untagged-outside">{{ s.label }}: in no {{ BU_LABEL }} until it is tagged</span>
          </template>
          <template v-else>{{ s.label }} <b class="text-carbon">{{ fmtUsd(s.usd) }}</b></template>
        </span>
      </div>

      <p class="text-[11px] leading-snug text-carbon-3" data-testid="budget-coverage-unmatched">
        Provider spend never matched to a teammate is outside this total, so it reaches no {{ BU_LABEL_LOWER }}.
      </p>
    </template>

    <p
      v-else-if="scopeLabel !== null"
      class="text-[12px] leading-snug text-carbon-3"
      data-testid="budget-coverage-empty"
    >
      No attributed usage recorded in {{ scopeLabel }} this period, so there is no
      coverage to report.
    </p>

    <p v-else class="text-[12px] leading-snug text-carbon-3" data-testid="budget-coverage-no-scope">
      You are not placed in an org unit below your region's root, so no usage falls inside
      your reporting scope and there is no coverage to report. Ask an Admin to
      place you.
    </p>
  </section>
</template>
