<script setup lang="ts">
import { useViewerZone } from '../../composables/useViewerZone'
import { fmtInstant } from '../../composables/useFormat'
import type { FeedbackMessage } from '#shared/schemas/feedback'

defineProps<{ messages: FeedbackMessage[] }>()
const { timeZone } = useViewerZone()
</script>

<template>
  <ul v-if="messages.length" class="space-y-2" data-testid="feedback-messages">
    <li v-for="m in messages" :key="m.id" class="rounded-lg border border-rule px-3 py-2" :class="m.from === 'me' ? 'bg-white' : 'bg-paper'">
      <p class="text-[13px] text-carbon-3"><span class="font-bold text-carbon">{{ m.from === 'me' ? 'You' : m.author }}</span>, {{ fmtInstant(m.at, timeZone) }}</p>
      <p class="mt-0.5 whitespace-pre-wrap break-words text-sm text-carbon">{{ m.text }}</p>
    </li>
  </ul>
</template>
