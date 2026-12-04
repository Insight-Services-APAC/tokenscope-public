<script setup lang="ts">
import { computed } from 'vue'
import { fmtInstant } from '../../composables/useFormat'
import { useViewerZone } from '../../composables/useViewerZone'

const { timeZone: viewerZone } = useViewerZone()

const props = defineProps<{
  stall?: { since: string } | null
}>()

const sinceLabel = computed(() =>
  props.stall ? fmtInstant(props.stall.since, viewerZone.value) : '',
)
</script>

<template>
  <div
    v-if="stall"
    role="status"
    class="px-4 py-3 rounded-md bg-rag-amber/10 border border-rag-amber/40 text-sm text-carbon flex items-center gap-2.5"
    data-testid="attribution-stall-banner"
  >
    <span class="inline-block w-2 h-2 rounded-full bg-rag-amber shrink-0" aria-hidden="true" />
    <span>
      Attribution has not landed data since {{ sinceLabel }}. Recent spend may be missing from
      these figures.
    </span>
  </div>
</template>
