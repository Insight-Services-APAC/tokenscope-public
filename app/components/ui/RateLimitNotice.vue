<script setup lang="ts">
import UiButton from './Button.vue'
import { useRateLimitNotice } from '../../composables/useRateLimitNotice'

const { state, dismiss } = useRateLimitNotice()
</script>

<template>
  <div role="status" aria-live="polite" data-testid="rate-limit-region">
    <div
      v-if="state"
      class="mx-auto mt-3 max-w-6xl px-4 py-3 rounded-md bg-brand-hunger-sheer border border-brand-hunger/40 text-sm text-brand-heart flex items-center justify-between gap-4"
      data-testid="rate-limit-notice"
    >
      <span v-if="!state.waitOver">
        TokenScope paused your requests because there were a lot of them in a short time, so some figures on this page may be missing.
        <template v-if="state.waitSeconds !== null">Wait about {{ state.waitSeconds }} seconds, then reload the page.</template>
        <template v-else>Wait a while, then reload the page.</template>
      </span>
      <span v-else>
        TokenScope paused some of your requests earlier, so some figures on this page may be missing. You can reload the page now.
      </span>
      <UiButton kind="secondary" size="sm" data-testid="rate-limit-notice-dismiss" @click="dismiss">
        Dismiss
      </UiButton>
    </div>
  </div>
</template>
