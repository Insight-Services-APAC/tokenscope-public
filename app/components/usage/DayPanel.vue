<script setup lang="ts">
import { computed, nextTick, onMounted, ref, watch } from 'vue'
import { fmtUsd, fmtUtcWeekdayDay } from '../../composables/useFormat'
import { CHART_PALETTE } from '../../composables/useChartScale'
import {
  activeMinutes,
  busiestStretch,
  dayLead,
  fmtActive,
  fmtMinute,
  MINUTES_PER_DAY,
  NO_PROJECT_LABEL,
  NO_USAGE_LABEL,
  packLanes,
  WINDOW_MINUTES,
} from '#shared/usage/day-lanes'
import type { UsageDayProjectPart, UsageDayResponse, UsageDaySession } from '#shared/schemas/usage-day'
import { allocateCents } from '#shared/usage/allocate-cents'

const props = defineProps<{ day: string; stillFilling?: boolean }>()
const emit = defineEmits<{ close: [] }>()

const data = ref<UsageDayResponse | null>(null)
const failed = ref(false)
const loading = ref(true)
const asTable = ref(false)
const heading = ref<HTMLElement | null>(null)

async function load() {
  loading.value = true
  failed.value = false
  const wanted = props.day
  try {
    const res = await $fetch<UsageDayResponse>('/api/v1/me/usage/day', { query: { day: wanted } })
    if (wanted === props.day) data.value = res
  } catch {
    if (wanted === props.day) {
      data.value = null
      failed.value = true
    }
  } finally {
    if (wanted === props.day) loading.value = false
  }
}

onMounted(async () => {
  await load()
  await nextTick()
  heading.value?.focus()
})
watch(
  () => props.day,
  () => {
    asTable.value = false
    void load()
  },
)

const dayLabel = computed(() => fmtUtcWeekdayDay(props.day))
const filling = computed(() => data.value?.still_filling ?? props.stillFilling ?? false)

const sessions = computed(() => data.value?.sessions ?? [])
const byId = computed(() => new Map(sessions.value.map((s) => [s.session_id, s])))
const partName = (p: UsageDayProjectPart) => p.project_display_name ?? p.project_code ?? NO_PROJECT_LABEL
const biggest = (s: UsageDaySession) =>
  s.projects.reduce<UsageDayProjectPart | null>(
    (top, p) => (top === null || Number(p.cost_usd) > Number(top.cost_usd) ? p : top),
    null,
  )
const keyOf = (s: UsageDaySession) => biggest(s)?.project_code ?? null
const nameOf = (s: UsageDaySession) => {
  const top = biggest(s)
  return top ? partName(top) : NO_USAGE_LABEL
}
const projectCell = (s: UsageDaySession) =>
  s.projects.length > 1
    ? `Several projects: ${[...s.projects].sort((a, b) => Number(b.cost_usd) - Number(a.cost_usd)).map((p) => `${partName(p)} ${fmtUsd(Number(p.cost_usd))}`).join(', ')}`
    : nameOf(s)

const lanes = computed(() =>
  packLanes(
    props.day,
    sessions.value.map((s) => ({ id: s.session_id, firstAt: s.first_at, lastAt: s.last_at, projectKey: keyOf(s), windows: s.windows.map((w) => w.start_min) })),
  ),
)
const laneCount = computed(() => lanes.value.reduce((a, l) => Math.max(a, l.lane + 1), 0))
const windowsOf = (s: UsageDaySession) => s.windows.map((w) => w.start_min)
const working = computed(() => sessions.value.filter((s) => s.windows.length > 0))
const stretch = computed(() =>
  busiestStretch(working.value.map((s) => ({ id: s.session_id, windows: windowsOf(s) }))),
)
const lead = computed(() =>
  dayLead(working.value.length || lanes.value.length, stretch.value, (id) => {
    const s = byId.value.get(id)
    return { key: s ? keyOf(s) : null, name: s ? nameOf(s) : NO_PROJECT_LABEL }
  }),
)
const leadText = computed(() => lead.value.map((p) => p.text).join(''))

