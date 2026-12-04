<script setup lang="ts">
import { computed } from 'vue'
import UiBadge from '../ui/Badge.vue'
import type { ReportCoverageMeta } from '#shared/reports/types'

const props = withDefaults(
  defineProps<{
    coverage?: ReportCoverageMeta | null
    compact?: boolean
  }>(),
  { coverage: null, compact: false },
)

const applicable = computed(() => props.coverage?.applicable === true)
const known = computed(() => applicable.value && props.coverage!.denominator != null)

const pill = computed(() => {
  if (!applicable.value) return ''
  if (known.value) return 'Coverage known'
  return props.coverage!.stale ? 'Coverage out of date' : 'Coverage unknown'
})

const descriptor = computed(() => {
  const c = props.coverage
  if (!c || !applicable.value) return ''
  if (known.value) return `Covers ${c.connected} of ${c.denominator} GitHub organisations.`
  return c.stale
    ? 'The count of GitHub organisations is out of date. An admin can refresh it under Admin, Providers.'
    : "We could not count this company's GitHub organisations, so we cannot say how many of them this figure covers."
})
</script>

<template>
  <span
    v-if="applicable"
    class="inline-flex items-center gap-2 flex-wrap"
    data-testid="coverage-marker"
    :data-known="known"
    :title="compact ? descriptor : undefined"
  >
    <UiBadge :kind="known ? 'neutral' : 'rag-amber'" :dot="known ? undefined : 'amber'">{{ pill }}</UiBadge>
    <span v-if="!compact" class="text-[11px] text-carbon-3">{{ descriptor }}</span>
    <span v-if="compact" class="sr-only" data-testid="coverage-marker-sr">{{ descriptor }}</span>
  </span>
</template>
