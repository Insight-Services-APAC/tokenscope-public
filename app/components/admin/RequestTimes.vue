<script setup lang="ts">
import { computed, onMounted, ref } from 'vue'
import { fmtDurationMs, fmtInstant } from '../../composables/useFormat'
import { useViewerZone } from '../../composables/useViewerZone'
import { workerLabel } from '#shared/workers/worker-labels'
import { REQUEST_TIMES_RANKED_MIN, buildLabel, isClearChange, type RequestTimesResponse, type RouteHour, type RouteHoursResponse, type RouteTimes } from '#shared/observability/request-times'

const { timeZone } = useViewerZone()

const SHOWN = 15

const data = ref<RequestTimesResponse | null>(null)
const error = ref<unknown>(null)
const forbidden = computed(() => (error.value as { statusCode?: number } | null)?.statusCode === 403)

async function load() {
  error.value = null
  try {
    data.value = await $fetch<RequestTimesResponse>('/api/v1/admin/diagnostics/request-times')
  } catch (e) {
    error.value = e
  }
}
onMounted(load)

const kind = ref<'pages' | 'api'>('pages')
const showAll = ref(false)
const ofKind = computed(() => (data.value?.routes ?? []).filter((r) => r.page === (kind.value === 'pages')))
const rows = computed(() => (showAll.value ? ofKind.value : ofKind.value.slice(0, SHOWN)))

function choose(next: 'pages' | 'api') {
  kind.value = next
  showAll.value = false
  open.value = null
}

const nothingKept = computed(() => !data.value?.current && data.value?.recentErrors.length === 0)
const count = (n: number) => n.toLocaleString('en-US')
const time = (ms: number | undefined) => (ms === undefined ? '–' : `about ${fmtDurationMs(Number(ms.toPrecision(2)))}`)
const at = (iso: string) => fmtInstant(iso, timeZone.value)

const ranked = (r: RouteTimes) => (r.current?.requests ?? 0) >= REQUEST_TIMES_RANKED_MIN

function change(r: RouteTimes): { words: string; slower: boolean } {
  if (!ranked(r)) return { words: 'too few to rank', slower: false }
  if (!r.current || !r.previous) return { words: '–', slower: false }
  if (r.previous.requests < REQUEST_TIMES_RANKED_MIN) return { words: 'too few to compare', slower: false }
  if (!isClearChange(r.current.p95Ms, r.previous.p95Ms)) return { words: 'no clear change', slower: false }
  const times = r.current.p95Ms / r.previous.p95Ms
  if (times >= 2) return { words: `about ${Number(times.toPrecision(2))} times as long`, slower: true }
  return { words: `about ${Math.round(Math.abs(times - 1) * 100)}% ${times > 1 ? 'slower' : 'faster'}`, slower: times > 1 }
}

const open = ref<string | null>(null)
const hours = ref<RouteHour[] | null>(null)
const hoursError = ref<unknown>(null)

async function loadHours(route: string) {
  hours.value = null
  hoursError.value = null
  try {
    const res = await $fetch<RouteHoursResponse>('/api/v1/admin/diagnostics/request-times/hours', { query: { route } })
    if (open.value === route) hours.value = res.hours
  } catch (e) {
    if (open.value === route) hoursError.value = e
  }
}

function toggle(route: string) {
  open.value = open.value === route ? null : route
  if (open.value) void loadHours(route)
}

const jobWords = (h: RouteHour) => h.jobs.map((j) => `${workerLabel(j.worker)?.title ?? j.worker} ${j.minutes} min`).join(', ')
</script>

