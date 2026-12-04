<script setup lang="ts">
withDefaults(defineProps<{ label?: string }>(), { label: 'See the chargeback view' })

const rs = useReportState()

function switchLane() {
  rs.lane.value = 'chargeback'
}
</script>

<template>
  <button
    type="button"
    class="mt-2 text-[11px] font-semibold text-brand-harmony hover:underline print:hidden"
    data-testid="lane-switch-link"
    @click="switchLane"
  >
    {{ label }} →
  </button>
</template>
