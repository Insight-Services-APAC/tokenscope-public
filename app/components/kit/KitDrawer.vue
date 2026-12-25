<script setup lang="ts">
import { onMounted, ref, useId } from 'vue'
import { useModalA11y } from '../../composables/useModalA11y'

const props = defineProps<{ open: boolean; title: string; wide?: boolean; concealed?: boolean }>()
const emit = defineEmits<{ close: [] }>()

const panel = ref<HTMLElement | null>(null)
const closeButton = ref<HTMLElement | null>(null)
const titleId = `kit-drawer-${useId()}`

useModalA11y({ isOpen: () => props.open, dialogEl: panel, firstField: closeButton, onClose: () => emit('close') })
// why(invariant): a drawer mounted already open, as a lazily loaded one is, has no button yet when the watcher above first runs.
onMounted(() => {
  if (props.open) closeButton.value?.focus()
})
</script>

<template>
  <Teleport to="body">
    <div v-if="open" class="fixed inset-0 z-50 flex justify-end bg-carbon/30" :class="concealed ? 'invisible' : ''" data-testid="kit-drawer-backdrop" @click.self="emit('close')">
      <div ref="panel" role="dialog" aria-modal="true" :aria-labelledby="titleId" class="h-full w-full overflow-y-auto overscroll-contain bg-white px-4 pb-8 pt-5 sm:px-6" :class="wide ? 'sm:w-[46rem]' : 'sm:w-[34rem]'">
        <div class="mb-3 flex items-center justify-between gap-4">
          <h2 :id="titleId" class="min-w-0 text-xl font-bold text-carbon">{{ title }}</h2>
          <button ref="closeButton" type="button" class="rounded-lg border border-rule bg-white px-3 py-1.5 text-sm font-semibold text-carbon hover:bg-paper" @click="emit('close')">Close</button>
        </div>
        <slot />
      </div>
    </div>
  </Teleport>
</template>
