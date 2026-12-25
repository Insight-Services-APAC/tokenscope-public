<script setup lang="ts">
defineProps<{ options: ReadonlyArray<{ key: string; label: string; disabled?: boolean }>; label: string }>()
const model = defineModel<string>({ required: true })
</script>

<template>
  <div role="group" :aria-label="label" class="inline-flex max-w-full flex-wrap overflow-hidden rounded-lg border border-calm-2 bg-white">
    <button
      v-for="o in options"
      :key="o.key"
      type="button"
      class="px-3 py-1.5 text-[13px] text-carbon-2 disabled:text-carbon-3 disabled:line-through"
      :class="model === o.key ? 'bg-brand-harmony-sheer font-semibold text-brand-harmony' : 'hover:bg-paper'"
      :aria-pressed="model === o.key"
      :disabled="o.disabled"
      @click="model = o.key"
    >
      {{ o.label }}
    </button>
  </div>
</template>
