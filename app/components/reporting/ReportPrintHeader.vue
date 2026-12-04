<script setup lang="ts">
import { computed } from 'vue'
import { LENS_WORD, printPeriod, settlingLine, type ReportPrintFacts } from './print-facts'
import { fmtInstant } from '../../composables/useFormat'
import { useViewerZone } from '../../composables/useViewerZone'

const { timeZone: viewerZone } = useViewerZone()

const props = defineProps<{
  facts: ReportPrintFacts | null
  asOf: string | null
}>()

const asOfText = computed(() =>
  props.asOf
    ? fmtInstant(props.asOf, viewerZone.value)
    : null,
)
const settling = computed(() => (props.facts ? settlingLine(props.facts.settling) : ''))
</script>

<template>
  <div v-if="facts" class="hidden print:block mb-4 pb-2 border-b border-carbon-3 text-[11px] text-carbon" data-testid="report-print-header">
    <span class="font-bold">{{ facts.scope }}</span>
    · <span data-testid="report-print-period">{{ printPeriod(facts.from, facts.to) }}</span>
    · <span class="font-bold" data-testid="report-print-lens">{{ LENS_WORD[facts.lens] }}</span>
    <template v-if="settling"> · <span data-testid="report-print-settling">{{ settling }}</span></template>
     · <span data-testid="report-print-as-of">{{ asOfText ? `Page loaded ${asOfText}` : 'Page load time unavailable' }}</span>
  </div>
</template>
