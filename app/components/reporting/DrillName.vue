<script setup lang="ts">
import type { DrillTarget } from './drill-contract'

defineProps<{
  target: DrillTarget | null
  label: string
  title?: string
}>()
</script>

<template>
  <NuxtLink
    v-if="target?.kind === 'link'"
    :to="target.to"
    class="text-carbon-1 hover:text-brand-harmony hover:underline"
    data-testid="drill-link"
    :title="title"
  ><slot>{{ label }}</slot></NuxtLink>
  <span v-else class="text-carbon-1" data-testid="drill-plain" :title="title"
  ><slot>{{ label }}</slot></span>
</template>