<template>
  <div data-testid="admin-request-times" :aria-busy="data === null && error === null ? 'true' : undefined">
    <p class="text-sm text-carbon-2 mb-3">
      How long the server took to answer, by page and by API route, kept for 28 days. Time on the network and in the browser is not in it. Only answers count: redirects, refusals and failures are left out of the times.
    </p>

    <p v-if="forbidden" class="text-sm text-carbon-2" data-testid="admin-request-times-scoped">Only an Admin of the whole organisation can see this.</p>
    <UiFetchErrorBanner v-else-if="error" :error="error" label="page and request times" @retry="load()" />
    <p v-else-if="data === null" class="text-sm text-carbon-2">Loading…</p>

    <template v-else>
      <p v-if="!data.recording" class="text-sm text-carbon mb-3" data-testid="admin-request-times-off">
        Recording is off: this installation sets <code>NUXT_SERVER_TIMING=off</code>. {{ nothingKept ? 'Nothing was kept before.' : 'What was kept before is shown until it is 28 days old.' }}
      </p>
      <p v-if="nothingKept && data.recording" class="text-sm text-carbon-2" data-testid="admin-request-times-empty">
        Nothing kept yet. Times appear within a minute or two of the first requests.
      </p>
      <template v-else-if="!nothingKept">
        <p v-if="data.current" class="text-sm text-carbon mb-3" data-testid="admin-request-times-versions">
          Version {{ buildLabel(data.current.build) }}, recorded since {{ at(data.current.firstHour) }}<template v-if="data.previous">, compared with {{ buildLabel(data.previous.build) }}, last recorded in the hour from {{ at(data.previous.lastHour) }}. Each version counts its last 7 days.</template><template v-else>. No previous version was recorded in the last 28 days, so there is nothing to compare with.</template> Times of day are in {{ timeZone }}.
        </p>

        <div class="flex gap-2 mb-3" role="group" aria-label="What to show">
          <UiButton :kind="kind === 'pages' ? 'primary' : 'secondary'" size="sm" :aria-pressed="kind === 'pages'" data-testid="admin-request-times-pages" @click="choose('pages')">Pages</UiButton>
          <UiButton :kind="kind === 'api' ? 'primary' : 'secondary'" size="sm" :aria-pressed="kind === 'api'" data-testid="admin-request-times-api" @click="choose('api')">API</UiButton>
        </div>

        <p v-if="ofKind.length === 0" class="text-sm text-carbon-2">None recorded yet.</p>
        <div v-else class="relative overflow-x-auto border border-calm-2 rounded-xl">
          <table class="w-full text-sm border-collapse tabular-nums" data-testid="admin-request-times-table">
            <caption class="sr-only">{{ kind === 'pages' ? 'Pages' : 'API routes' }}, slowest first</caption>
            <thead>
              <tr class="text-left text-[11px] text-carbon-2 border-b border-calm-2">
                <th scope="col" class="px-3 py-2 font-semibold">{{ kind === 'pages' ? 'Page' : 'Route' }}</th>
                <th scope="col" class="px-3 py-2 font-semibold text-right">Answers</th>
                <th scope="col" class="px-3 py-2 font-semibold text-right">Half took under</th>
                <th scope="col" class="px-3 py-2 font-semibold text-right">95 in 100 took under</th>
                <th scope="col" class="px-3 py-2 font-semibold text-right">Previous version, 95 in 100</th>
                <th scope="col" class="px-3 py-2 font-semibold text-right">Change</th>
                <th scope="col" class="px-3 py-2 font-semibold text-right">Errors, 24 hours</th>
              </tr>
            </thead>
            <tbody class="divide-y divide-calm-2">
              <template v-for="r in rows" :key="r.route">
                <tr :data-testid="`admin-request-times-row-${r.route}`">
                  <th scope="row" class="px-3 py-1 text-left font-normal">
                    <button type="button" class="min-h-[44px] min-w-48 text-left font-mono text-xs text-brand-harmony hover:underline break-all" :aria-expanded="open === r.route" @click="toggle(r.route)">{{ r.route }}</button>
                  </th>
                  <td class="px-3 py-1 text-right" :class="ranked(r) ? 'text-carbon' : 'text-carbon-2'">{{ count(r.current?.requests ?? 0) }}</td>
                  <td class="px-3 py-1 text-right" :class="ranked(r) ? 'text-carbon' : 'text-carbon-2'">{{ time(r.current?.p50Ms) }}</td>
                  <td class="px-3 py-1 text-right" :class="ranked(r) ? 'text-carbon' : 'text-carbon-2'">{{ time(r.current?.p95Ms) }}</td>
                  <td class="px-3 py-1 text-right text-carbon-2">{{ time(r.previous?.p95Ms) }}</td>
                  <td class="px-3 py-1 text-right" :class="change(r).slower ? 'text-brand-hunger font-semibold' : 'text-carbon-2'">{{ change(r).words }}</td>
                  <td class="px-3 py-1 text-right" :class="r.errors > 0 ? 'text-brand-hunger font-semibold' : 'text-carbon-2'">{{ count(r.errors) }}</td>
                </tr>
                <tr v-if="open === r.route">
                  <td colspan="7" class="px-3 pb-3" :data-testid="`admin-request-times-hours-${r.route}`">
                    <UiFetchErrorBanner v-if="hoursError" :error="hoursError" label="this route's hours" @retry="loadHours(r.route)" />
                    <p v-else-if="hours === null" class="text-xs text-carbon-2">Loading…</p>
                    <p v-else-if="hours.length === 0" class="text-xs text-carbon-2">No answers in the last 3 days.</p>
                    <table v-else class="w-full text-xs border-collapse">
                      <caption class="text-left text-carbon-2 pb-1">The last 3 days, by hour, with the background jobs that ran for a minute or more in that hour</caption>
                      <thead>
                        <tr class="text-left text-[11px] text-carbon-2">
                          <th scope="col" class="pr-3 py-1 font-semibold">Hour from</th>
                          <th scope="col" class="pr-3 py-1 font-semibold">Version</th>
                          <th scope="col" class="pr-3 py-1 font-semibold text-right">Answers</th>
                          <th scope="col" class="pr-3 py-1 font-semibold text-right">Half under</th>
                          <th scope="col" class="pr-3 py-1 font-semibold text-right">95 in 100 under</th>
                          <th scope="col" class="py-1 font-semibold">Background jobs</th>
                        </tr>
                      </thead>
                      <tbody>
                        <tr v-for="h in hours" :key="`${h.hour} ${h.build}`" class="border-t border-calm-2">
                          <td class="pr-3 py-1 whitespace-nowrap">{{ at(h.hour) }}</td>
                          <td class="pr-3 py-1">{{ buildLabel(h.build) }}</td>
                          <td class="pr-3 py-1 text-right">{{ count(h.requests) }}</td>
                          <td class="pr-3 py-1 text-right">{{ time(h.p50Ms) }}</td>
                          <td class="pr-3 py-1 text-right">{{ time(h.p95Ms) }}</td>
                          <td class="py-1 text-carbon-2">{{ jobWords(h) || 'none' }}</td>
                        </tr>
                      </tbody>
                    </table>
                  </td>
                </tr>
              </template>
            </tbody>
          </table>
        </div>
        <p v-if="ofKind.length > SHOWN" class="mt-2 text-sm text-carbon-2">
          <template v-if="!showAll">Showing the {{ SHOWN }} slowest of {{ count(ofKind.length) }}.</template>
          <button type="button" class="ml-1 min-h-[44px] font-semibold text-brand-harmony hover:underline" :aria-expanded="showAll" data-testid="admin-request-times-more" @click="showAll = !showAll">
            {{ showAll ? 'Show fewer' : 'Show all' }}
          </button>
        </p>

        <h3 class="text-sm font-bold text-carbon mt-5 mb-2">Errors in the last 24 hours</h3>
        <p v-if="data.recentErrors.length === 0" class="text-sm text-carbon-2" data-testid="admin-request-times-no-errors">None{{ data.recording ? '' : ' kept, as recording is off' }}.</p>
        <ul v-else class="divide-y divide-calm-2 text-sm" data-testid="admin-request-times-errors">
          <li v-for="e in data.recentErrors" :key="`${e.route} ${e.errorClass}`" class="py-2 flex flex-wrap gap-x-4">
            <span class="font-mono text-xs text-carbon break-all">{{ e.route }}</span>
            <span class="text-carbon">{{ e.errorClass }}</span>
            <span class="text-carbon-2">{{ count(e.errors) }} {{ e.errors === 1 ? 'time' : 'times' }}, last {{ at(e.lastAt) }}</span>
          </li>
        </ul>
      </template>
    </template>
  </div>
</template>
