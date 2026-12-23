<script setup lang="ts">
import { computed } from 'vue'
import type { PracticeChange } from '#shared/finops/practice'
import { changeWords, type Better, type PracticeUnit } from '../../utils/finops-practice'

const props = defineProps<{ value: number; change: PracticeChange | null; unit: PracticeUnit; better: Better }>()

const words = computed(() => changeWords(props.unit, props.better, props.value, props.change))
</script>

<template>
  <p v-if="words" class="m-0 text-xs text-carbon-2" data-testid="practice-change">
    {{ words.text }}<template v-if="words.verdict">, <strong :class="words.verdict === 'better' ? 'text-rag-green' : 'text-rag-red'">{{ words.verdict }}</strong></template>
  </p>
</template>
