<script setup lang="ts">
import { computed } from 'vue'
import { useAdminAccess } from '../../composables/useAdminAccess'
import { refreshAlertCounts } from '../../composables/useAlertCounts'
import { fmtInstant } from '../../composables/useFormat'
import { useViewerZone } from '../../composables/useViewerZone'
import { formatUsd } from '../../utils/money'
import { agoWords, dayWords, providerReadWords, type AdminOverview } from '#shared/admin/overview'

definePageMeta({ layout: 'admin', middleware: 'admin' })

const { isAdmin, displayName, roleDisplay } = useAdminAccess()

// why(perf): one server read for the whole page. The Needs you rows and the sidebar badges count the same alerts.
const { data, error, refresh, status } = useLazyFetch<AdminOverview | null>('/api/v1/admin/overview', {
  key: 'admin-overview',
  server: false,
  default: () => null,
  immediate: isAdmin.value,
})

const busy = computed(() => (status.value === 'pending' || status.value === 'idle') && data.value == null && error.value == null)

const checkedAt = computed(() => data.value?.checkedAt ?? '')
const { timeZone } = useViewerZone()
const checkedAtLocal = computed(() => (checkedAt.value ? fmtInstant(checkedAt.value, timeZone.value) : ''))
const title = computed(() => (data.value ? `Overview · ${data.value.scope.name}` : 'Overview'))

async function recheck() {
  await Promise.all([refresh(), refreshAlertCounts()])
}
</script>

