<script setup lang="ts">
defineProps<{ code: string; name: string; stretched?: boolean }>()
</script>

<template>
  <!-- why(invariant): the card's one keyboard stop; stretched, the whole card answers a click. -->
  <NuxtLink
    :to="`/projects/${encodeURIComponent(code)}`"
    class="whitespace-nowrap rounded-lg border border-brand-harmony-lite bg-brand-harmony-sheer px-3 py-2 text-center text-[13px] font-semibold text-brand-harmony hover:bg-brand-harmony-lite"
    :class="stretched ? 'after:absolute after:inset-0 after:content-[\'\']' : ''"
    :aria-label="`Project page: ${name}`"
    :data-testid="`project-page-${code}`"
  >Project page <span aria-hidden="true">›</span></NuxtLink>
</template>
