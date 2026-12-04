<script setup lang="ts">
import { computed, ref } from 'vue'
import type { PeoplePageMeta } from '#shared/reports/types'
import { usePagedPeople, PEOPLE_MORE } from '../../composables/usePagedPeople'
import { apiErrorDetail } from '../../composables/useApiError'
import { refreshAlertCounts } from '../../composables/useAlertCounts'
import { fmtUtcDay } from '../../composables/useFormat'

definePageMeta({ layout: 'admin', middleware: 'admin' })

interface Session {
  conversation_id: string
  cost_usd: string
  tokens: number
  first_event: string
  last_event: string
}
interface Flag {
  id: string
  day: string
  tool: string
  otel_usd: string
  api_usd: string
  over_usd: string
  escalated_by: 'teammate' | 'system'
  escalated_at: string
  region: string | null
  sessions: Session[]
}
interface Person {
  key: string
  teammate_id: string
  name: string
  email: string
  over_usd: string
  flags: Flag[]
}
interface FlagsPage {
  rows: Person[]
  people: PeoplePageMeta
}

const { data: first, error: firstError, refresh, status } = useLazyFetch<FlagsPage | null>('/api/v1/admin/usage-flags', {
  server: false,
  default: () => null,
  query: { limit: 25 },
})
const paged = usePagedPeople<FlagsPage, Person>({
  first,
  fetchPage: (p) => $fetch<FlagsPage>('/api/v1/admin/usage-flags', { query: p }),
  keyOf: (r) => r.key,
})
const people = computed(() => paged.rows.value)
const meta = computed(() => paged.meta.value)
const moreCount = computed(() => {
  const m = meta.value
  if (!m) return 0
  return Math.max(0, m.matched - people.value.length)
})

const alerts = ref<{ reload: () => Promise<void> } | null>(null)

const busy = ref<string | null>(null)
const actionError = ref<string | null>(null)
const done = ref<string | null>(null)

async function decide(person: Person, flag: Flag, action: 'accept' | 'quarantine', conversationId?: string) {
  busy.value = flag.id
  actionError.value = null
  done.value = null
  try {
    await $fetch(`/api/v1/admin/usage-flags/${flag.id}/resolve`, {
      method: 'POST',
      body: { action, ...(conversationId ? { conversation_id: conversationId } : {}) },
    })
    done.value =
      action === 'accept'
        ? `${person.name}, ${fmtUtcDay(flag.day)}: marked "It's all correct".`
        : `${person.name}, ${fmtUtcDay(flag.day)}: session flagged as wrong and excluded.`
    await Promise.all([refresh(), refreshAlertCounts(), alerts.value?.reload()])
  } catch (e) {
    actionError.value = apiErrorDetail(e, 'Could not decide this flag.')
  } finally {
    busy.value = null
  }
}
</script>

