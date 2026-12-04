<script setup lang="ts">
import { practiceRedirectTarget } from '~/utils/practice-redirect'

definePageMeta({
  middleware: (to) => navigateTo(practiceRedirectTarget(to.params.ouId), { redirectCode: 301, replace: true }),
})
</script>

<template>
  <div />
</template>