const projects = computed(() => {
  const m = new Map<string | null, { key: string | null; name: string; usd: number }>()
  for (const s of sessions.value) {
    for (const part of s.projects) {
      const key = part.project_code
      const cur = m.get(key) ?? { key, name: partName(part), usd: 0 }
      cur.usd += Number(part.cost_usd)
      m.set(key, cur)
    }
  }
  const named = [...m.values()].filter((p) => p.key !== null).sort((a, b) => b.usd - a.usd)
  const none = m.get(null)
  return [
    ...named.map((p, i) => ({ ...p, colour: CHART_PALETTE[i % (CHART_PALETTE.length - 1)]! })),
    ...(none ? [{ ...none, name: NO_PROJECT_LABEL, colour: 'var(--carbon-3)' }] : []),
  ]
})
const colourOf = (key: string | null) =>
  projects.value.find((p) => p.key === key)?.colour ?? 'var(--carbon-3)'

const W = 720
const PAD = { left: 8, right: 8, top: 4, bottom: 18 }
const LANE_H = 16
const LANE_GAP = 6
const innerW = W - PAD.left - PAD.right
const bodyH = computed(() => Math.max(1, laneCount.value) * (LANE_H + LANE_GAP) - LANE_GAP)
const svgH = computed(() => PAD.top + bodyH.value + PAD.bottom)
const px = (min: number) => PAD.left + (min / MINUTES_PER_DAY) * innerW
const HOURS = [0, 6, 12, 18, 24]

// why(invariant): the marks' shown cents are shared out from the session's day cost, so they add up to the figure the session shows
const markCosts = (s: UsageDaySession) => allocateCents(s.windows.map((w) => Number(w.cost_usd)), Number(s.cost_usd))
const bars = computed(() =>
  lanes.value.map((l) => {
    const s = byId.value.get(l.id)!
    return {
      id: l.id,
      x: px(l.startMin),
      width: Math.max(3, px(l.endMin) - px(l.startMin)),
      y: PAD.top + l.lane * (LANE_H + LANE_GAP),
      colour: colourOf(l.projectKey),
      marks: markCosts(s).map((usd, i) => {
        const w = s.windows[i]!
        return {
          x: px(w.start_min),
          width: px(w.start_min + WINDOW_MINUTES) - px(w.start_min),
          title: `${fmtMinute(w.start_min)} to ${fmtMinute(w.start_min + WINDOW_MINUTES)} UTC, ${fmtUsd(usd)}`,
        }
      }),
      title: `${shortId(l.id)}, ${projectCell(s)},${fmtMinute(l.startMin)} to ${fmtMinute(l.endMin)} UTC, ${fmtUsd(Number(s.cost_usd))}`,
    }
  }),
)
const box = computed(() =>
  stretch.value && stretch.value.peak >= 2
    ? {
        x: px(stretch.value.startMin) - 2,
        width: px(stretch.value.endMin) - px(stretch.value.startMin) + 4,
        y: PAD.top - 3,
        height: bodyH.value + 6,
      }
    : null,
)

const shortId = (id: string) => id.slice(0, 8)
const rows = computed(() =>
  lanes.value
    .map((l) => ({ lane: l, s: byId.value.get(l.id)! }))
    .sort((a, b) => a.lane.startMin - b.lane.startMin || (a.s.session_id < b.s.session_id ? -1 : 1)),
)

const chartLabel = computed(() => {
  const n = lanes.value.length
  const w = working.value.length
  const base = `Session lanes for ${dayLabel.value} (UTC) across 24 hours: ${n} ${n === 1 ? 'session' : 'sessions'}, ${w} with usage. Faint bars show when a session was open, solid marks the 15-minute windows with usage.`
  return `${base} ${leadText.value} The table view lists the same sessions.`
})
</script>

