<script setup lang="ts">
import UiButton from '../ui/Button.vue'

function print() {
  if (typeof window !== 'undefined' && typeof window.print === 'function') window.print()
}
</script>

<template>
  <UiButton kind="secondary" size="sm" class="print:hidden" data-testid="print-button" title="Print this report" @click="print">
    Print
  </UiButton>
</template>
