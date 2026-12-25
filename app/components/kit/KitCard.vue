<script setup lang="ts">
defineProps<{ title?: string }>()
</script>

<template>
  <section class="flex min-w-0 flex-col rounded-2xl bg-white px-4 py-4 sm:px-5" style="box-shadow: var(--shadow-kit)">
    <div v-if="title || $slots.actions" class="mb-2 flex flex-wrap items-center justify-between gap-x-4 gap-y-2">
      <h2 v-if="title" class="text-[15px] font-bold text-carbon">{{ title }}</h2>
      <slot name="actions" />
    </div>
    <slot />
  </section>
</template>
