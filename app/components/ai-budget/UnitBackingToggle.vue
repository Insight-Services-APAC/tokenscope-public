<script setup lang="ts">
import { computed } from 'vue'

// why(rbac): the control exists only while the Budget switch is on (the capabilities list names it) and two or more units are visible; otherwise it would open an empty view.
const props = defineProps<{ features: readonly string[] | null | undefined; unitCount: number; open: boolean }>()
const emit = defineEmits<{ toggle: [] }>()
const shown = computed(() => props.features?.includes('ai-budget') === true && props.unitCount >= 2)
</script>

<template>
  <p v-if="shown" class="mb-2 text-[13px]">
    <button type="button" class="underline" data-testid="unit-backing-toggle" @click="emit('toggle')">
      {{ open ? 'Back to the unit' : 'Who stands behind the spend?' }}
    </button>
  </p>
</template>
