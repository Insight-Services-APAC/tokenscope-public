<script setup lang="ts">
import { computed, onMounted, ref } from 'vue'
import { useViewerZone } from '../../composables/useViewerZone'
import { usageLateText } from './usage-late-line'
import type { UsageFreshness } from '#shared/reports/types'

const props = defineProps<{ freshness?: UsageFreshness | null }>()
const { timeZone } = useViewerZone()
const mounted = ref(false)
onMounted(() => {
  mounted.value = true
})
const text = computed(() => (mounted.value ? usageLateText(props.freshness, timeZone.value) : null))
</script>

<template>
  <p v-if="text" role="status" class="text-[12px] text-carbon-2" data-testid="usage-late-line">{{ text }}</p>
</template>