<template>
  <section
    class="mt-4 pt-3 border-t border-calm-2"
    aria-labelledby="day-panel-heading"
    data-testid="day-panel"
    @keydown.esc.stop="emit('close')"
  >
    <div class="flex items-start justify-between gap-3">
      <div>
        <UiEyebrow>
          <span id="day-panel-heading" ref="heading" tabindex="-1" class="outline-none focus-visible:underline" data-testid="day-panel-eyebrow">Your day · {{ dayLabel }} (UTC) · only you see this</span>
        </UiEyebrow>
      </div>
      <button
        type="button"
        class="text-[11px] px-2 py-0.5 rounded border border-calm-2 text-carbon-2"
        data-testid="day-panel-close"
        @click="emit('close')"
      >Close</button>
    </div>

    <p v-if="filling" class="text-[11px] text-carbon-3 italic mt-1" data-testid="day-panel-filling">
      This day is still filling: sessions are drawn as far as they have got.
    </p>

    <p v-if="loading" class="text-xs text-carbon-3 py-6 text-center" role="status" data-testid="day-panel-loading">Loading this day…</p>
    <div v-else-if="failed" class="py-4 text-xs text-carbon-2" role="alert" data-testid="day-panel-error">
      This day could not be loaded.
      <button type="button" class="underline text-brand-harmony" @click="load()">Try again</button>
    </div>
    <template v-else-if="data">
      <p class="text-[15px] text-carbon mt-2" data-testid="day-panel-lead">
        <template v-for="(p, i) in lead" :key="i"><b v-if="p.strong">{{ p.text }}</b><template v-else>{{ p.text }}</template></template>
      </p>

      <template v-if="lanes.length">
        <svg
          v-if="!asTable"
          :viewBox="`0 0 ${W} ${svgH}`"
          class="w-full mt-2"
          role="img"
          :aria-label="chartLabel"
          data-testid="day-lanes"
        >
          <g v-for="h in HOURS" :key="h">
            <line
              :x1="px(h * 60)" :x2="px(h * 60)" :y1="PAD.top" :y2="PAD.top + bodyH"
              stroke="var(--calm-2, #eee)" stroke-width="1"
            />
            <text
              :x="px(h * 60)" :y="svgH - 4"
              :text-anchor="h === 0 ? 'start' : h === 24 ? 'end' : 'middle'"
              class="fill-carbon-3" font-size="9"
            >{{ String(h).padStart(2, '0') }}</text>
          </g>
          <rect
            v-if="box"
            :x="box.x" :y="box.y" :width="box.width" :height="box.height" rx="4"
            fill="none" stroke="var(--carbon-2, #5a4d45)" stroke-width="1.2" stroke-dasharray="4 3"
            data-testid="day-busiest-box"
          />
          <g v-for="b in bars" :key="b.id">
            <rect
              :x="b.x" :y="b.y" :width="b.width" :height="LANE_H" rx="4"
              :fill="b.colour" fill-opacity="0.22"
              data-testid="day-bar"
            ><title>{{ b.title }}</title></rect>
            <rect
              v-for="(m, i) in b.marks"
              :key="i"
              :x="m.x" :y="b.y" :width="m.width" :height="LANE_H" rx="2"
              :fill="b.colour"
              data-testid="day-mark"
            ><title>{{ m.title }}</title></rect>
          </g>
        </svg>

        <div v-if="!asTable" class="flex flex-wrap items-center gap-x-4 gap-y-1 mt-1" data-testid="day-legend">
          <span v-for="p in projects" :key="p.key ?? ''" class="inline-flex items-center gap-1.5 text-[11px] text-carbon-2">
            <span class="inline-block w-2.5 h-2.5 rounded-sm" :style="{ background: p.colour }" aria-hidden="true" />
            {{ p.name }} {{ fmtUsd(p.usd) }}
          </span>
          <span v-if="box" class="text-[11px] text-carbon-3">dashed box: the busiest stretch</span>
        </div>

        <div v-else class="overflow-x-auto mt-2" data-testid="day-table">
          <table class="w-full text-[12px]">
            <caption class="sr-only">Sessions on {{ dayLabel }} (UTC). Each cost is the cost on this UTC day.</caption>
            <thead>
              <tr class="border-b border-calm-2">
                <th scope="col" class="text-left font-bold text-carbon-3 px-2 py-1.5">Session</th>
                <th scope="col" class="text-left font-bold text-carbon-3 px-2 py-1.5">Project</th>
                <th scope="col" class="text-right font-bold text-carbon-3 px-2 py-1.5 whitespace-nowrap">Start (UTC)</th>
                <th scope="col" class="text-right font-bold text-carbon-3 px-2 py-1.5 whitespace-nowrap">End (UTC)</th>
                <th scope="col" class="text-right font-bold text-carbon-3 px-2 py-1.5 whitespace-nowrap">Active</th>
                <th scope="col" class="text-right font-bold text-carbon-3 px-2 py-1.5">Cost</th>
              </tr>
            </thead>
            <tbody class="divide-y divide-calm-1">
              <tr v-for="r in rows" :key="r.s.session_id" data-testid="day-table-row">
                <th scope="row" class="text-left font-normal text-carbon px-2 py-1">
                  <span class="font-mono">{{ shortId(r.s.session_id) }}</span><span v-if="r.s.device_name" class="text-carbon-3"> · {{ r.s.device_name }}</span>
                </th>
                <td class="px-2 py-1 text-carbon-2" data-testid="day-table-project">{{ projectCell(r.s) }}</td>
                <td class="px-2 py-1 text-right tabular-nums">{{ fmtMinute(r.lane.startMin) }}</td>
                <td class="px-2 py-1 text-right tabular-nums">{{ fmtMinute(r.lane.endMin) }}</td>
                <td class="px-2 py-1 text-right tabular-nums" data-testid="day-table-active">
                  <template v-if="r.s.windows.length">
                    <details data-testid="day-table-windows">
                      <summary class="cursor-pointer">{{ fmtActive(activeMinutes(windowsOf(r.s))) }}</summary>
                      <ul class="list-none p-0 m-0 mt-1 text-[11px] text-carbon-2">
                        <li v-for="(usd, i) in markCosts(r.s)" :key="r.s.windows[i]!.start_min">{{ fmtMinute(r.s.windows[i]!.start_min) }} to {{ fmtMinute(r.s.windows[i]!.start_min + WINDOW_MINUTES) }} UTC, {{ fmtUsd(usd) }}</li>
                      </ul>
                    </details>
                  </template>
                  <template v-else>–</template>
                </td>
                <td class="px-2 py-1 text-right tabular-nums">{{ fmtUsd(Number(r.s.cost_usd)) }}</td>
              </tr>
            </tbody>
            <tfoot>
              <tr class="border-t border-calm-2 font-semibold">
                <th scope="row" colspan="5" class="text-left px-2 py-1">Total</th>
                <td class="px-2 py-1 text-right tabular-nums" data-testid="day-table-total">{{ fmtUsd(Number(data.total_usd)) }}</td>
              </tr>
            </tfoot>
          </table>
          <p class="text-[11px] text-carbon-3 mt-1" data-testid="day-midnight-note">
            Times and costs are for this UTC day only: a session that ran across midnight shows just its part of this day.
          </p>
        </div>

        <p v-if="data.truncated" class="text-[11px] text-carbon-3 mt-1" data-testid="day-truncated">
          Showing the costliest sessions of this day only.
        </p>
        <button
          type="button"
          class="text-[12px] text-brand-harmony underline mt-2"
          data-testid="day-view-toggle"
          @click="asTable = !asTable"
        >{{ asTable ? 'Show the day as lanes' : 'Show the day as a table' }}</button>
      </template>
    </template>
  </section>
</template>
