<script setup lang="ts">
defineProps<{ code: string; financeCode?: string | null }>()
</script>

<template>
  <span
    v-if="financeCode"
    class="text-[11px] text-carbon-3"
    :data-testid="`cc-finance-code-${code}`"
  >
    Finance code {{ financeCode }}
  </span>
</template>
