<script setup lang="ts">
import { nextTick, ref, useId } from 'vue'

// why(invariant): a plain disclosure, not a menu: it holds date fields and links as well as buttons, so Tab walks through it and Escape closes it and gives focus back.
withDefaults(defineProps<{ label?: string; testid?: string }>(), { label: 'More', testid: 'project-more' })
const open = ref(false)
const id = useId()
const button = ref<HTMLButtonElement | null>(null)
async function close() {
  open.value = false
  await nextTick()
  button.value?.focus()
}
defineExpose({ show: () => { open.value = true }, focus: () => button.value?.focus() })
</script>

<template>
  <div class="contents" @keydown.esc="open && close()">
    <button
      ref="button"
      type="button"
      class="px-3 py-1.5 text-xs font-semibold rounded-md border border-calm-2 bg-white text-carbon hover:text-brand-harmony print:hidden"
      :aria-expanded="open"
      :aria-controls="open ? id : undefined"
            :data-testid="testid"
      @click="open = !open"
    >
      {{ label }} <span aria-hidden="true">{{ open ? '▴' : '▾' }}</span>
    </button>
    <div v-if="open" :id="id" class="basis-full flex items-start gap-3 flex-wrap rounded-lg border border-calm-2 bg-white px-4 py-3 print:hidden" :data-testid="`${testid}-panel`">
      <slot />
    </div>
  </div>
</template>
