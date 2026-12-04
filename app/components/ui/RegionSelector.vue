<script setup lang="ts">
export interface RegionOption {
  id: string
  code: string
  displayName: string
}

defineProps<{
  modelValue: string
  options: RegionOption[]
}>()

const emit = defineEmits<{
  (e: 'update:modelValue', value: string): void
}>()
</script>

<template>
  <div
    class="flex flex-wrap gap-1.5 print:hidden"
    role="group"
    aria-label="Region"
    data-testid="region-select"
  >
    <button
      v-for="r in options"
      :key="r.id"
      type="button"
      class="text-[12px] rounded-full px-3 py-1 border transition-colors"
      :class="
        r.id === modelValue
          ? 'border-brand-harmony bg-brand-harmony text-white font-semibold'
          : 'border-calm-2 bg-white text-carbon-2 hover:border-brand-harmony hover:text-carbon-1'
      "
      :aria-pressed="r.id === modelValue"
      :data-testid="`region-pill-${r.code}`"
      @click="emit('update:modelValue', r.id)"
    >{{ r.displayName }}</button>
  </div>
</template>
