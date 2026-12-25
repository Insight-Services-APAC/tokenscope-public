<script setup lang="ts">
const props = withDefaults(defineProps<{ options: ReadonlyArray<{ value: string; label: string }>; label: string; none?: string; warn?: boolean; disabled?: boolean; reason?: string; boxed?: boolean }>(), {
  none: undefined,
  warn: false,
  disabled: false,
  reason: undefined,
  boxed: false,
})
// why(invariant): an empty string is "none"; the box says so in words, and only the caller knows whether that is worth a warning colour.
const model = defineModel<string>({ required: true })
</script>

<template>
  <select
    v-model="model"
    class="w-full min-w-0 cursor-pointer text-ellipsis rounded-lg border py-1 text-[15px] hover:border-rule hover:bg-white focus:border-rule focus:bg-white disabled:cursor-default"
    :class="[model === '' ? (props.warn ? 'bg-warn-bg text-pill-heading-ink' : 'text-carbon-3') : 'text-carbon', props.boxed ? 'border-rule bg-white px-2' : 'border-transparent bg-transparent px-1 disabled:hover:border-transparent']"
    :aria-label="label"
    :disabled="disabled"
    :title="reason"
  >
    <option v-if="none !== undefined" value="">{{ none }}</option>
    <option v-for="o in options" :key="o.value" :value="o.value">{{ o.label }}</option>
  </select>
</template>
