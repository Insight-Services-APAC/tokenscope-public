<script setup lang="ts">
defineProps<{ n: number; testid?: string }>()
</script>

<template>
  <span
    v-if="n > 0"
    class="ml-1.5 inline-flex items-center justify-center min-w-[18px] h-[18px] px-1 rounded-full bg-brand-hunger text-white text-[10.5px] font-bold leading-none"
    :data-testid="testid"
  >
    <span aria-hidden="true">{{ n > 99 ? '99+' : n }}</span>
    <span class="sr-only">({{ n }} need{{ n === 1 ? 's' : '' }} you)</span>
  </span>
</template>