<template>
  <div class="max-w-[1400px] mx-auto px-10 py-8 pb-20" data-testid="admin-usage-flags" data-admin-page="/admin/usage-flags">
    <UiPageHead
      eyebrow="Data"
      title="Usage flags"
      sub="Days where someone's tools reported more than the provider's bill confirms, handed to an admin to decide. Decide each one the way the person could have: it's all correct, or one session is wrong."
    />

    <p v-if="done" class="mb-3 text-sm text-carbon-2" role="status" data-testid="usage-flags-done">{{ done }}</p>
    <p v-if="actionError" class="mb-3 text-sm text-rag-red" role="alert" data-testid="usage-flags-error">{{ actionError }}</p>

    <UiFetchErrorBanner v-if="firstError" :error="firstError" label="usage flags" @retry="refresh" />
    <AdminPageSkeleton v-else-if="(status === 'idle' || status === 'pending') && !first" :rows="5" />
    <template v-else>
      <div class="flex items-end justify-between gap-3 flex-wrap mb-3">
        <div>
          <label for="usage-flags-find" class="block text-[12px] font-semibold text-carbon">Find a person</label>
          <input
            id="usage-flags-find"
            v-model="paged.search.value"
            type="search"
            autocomplete="off"
            placeholder="Name or email"
            class="mt-1 w-72 max-w-full rounded-md border border-calm-2 px-2.5 py-1.5 text-sm"
            data-testid="usage-flags-search"
          >
        </div>
        <p v-if="meta && meta.total > 0" class="text-[13px] text-carbon-3" data-testid="usage-flags-summary">
          {{ meta.total }} {{ meta.total === 1 ? 'person' : 'people' }} with usage flags, {{ fmtUsd(meta.totalUsd) }} uncorroborated
        </p>
      </div>

      <UiEmptyState
        v-if="!people.length && !paged.appliedQ.value"
        headline="No usage flags are waiting"
        data-testid="usage-flags-empty"
      />
      <UiEmptyState v-else-if="!people.length" :headline="`Nobody with a usage flag matches “${paged.appliedQ.value}”`" />

      <div v-else class="space-y-4">
        <UiCard v-for="p in people" :key="p.key" :data-testid="`usage-flags-person-${p.teammate_id}`">
          <div class="flex items-baseline justify-between gap-3 flex-wrap">
            <div>
              <span class="font-bold text-carbon">{{ p.name }}</span>
              <span class="text-[13px] text-carbon-3"> · {{ p.email }}</span>
            </div>
            <span class="text-sm font-bold text-rag-amber">{{ fmtUsd(p.over_usd) }}</span>
          </div>
          <div class="mt-3 space-y-3">
            <div
              v-for="f in p.flags"
              :key="f.id"
              class="rounded-lg border border-rag-amber/30 bg-rag-amber/5 px-4 py-3"
              :data-testid="`usage-flag-${f.id}`"
            >
              <div class="flex items-start justify-between gap-3 flex-wrap">
                <div class="text-sm text-carbon">
                  <Icon :name="clientMeta(f.tool).icon" class="text-base align-middle mr-1" :title="clientMeta(f.tool).name" />
                  <span class="font-bold">{{ fmtUtcDay(f.day) }}</span>:
                  their tools reported <span class="font-semibold">{{ fmtUsd(f.otel_usd) }}</span>
                  and the provider bill is <span class="font-semibold">{{ fmtUsd(f.api_usd) }}</span>,
                  so <span class="font-bold text-rag-amber">{{ fmtUsd(f.over_usd) }}</span> is uncorroborated.
                  <div class="text-[12px] text-carbon-3 mt-0.5">
                    {{ f.escalated_by === 'system' ? 'Escalated automatically' : `Escalated by ${p.name}` }}, {{ fmtTimeAgo(f.escalated_at) }}<template v-if="f.region"> · raised in {{ f.region }}</template>
                  </div>
                </div>
                <UiButton
                  kind="ghost"
                  size="sm"
                  :disabled="busy === f.id"
                  :data-testid="`usage-flag-accept-${f.id}`"
                  @click="decide(p, f, 'accept')"
                >
                  It's all correct
                </UiButton>
              </div>
              <ul v-if="f.sessions.length" class="mt-3 divide-y divide-rag-amber/15 rounded-md border border-rag-amber/15 bg-white/60">
                <li v-for="s in f.sessions" :key="s.conversation_id" class="flex items-center gap-3 px-3 py-2.5">
                  <div class="min-w-0 flex-1">
                    <div class="text-xs text-carbon truncate">
                      <span class="font-mono text-carbon-2">{{ s.conversation_id.slice(0, 13) }}</span>
                      <span class="text-carbon-3"> · {{ fmtTokens(s.tokens) }} tokens</span>
                    </div>
                    <div class="text-[11px] text-carbon-3 mt-0.5">{{ fmtTimeAgo(s.first_event) }} → {{ fmtTimeAgo(s.last_event) }}</div>
                  </div>
                  <span class="text-sm font-bold text-carbon shrink-0" style="font-variant-numeric: tabular-nums">{{ fmtUsd(s.cost_usd) }}</span>
                  <UiButton
                    kind="ghost"
                    size="sm"
                    :disabled="busy === f.id"
                    :data-testid="`usage-flag-quarantine-${s.conversation_id}`"
                    @click="decide(p, f, 'quarantine', s.conversation_id)"
                  >
                    Flag as wrong
                  </UiButton>
                </li>
              </ul>
              <p v-else class="text-[11px] text-carbon-3 mt-2">No sessions on record for this day and tool. Mark it correct to resolve.</p>
            </div>
          </div>
        </UiCard>

        <div v-if="moreCount > 0" class="flex items-center gap-3">
          <UiButton
            kind="secondary"
            size="sm"
            :disabled="paged.loadingMore.value"
            data-testid="usage-flags-more"
            @click="paged.loadMore()"
          >
            Show {{ Math.min(PEOPLE_MORE, moreCount) }} more
          </UiButton>
          <span class="text-[13px] text-carbon-3">{{ moreCount }} more {{ moreCount === 1 ? 'person' : 'people' }}</span>
        </div>
      </div>
    </template>

    <div class="mt-6">
      <AlertsAlertList ref="alerts" menu="admin-usage-flags" hide-when-empty />
    </div>
  </div>
</template>
