<script setup lang="ts">
import { computed, ref } from 'vue'
import { apiErrorDetail } from '../../composables/useApiError'
import { useLoadingFromStatus } from '../../composables/useBusyAfterMount'

definePageMeta({ layout: false })
useHead({ title: 'Stop these emails · TokenScope', meta: [{ name: 'robots', content: 'noindex' }] })

const route = useRoute()
const token = typeof route.query.t === 'string' ? route.query.t : ''

const { data, status } = useLazyFetch<{ state: 'valid' | 'invalid' | 'expired' | 'try-again'; what?: string; mail?: boolean }>('/api/v1/mail/stop', {
  query: { t: token },
  server: false,
  default: () => ({ state: 'invalid' as const }),
})
const pending = useLoadingFromStatus(status)
const choiceHelp = computed(() =>
  data.value?.mail === false
    ? 'This TokenScope does not send email, so there is nothing to change here.'
    : 'Change which emails you get in Settings: sign in and open My account, Email.',
)
const stopped = ref<string | null>(null)
const error = ref<string | null>(null)
const busy = ref(false)

async function stop() {
  busy.value = true
  error.value = null
  try {
    const r = await $fetch<{ stopped: string }>('/api/v1/mail/stop', { method: 'POST', query: { t: token } })
    stopped.value = r.stopped
  } catch (e) {
    error.value = apiErrorDetail(e, 'That did not work. Change your email choices in Settings instead.')
  } finally {
    busy.value = false
  }
}
</script>

<template>
  <main class="min-h-screen bg-paper flex items-start justify-center px-4 py-16" data-testid="mail-stop">
    <div class="w-full max-w-md rounded-xl border border-calm-2 bg-white px-6 py-6">
      <p class="text-[11px] font-bold uppercase tracking-[1.2px] text-carbon-3">TokenScope email</p>
      <p v-if="pending" class="mt-3 text-sm text-carbon-2">Checking the link…</p>
      <template v-else-if="stopped">
        <h1 class="mt-2 text-lg font-bold text-carbon">Stopped</h1>
        <p class="mt-2 text-sm text-carbon-2" data-testid="mail-stop-done">
          You will no longer get these emails: {{ stopped }}. To turn them back on, sign in and open My account, Email.
        </p>
      </template>
      <template v-else-if="data?.state === 'valid'">
        <h1 class="mt-2 text-lg font-bold text-carbon">Stop these emails?</h1>
        <p class="mt-2 text-sm text-carbon-2" data-testid="mail-stop-what">This stops: {{ data.what }}.</p>
        <p v-if="error" class="mt-2 text-sm text-rag-red" role="alert">{{ error }}</p>
        <UiButton class="mt-4" :disabled="busy" data-testid="mail-stop-button" @click="stop">Stop these emails</UiButton>
      </template>
      <template v-else-if="data?.state === 'expired'">
        <h1 class="mt-2 text-lg font-bold text-carbon">This link has expired</h1>
        <p class="mt-2 text-sm text-carbon-2" data-testid="mail-stop-expired">
          {{ choiceHelp }}
        </p>
      </template>
      <template v-else-if="data?.state === 'try-again'">
        <h1 class="mt-2 text-lg font-bold text-carbon">Try again shortly</h1>
        <p class="mt-2 text-sm text-carbon-2" data-testid="mail-stop-try-again">
          We could not check this link just now. Try again in a few minutes.
        </p>
      </template>
      <template v-else>
        <h1 class="mt-2 text-lg font-bold text-carbon">This link does not work</h1>
        <p class="mt-2 text-sm text-carbon-2" data-testid="mail-stop-invalid">
          {{ choiceHelp }}
        </p>
      </template>
    </div>
  </main>
</template>
