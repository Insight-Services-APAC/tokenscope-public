<script setup lang="ts">
import { computed, ref } from 'vue'
import UiCard from '../ui/Card.vue'
import UiButton from '../ui/Button.vue'
import PreviewBadge from './PreviewBadge.vue'
import EstimatedBadge from './EstimatedBadge.vue'
import ChartsViewSwitch from '../charts/ViewSwitch.vue'
import { useM365 } from '../../composables/useM365'
import { useViewerZone } from '../../composables/useViewerZone'
import { fmtSessionSpan, fmtUsd, fmtUtcDay } from '../../composables/useFormat'
import { formatCredits } from './types'
import type { TagTarget } from '../home/TagSessionDialog.vue'

interface MySession {
  id: string
  day: string
  firstAt: string | null
  lastAt: string | null
  credits: number
  usd: number | null
  projectId: string | null
  projectCode: string | null
  projectName: string | null
  noProject: boolean
  activity: string | null
}
interface MyUsageBody {
  today: string
  coverage: 'per-person' | 'company' | 'none'
  window: { from: string; to: string }
  credits: number
  usd: number | null
  unpricedMonths: string[]
  days: { day: string; state: 'complete' | 'filling' | 'missing'; credits: number | null }[]
  sessions: MySession[]
  sessionCount: number
}
type Balance =
  | { state: 'none' | 'not-found' }
  | { state: 'missing' | 'denied' | 'failed'; readAt: string }
  | {
      state: 'ok'
      readAt: string
      resetsOn: string
      limit: { value: number; consumed: number | null; remaining: number | null; serviceId: string } | null
      stopped: boolean
    }

const props = defineProps<{ month?: string | null; from?: string | null; to?: string | null }>()
const emit = defineEmits<{ retag: [target: TagTarget] }>()

const query = computed(() => ({
  month: props.month ?? undefined,
  from: props.from ?? undefined,
  to: props.to ?? undefined,
}))
const { data, absent, ready, failed, refresh } = useM365<MyUsageBody>('/api/v1/me/m365', query)
const perPerson = computed(() => data.value?.coverage === 'per-person')
const balanceRead = useM365<Balance>('/api/v1/me/m365/balance')
const balance = computed(() => balanceRead.data.value)

defineExpose({ refresh })

const { timeZone, isLocal } = useViewerZone()
const view = ref<'chart' | 'table'>('chart')

const W = 720
const H = 120
const maxCredits = computed(() => Math.max(1, ...(data.value?.days ?? []).map((d) => d.credits ?? 0)))
const bars = computed(() => {
  const days = data.value?.days ?? []
  const slot = days.length ? W / days.length : W
  return days.map((d, i) => {
    const h = d.credits == null ? 0 : Math.max(d.credits > 0 ? 1 : 0, (d.credits / maxCredits.value) * (H - 8))
    return { ...d, x: i * slot + slot * 0.15, w: Math.max(1, slot * 0.7), h, y: H - h }
  })
})
const missingDays = computed(() => (data.value?.days ?? []).filter((d) => d.state === 'missing').length)
const fillingDays = computed(() => (data.value?.days ?? []).filter((d) => d.state === 'filling').length)
const textAlternative = computed(() => {
  const days = data.value?.days ?? []
  if (!days.length) return 'No days in this window yet.'
  const top = [...days].filter((d) => d.credits != null).sort((a, b) => (b.credits ?? 0) - (a.credits ?? 0))[0]
  const parts = [`${days.length} days from ${fmtUtcDay(days[0]!.day)} to ${fmtUtcDay(days[days.length - 1]!.day)}`]
  if (top && (top.credits ?? 0) > 0) parts.push(`most on ${fmtUtcDay(top.day)} with ${formatCredits(top.credits ?? 0)}`)
  if (missingDays.value) parts.push(`${missingDays.value} not reported by Microsoft yet`)
  if (fillingDays.value) parts.push(`${fillingDays.value} still filling`)
  return `Credits per day: ${parts.join('; ')}.`
})

function sessionWhen(s: MySession): string {
  if (!s.lastAt && !s.firstAt) return `${fmtUtcDay(s.day)}, time not reported`
  return fmtSessionSpan(s.firstAt, s.lastAt ?? s.firstAt, timeZone.value, { utcLabel: !isLocal.value })
}
function sessionProject(s: MySession): string {
  if (s.projectCode) return s.projectName ?? s.projectCode
  return s.noProject ? 'Not on a project' : 'Not tagged'
}
function tag(s: MySession) {
  emit('retag', {
    session_id: s.id,
    instance_id: null,
    tool: 'm365-copilot',
    cost_usd: s.usd ?? 0,
    tokens: null,
    first_event: s.firstAt ?? undefined,
    last_event: s.lastAt ?? s.day,
    project_id: s.projectId,
    no_project: s.noProject,
    activity: s.activity,
    assign_url: `/api/v1/me/m365/sessions/${s.id}/assign`,
    subject_kind: 'session',
    subject_label: sessionWhen(s),
  })
}

