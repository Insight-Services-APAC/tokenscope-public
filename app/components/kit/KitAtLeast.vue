<script setup lang="ts">
import { AT_LEAST_REASON } from './format'
</script>

<template>
  <sup class="ml-px cursor-help text-[0.6em] text-carbon-3" :title="AT_LEAST_REASON"><span aria-hidden="true">+</span><span class="sr-only"> or more. {{ AT_LEAST_REASON }}</span></sup>
</template>
