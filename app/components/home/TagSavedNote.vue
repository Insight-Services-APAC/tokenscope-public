<script setup lang="ts">
defineProps<{ note: string | null }>()
const emit = defineEmits<{ dismiss: [] }>()
</script>

<template>
  <p
    v-if="note"
    role="status"
    class="fixed bottom-6 left-1/2 z-40 max-w-[90vw] -translate-x-1/2 rounded-lg bg-carbon px-4 py-2 text-sm text-white shadow-lg"
    data-testid="tag-saved-note"
  >
    {{ note }}. Usage on an ended budget stays there.
    <button type="button" class="ml-3 underline hover:no-underline" data-testid="tag-saved-note-dismiss" @click="emit('dismiss')">Dismiss</button>
  </p>
</template>