const limitPct = computed(() => {
  const b = balance.value
  if (b?.state !== 'ok' || !b.limit || b.limit.consumed == null || b.limit.value <= 0) return null
  return Math.min(100, Math.round((b.limit.consumed / b.limit.value) * 100))
})
</script>

<template>
  <p
    v-if="!absent && ready && data && data.coverage === 'company'"
    class="text-[12.5px] text-carbon-2 flex flex-wrap items-center gap-2"
    data-testid="m365-my-usage-company"
  >
    <span class="inline-block w-2 h-2 rounded-full" style="background: var(--lane-m365)" aria-hidden="true" />
    Microsoft 365 Copilot is tracked for the whole company, not per person.
    <PreviewBadge />
  </p>
  <UiCard v-else-if="!absent && (failed || perPerson || !ready)" data-testid="m365-my-usage-card">
    <div class="flex flex-wrap items-center justify-between gap-2 mb-3">
      <h2 class="text-[15px] font-bold text-carbon flex items-center gap-2">
        <span class="inline-block w-2.5 h-2.5 rounded-full" style="background: var(--lane-m365)" aria-hidden="true" />
        Microsoft 365 Copilot: what you used
        <PreviewBadge />
      </h2>
      <span v-if="data && perPerson" class="text-[11.5px] text-carbon-3">{{ fmtUtcDay(data.window.from) }} to {{ fmtUtcDay(data.window.to) }}, UTC days</span>
    </div>

    <p v-if="failed" class="text-[12.5px] text-rag-red" role="alert" data-testid="m365-my-usage-error">
      Your Microsoft 365 Copilot use could not be loaded.
      <UiButton kind="ghost" size="sm" @click="refresh()">Try again</UiButton>
    </p>
    <p v-else-if="!ready" class="text-[12.5px] text-carbon-3" aria-busy="true" data-testid="m365-my-usage-loading">Loading your Microsoft 365 Copilot use…</p>

    <template v-else-if="data">
      <div class="flex flex-wrap items-baseline gap-x-6 gap-y-1 mb-3">
        <div>
          <div class="text-[22px] font-bold text-carbon" style="font-variant-numeric: tabular-nums" data-testid="m365-my-credits">{{ formatCredits(data.credits) }}</div>
          <div class="text-[11.5px] text-carbon-3">billable use in this window</div>
        </div>
        <div>
          <div class="text-[16px] font-semibold text-carbon flex items-center gap-2" data-testid="m365-my-usd">
            <template v-if="data.usd != null">{{ fmtUsd(data.usd) }} <EstimatedBadge /></template>
            <template v-else>Dollars incomplete</template>
          </div>
          <div class="text-[11.5px] text-carbon-3">
            <template v-if="data.unpricedMonths.length">No credit price is set for {{ data.unpricedMonths.join(', ') }} yet; an admin sets it.</template>
            <template v-else>at your organisation's credit price</template>
          </div>
        </div>
      </div>

      <div v-if="data.credits === 0 && !missingDays && !data.sessions.length" class="text-[12.5px] text-carbon-2 mb-3" data-testid="m365-my-usage-empty">
        No billable Microsoft 365 Copilot use in this window.
      </div>
      <template v-else>
        <ChartsViewSwitch v-model="view" label="Credits per day: chart or table" />
        <figure v-if="view === 'chart'" class="mb-2">
          <svg :viewBox="`0 0 ${W} ${H}`" preserveAspectRatio="none" class="w-full" :style="{ height: `${H}px` }" role="img" :aria-label="textAlternative" data-testid="m365-my-chart">
            <defs>
              <pattern id="m365-filling" patternUnits="userSpaceOnUse" width="6" height="6" patternTransform="rotate(45)">
                <rect width="6" height="6" fill="var(--lane-m365)" opacity="0.25" />
                <line x1="0" y1="0" x2="0" y2="6" stroke="var(--lane-m365)" stroke-width="3" />
              </pattern>
            </defs>
            <template v-for="b in bars" :key="b.day">
              <rect
                v-if="b.state === 'missing'"
                :x="b.x" :y="H - 6" :width="b.w" height="6"
                fill="none" stroke="currentColor" stroke-dasharray="2 2" class="text-carbon-3"
              ><title>{{ fmtUtcDay(b.day) }}: not reported by Microsoft yet</title></rect>
              <rect
                v-else
                :x="b.x" :y="b.y" :width="b.w" :height="b.h"
                :fill="b.state === 'filling' ? 'url(#m365-filling)' : 'var(--lane-m365)'"
              ><title>{{ fmtUtcDay(b.day) }}: {{ formatCredits(b.credits ?? 0) }}{{ b.state === 'filling' ? ' (still filling)' : '' }}</title></rect>
            </template>
          </svg>
          <figcaption class="text-[11px] text-carbon-3 mt-1">
            {{ textAlternative }}
            <template v-if="fillingDays"> Hatched days may still change.</template>
            <template v-if="missingDays"> Dashed days are not reported yet: they are not zero.</template>
          </figcaption>
        </figure>
        <table v-else class="w-full text-[12px] mb-2" data-testid="m365-my-table">
          <caption class="sr-only">Microsoft 365 Copilot credits per UTC day</caption>
          <thead><tr class="text-left text-carbon-3"><th scope="col" class="py-1">Day (UTC)</th><th scope="col" class="py-1 text-right">Credits</th></tr></thead>
          <tbody>
            <tr v-for="d in data.days" :key="d.day" class="border-t border-calm-2">
              <th scope="row" class="py-1 font-normal">{{ fmtUtcDay(d.day) }}</th>
              <td class="py-1 text-right" style="font-variant-numeric: tabular-nums">
                <template v-if="d.state === 'missing'">not reported yet</template>
                <template v-else>{{ formatCredits(d.credits ?? 0) }}<template v-if="d.state === 'filling'"> (still filling)</template></template>
              </td>
            </tr>
          </tbody>
        </table>

        <h3 class="text-[13px] font-bold text-carbon mt-4 mb-1">Your biggest sessions</h3>
        <p v-if="!data.sessions.length" class="text-[12px] text-carbon-3" data-testid="m365-my-sessions-empty">
          No session big enough to break down in this window. The rest of each day is listed under Activity as a provider-recorded day.
        </p>
        <table v-else class="w-full text-[12px]" data-testid="m365-my-sessions">
          <caption class="sr-only">Your biggest Microsoft 365 Copilot sessions</caption>
          <thead>
            <tr class="text-left text-carbon-3">
              <th scope="col" class="py-1">When</th>
              <th scope="col" class="py-1 text-right">Credits</th>
              <th scope="col" class="py-1 text-right">Dollars</th>
              <th scope="col" class="py-1">Project</th>
              <th scope="col" class="py-1"><span class="sr-only">Actions</span></th>
            </tr>
          </thead>
          <tbody>
            <tr v-for="s in data.sessions" :key="s.id" class="border-t border-calm-2" :data-testid="`m365-my-session-${s.id}`">
              <td class="py-1.5">{{ sessionWhen(s) }}</td>
              <td class="py-1.5 text-right" style="font-variant-numeric: tabular-nums">{{ formatCredits(s.credits) }}</td>
              <td class="py-1.5 text-right" style="font-variant-numeric: tabular-nums">{{ s.usd == null ? 'not priced' : fmtUsd(s.usd) }}</td>
              <td class="py-1.5">{{ sessionProject(s) }}<span v-if="s.activity" class="ml-1 text-carbon-3">· {{ s.activity }}</span></td>
              <td class="py-1.5 text-right">
                <UiButton kind="ghost" size="sm" :data-testid="`m365-my-tag-${s.id}`" @click="tag(s)">{{ s.projectCode || s.noProject ? 'Change' : 'Tag' }}</UiButton>
              </td>
            </tr>
          </tbody>
        </table>
        <p v-if="data.sessionCount > data.sessions.length" class="text-[11.5px] text-carbon-3 mt-1">
          The biggest {{ data.sessions.length }} of {{ data.sessionCount }}; the rest are under Activity.
        </p>
      </template>

      <div class="mt-4 pt-3 border-t border-calm-2 text-[12.5px] text-carbon-2" data-testid="m365-my-limit">
        <template v-if="balance?.state === 'ok' && balance.limit">
          <div class="flex flex-wrap items-baseline gap-x-2">
            <span class="font-semibold text-carbon">Your limit this month:</span>
            <span style="font-variant-numeric: tabular-nums">{{ formatCredits(balance.limit.consumed ?? 0) }} used of {{ formatCredits(balance.limit.value) }}</span>
            <span v-if="balance.stopped" class="font-semibold text-rag-red">Microsoft has stopped Copilot for you until it resets.</span>
          </div>
          <div v-if="limitPct != null" class="h-1.5 rounded bg-calm-2 mt-1.5" role="progressbar" :aria-valuenow="limitPct" aria-valuemin="0" aria-valuemax="100" aria-label="Share of your monthly limit used">
            <div class="h-1.5 rounded" :style="{ width: `${limitPct}%`, background: 'var(--lane-m365)' }" />
          </div>
          <div class="text-[11.5px] text-carbon-3 mt-1">Resets {{ fmtUtcDay(balance.resetsOn) }} (UTC). Microsoft stops Copilot at the limit; TokenScope only shows it.</div>
        </template>
        <template v-else-if="balance?.state === 'ok'">No monthly limit is set for you.</template>
        <template v-else-if="balance?.state === 'denied'">Your limit can't be shown: TokenScope is not allowed to read it.</template>
        <template v-else-if="balance?.state === 'missing'">Microsoft has no limit figure for you yet.</template>
        <template v-else-if="balance?.state === 'failed' || balanceRead.failed.value">Your limit could not be read from Microsoft just now.</template>
        <template v-else-if="balance?.state === 'not-found'">Microsoft has not named your account yet, so your limit can't be read.</template>
        <template v-else-if="!balanceRead.ready.value">Reading your limit from Microsoft…</template>
      </div>
    </template>
  </UiCard>
</template>
