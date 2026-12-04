<script setup lang="ts">
import { ref } from 'vue'

defineProps<{
  label: string
}>()

const open = ref(false)
const root = ref<HTMLElement | null>(null)

function onFocusOut(e: FocusEvent) {
  const next = e.relatedTarget as Node | null
  if (!next || !root.value?.contains(next)) open.value = false
}

function onKeydown(e: KeyboardEvent) {
  if (e.key === 'Escape' && open.value) {
    e.stopPropagation()
    open.value = false
  }
}
</script>

<template>
  <span
    ref="root"
    class="relative inline-flex align-middle print:hidden"
    data-testid="info-dot"
    @mouseenter="open = true"
    @mouseleave="open = false"
    @focusin="open = true"
    @focusout="onFocusOut"
    @keydown="onKeydown"
  >
    <button
      type="button"
      class="inline-flex h-[15px] w-[15px] items-center justify-center rounded-full
             border-[1.2px] border-carbon-3 text-[9.5px] font-extrabold not-italic
             leading-none text-carbon-3 hover:border-brand-harmony hover:text-brand-harmony
             focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-brand-harmony"
      :aria-label="label"
      :aria-expanded="open"
      data-testid="info-dot-trigger"
    >i</button>

    <span
      v-show="open"
      class="absolute left-0 top-full z-20 mt-2 block w-max max-w-[24rem] rounded-lg
             border border-calm-2 bg-paper px-3 py-2.5 text-left text-[11px]
             font-normal leading-snug text-carbon-2 shadow-sm"
      role="note"
      data-testid="info-dot-popover"
    >
      <slot />
    </span>
  </span>
</template>
