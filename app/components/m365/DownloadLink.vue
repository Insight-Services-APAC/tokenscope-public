<script setup lang="ts">
defineProps<{ href: string }>()
</script>

<template>
  <a
    :href="href"
    download
    class="inline-flex items-center px-3 py-1.5 rounded-lg border border-calm bg-white text-sm font-bold text-carbon no-underline whitespace-nowrap hover:no-underline hover:border-brand-harmony hover:text-brand-harmony focus-visible:outline-2 focus-visible:outline-brand-harmony print:hidden"
  ><slot /></a>
</template>
