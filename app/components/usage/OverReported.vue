<script setup lang="ts">
import { ref } from 'vue'
import FlagsHandedOn from './FlagsHandedOn.vue'
import { useOverReported } from '../../composables/useOverReported'
import { apiErrorDetail } from '../../composables/useApiError'
import { clientMeta, fmtTimeAgo, fmtTokens, fmtUsd, fmtUtcDay } from '../../composables/useFormat'

const emit = defineEmits<{ changed: [] }>()

const { flags, handedOn, error, refresh } = useOverReported()
const { today: serverToday } = useServerClock()
function flagDay(day: string): string {
  const year = serverToday.value?.slice(0, 4)
  return fmtUtcDay(day, { year: !year || day.slice(0, 4) !== year })
}

const resolving = ref<string | null>(null)
const resolveError = ref<string | null>(null)
async function resolve(id: string, action: 'quarantine' | 'accept' | 'escalate', conversationId?: string) {
  if (resolving.value) return
  resolving.value = id
  resolveError.value = null
  try {
    await $fetch(`/api/v1/me/over-emission/${id}/resolve`, {
      method: 'POST',
      body: { action, ...(conversationId ? { conversation_id: conversationId } : {}) },
    })
    await refresh()
    emit('changed')
  } catch (e: unknown) {
    resolveError.value = apiErrorDetail(e, 'Could not resolve this flag')
  } finally {
    resolving.value = null
  }
}
</script>

<template>
  <div v-if="error || flags.length || handedOn.length" class="space-y-4">
    <UiFetchErrorBanner :error="error" label="uncorroborated-usage flags" @retry="refresh" />
    <UiCard v-if="flags.length" accent="harmony" data-testid="over-emission-section" >
      <UiEyebrow>Needs review · uncorroborated usage</UiEyebrow>
      <p class="text-xs text-carbon-2 mt-2">
        On these days your tools reported more than the provider's bill confirms. Review the sessions and either flag the one that's wrong, mark it correct, or escalate.
      </p>
      <p v-if="resolveError" class="text-xs text-rag-red mt-2" role="alert" data-testid="over-emission-error">
        {{ resolveError }}
      </p>

      <div class="mt-3 space-y-3">
        <div
          v-for="f in flags"
          :key="f.id"
          class="rounded-lg border border-rag-amber/30 bg-rag-amber/5 px-4 py-3"
          :data-testid="`over-emission-flag-${f.id}`"
        >
          <div class="flex items-start justify-between gap-3 flex-wrap">
            <div class="text-sm text-carbon">
              <Icon :name="clientMeta(f.tool).icon" class="text-base align-middle mr-1" :title="clientMeta(f.tool).name" />
              <span class="font-bold">{{ flagDay(f.day) }}</span>:
              your tools reported <span class="font-semibold">{{ fmtUsd(f.otel_usd) }}</span>
              and the provider bill is <span class="font-semibold">{{ fmtUsd(f.api_usd) }}</span>,
              so <span class="font-bold text-rag-amber">{{ fmtUsd(f.over_usd) }}</span> is uncorroborated.
            </div>
            <div class="flex items-center gap-2 shrink-0">
              <UiButton
                kind="ghost"
                size="sm"
                :disabled="resolving === f.id"
                :data-testid="`over-emission-accept-${f.id}`"
                @click="resolve(f.id, 'accept')"
              >
                It's all correct
              </UiButton>
              <UiButton
                kind="ghost"
                size="sm"
                :disabled="resolving === f.id"
                :data-testid="`over-emission-escalate-${f.id}`"
                @click="resolve(f.id, 'escalate')"
              >
                Escalate
              </UiButton>
            </div>
          </div>

          <ul v-if="f.sessions.length" class="mt-3 divide-y divide-rag-amber/15 rounded-md border border-rag-amber/15 bg-white/60">
            <li
              v-for="s in f.sessions"
              :key="s.conversation_id"
              class="flex items-center gap-3 px-3 py-2.5"
            >
              <div class="min-w-0 flex-1">
                <div class="text-xs text-carbon truncate">
                  <span class="font-mono text-carbon-2">{{ s.conversation_id.slice(0, 13) }}</span>
                  <span class="text-carbon-3"> · {{ fmtTokens(s.tokens) }} tokens</span>
                </div>
                <div class="text-[11px] text-carbon-3 mt-0.5">
                  {{ fmtTimeAgo(s.first_event) }} → {{ fmtTimeAgo(s.last_event) }}
                </div>
              </div>
              <span class="text-sm font-bold text-carbon shrink-0" style="font-variant-numeric: tabular-nums">{{ fmtUsd(s.cost_usd) }}</span>
              <UiButton
                kind="ghost"
                size="sm"
                :disabled="resolving === f.id"
                :data-testid="`over-emission-quarantine-${s.conversation_id}`"
                @click="resolve(f.id, 'quarantine', s.conversation_id)"
              >
                Flag as wrong
              </UiButton>
            </li>
          </ul>
          <p v-else class="text-[11px] text-carbon-3 mt-2">
            No sessions on record for this day. Accept or escalate to resolve.
          </p>
        </div>
      </div>
    </UiCard>
    <FlagsHandedOn :flags="handedOn" :day-label="flagDay" />
  </div>
</template>