<template>
  <div v-if="isAdmin" class="max-w-[1600px] mx-auto px-10 py-8 pb-20" data-testid="admin-hub" data-admin-page="/admin">
    <UiPageHead
      eyebrow="Admin"
      :title="title"
      :sub="`Welcome back, ${displayName || roleDisplay}. What needs you, and whether the data is flowing.`"
    />

    <UiFetchErrorBanner v-if="error" :error="error" label="the Overview" @retry="recheck" />
    <div v-else-if="busy" role="status" aria-busy="true" class="text-sm text-carbon-3" data-testid="admin-overview-busy">Loading the Overview…</div>

    <template v-else-if="data">
      <section class="mb-10" aria-labelledby="needs-h" data-testid="admin-needs">
        <h2 id="needs-h" class="text-base font-bold text-carbon tracking-tight mb-3">
          Needs you<span v-if="data.needs.length" class="text-carbon-3 font-medium"> · {{ data.needs.length }}</span>
        </h2>
        <ul v-if="data.needs.length" class="list-none m-0 p-0 border border-calm-2 rounded-xl divide-y divide-calm-2">
          <li
            v-for="n in data.needs"
            :key="n.key"
            class="flex items-center gap-4 px-4 py-3"
            :data-testid="`admin-need-${n.key}`"
          >
            <div class="min-w-0 flex-1">
              <div class="text-sm font-semibold text-carbon">{{ n.label }}</div>
              <div v-if="n.detail" class="text-sm text-carbon-2 truncate" :title="n.detail">{{ n.detail }}</div>
            </div>
            <NuxtLink
              :to="n.action.to"
              class="shrink-0 inline-flex min-h-[36px] items-center px-4 rounded-md border border-calm-2 text-sm font-bold text-brand-harmony no-underline hover:border-brand-harmony/40"
              :data-testid="`admin-need-action-${n.key}`"
            >{{ n.action.label }}</NuxtLink>
          </li>
        </ul>
        <p v-else class="text-sm text-carbon-2 border border-calm-2 rounded-xl px-4 py-3" data-testid="admin-needs-none">
          Nothing needs you. Checked {{ checkedAtLocal }}.
        </p>
      </section>

      <section class="mb-10" aria-labelledby="flow-h" data-testid="admin-flow">
        <h2 id="flow-h" class="text-base font-bold text-carbon tracking-tight mb-3">
          Is the data flowing?
          <span
            class="ml-2 text-sm font-semibold"
            :class="data.flow.flowing ? 'text-rag-green' : 'text-rag-amber'"
            data-testid="admin-flow-verdict"
          >{{ data.flow.flowing ? 'yes' : 'not fully' }}</span>
        </h2>
        <AdminGoLiveChecklist v-if="data.goLive" :checklist="data.goLive" />
        <dl class="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-4 gap-4 text-sm">
          <div class="p-4 rounded-xl border border-calm-2" data-testid="admin-flow-usage">
            <dt class="text-carbon-3 text-[11px]">Device usage last seen</dt>
            <dd class="text-carbon font-semibold mt-1">{{ agoWords(data.flow.usageLastSeen, checkedAt) }}</dd>
          </div>
          <div
            v-for="p in data.flow.providers"
            :key="p.provider"
            class="p-4 rounded-xl border border-calm-2"
            :data-testid="`admin-flow-provider-${p.provider}`"
          >
            <dt class="text-carbon-3 text-[11px]" title="Covers the whole company, not only your region">{{ p.label }}, last pulled from every source</dt>
            <dd class="text-carbon font-semibold mt-1">{{ providerReadWords(p, checkedAt) }}</dd>
          </div>
          <div class="p-4 rounded-xl border border-calm-2" data-testid="admin-flow-settled">
            <dt class="text-carbon-3 text-[11px]">Last finished day</dt>
            <dd class="text-carbon font-semibold mt-1">{{ dayWords(data.flow.settledThrough) }} (UTC)</dd>
          </div>
        </dl>
      </section>

      <section aria-labelledby="facts-h" data-testid="admin-facts">
        <h2 id="facts-h" class="text-base font-bold text-carbon tracking-tight mb-3">
          {{ data.scope.kind === 'all' ? 'All regions' : data.scope.name }}
        </h2>
        <div class="grid grid-cols-2 lg:grid-cols-3 gap-4" data-testid="admin-overview-stats">
          <NuxtLink to="/admin/users" class="block p-4 rounded-xl border border-calm-2 bg-paper no-underline hover:border-brand-harmony/40" data-testid="admin-stat-teammates">
            <div class="text-2xl font-bold text-carbon tabular-nums leading-none">{{ data.facts.teammates.toLocaleString('en-AU') }}</div>
            <div class="text-[11px] text-carbon-3 mt-1.5">Teammates</div>
          </NuxtLink>
          <div class="p-4 rounded-xl border border-calm-2 bg-paper" data-testid="admin-stat-using">
            <div class="text-2xl font-bold text-carbon tabular-nums leading-none">{{ data.facts.through ? data.facts.usingAiThisMonth.toLocaleString('en-AU') : '-' }}</div>
            <div class="text-[11px] text-carbon-3 mt-1.5">Using AI this month<span v-if="data.facts.through">, up to {{ dayWords(data.facts.through) }}</span></div>
          </div>
          <div class="p-4 rounded-xl border border-calm-2 bg-paper" data-testid="admin-stat-spend">
            <div class="text-2xl font-bold text-carbon tabular-nums leading-none">{{ data.facts.through ? formatUsd(data.facts.spendThisMonthUsd) : '-' }}</div>
            <div class="text-[11px] text-carbon-3 mt-1.5">Spend this month<span v-if="data.facts.through">, up to {{ dayWords(data.facts.through) }}</span></div>
          </div>
        </div>
        <p v-if="!data.facts.through" class="text-xs text-carbon-3 mt-2">No day of this month is complete yet.</p>
      </section>

      <AdminAdoptionByUnit v-if="data.adoption" class="mt-10" :adoption="data.adoption" />
    </template>
  </div>
  <div v-else class="max-w-[1600px] mx-auto px-10 py-16 text-center" data-admin-page="/admin">
    <div class="text-lg font-bold text-carbon">Admin access required.</div>
    <p class="text-sm text-carbon-2 mt-2">Sign in as an admin to view this page.</p>
  </div>
</template>
