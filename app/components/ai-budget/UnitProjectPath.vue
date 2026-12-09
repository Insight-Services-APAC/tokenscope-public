<script setup lang="ts">
import { computed, ref, watch } from 'vue'
import { PATH_GROUPS, PATH_LABEL, monthName, pathMonthText, type PathGroup, type UnitProjectPath } from '#shared/ai-budget/unit-project-path'

const props = defineProps<{ unitId: string }>()
const data = ref<UnitProjectPath | null>(null)
const absent = ref(false)
const failed = ref(false)
const asTable = ref(false)
let seq = 0

// why(invariant): the chart is drawn only for a whole response; a 403 or 404 draws nothing, any other failure one line.
function whole(r: unknown): r is UnitProjectPath {
  const p = r as Partial<UnitProjectPath> | null
  return !!p && typeof p.sentence === 'string' && Array.isArray(p.months)
}

async function load(): Promise<void> {
  const mine = ++seq
  data.value = null
  absent.value = false
  failed.value = false
  try {
    const r = await $fetch<UnitProjectPath>(`/api/v1/ai-budget/unit-opening/${props.unitId}/project-path`, { retry: false })
    if (!whole(r)) throw new Error('project path malformed')
    if (mine === seq) data.value = r
  } catch (e) {
    if (mine !== seq) return
    const code = (e as { statusCode?: number }).statusCode
    if (code === 403 || code === 404) absent.value = true
    else failed.value = true
  }
}
watch(() => props.unitId, load, { immediate: true })

// why(invariant): usage placed before the way was recorded exists only in older months, so its group is listed only while a shown month holds some, and leaves the legend as those months roll off
const shown = computed<PathGroup[]>(() =>
  PATH_GROUPS.filter((g) => g !== 'earlier' || (data.value?.months ?? []).some((m) => m.usd.earlier > 0 || (m.pct?.earlier ?? 0) > 0)),
)
const COLOUR: Record<PathGroup, string> = { tagged: '#5a2a82', default: '#9b74c4', earlier: '#e0a13a', none: '#d9d4de' }
const W = 56
const H = 120
const cols = computed(() =>
  (data.value?.months ?? []).map((m, i) => {
    let y = 0
    const segs = m.pct
      ? PATH_GROUPS.map((g) => {
          const h = (m.pct![g] / 100) * H
          const seg = { g, y, h: Math.max(0, h - (h > 2 ? 2 : 0)) }
          y += h
          return seg
        }).filter((s) => s.h > 0)
      : []
    return { m, x: 60 + i * 95, segs, label: monthName(m.month).slice(0, 3) }
  }),
)
const ariaLabel = computed(() => `Share of usage by month and how it reached a project: ${(data.value?.months ?? []).map(pathMonthText).join(' ')}`)
</script>

<template>
  <section v-if="!absent" class="mb-4 border border-line rounded-md p-3" data-testid="unit-path" aria-labelledby="unit-path-heading">
    <h3 id="unit-path-heading" class="text-[11px] font-semibold tracking-wide uppercase text-carbon-2 m-0 mb-1">How usage found its project · last six months</h3>
    <p v-if="failed" class="text-[13px] text-carbon-2 m-0" role="alert">How usage found its project could not be loaded.</p>
    <p v-else-if="!data" class="text-[13px] text-carbon-2 m-0" role="status" data-testid="unit-path-loading">Loading...</p>
    <template v-else>
      <p class="text-[14px] text-carbon m-0 mb-2" data-testid="unit-path-sentence">{{ data.sentence }}</p>
      <svg v-if="!asTable" viewBox="0 0 640 150" class="w-full max-w-[640px]" role="img" :aria-label="ariaLabel" data-testid="unit-path-chart">
        <g v-for="c in cols" :key="c.m.month" :data-testid="`unit-path-col-${c.m.month}`" :data-partial="c.m.partial ? 'true' : 'false'">
          <rect v-for="s in c.segs" :key="s.g" :x="c.x" :y="s.y" :width="W" :height="s.h" :fill="COLOUR[s.g]" :stroke="c.m.partial ? '#1f1b24' : 'none'" :stroke-dasharray="c.m.partial ? '3 2' : undefined" />
          <text :x="c.x + W / 2" :y="H + 16" text-anchor="middle" font-size="11" fill="#5b5561">{{ c.label }}{{ c.m.partial ? '*' : '' }}</text>
        </g>
      </svg>
      <ul v-if="!asTable" class="list-none p-0 m-0 mt-1 flex flex-wrap gap-x-4 gap-y-1 text-[12px] text-carbon-2" data-testid="unit-path-legend">
        <li v-for="g in shown" :key="g" class="flex items-center gap-1.5"><span class="inline-block w-2.5 h-2.5" :style="{ background: COLOUR[g] }" aria-hidden="true" />{{ PATH_LABEL[g] }}</li>
      </ul>
      <table v-else class="w-full text-[13px] border-collapse" data-testid="unit-path-table">
        <caption class="sr-only">Share of the unit's usage by month and how it reached a project</caption>
        <thead>
          <tr class="text-left text-carbon-2">
            <th scope="col" class="font-medium py-1 pr-3">Month</th>
            <th v-for="g in shown" :key="g" scope="col" class="font-medium py-1 pr-3 text-right">{{ PATH_LABEL[g] }}</th>
          </tr>
        </thead>
        <tbody>
          <tr v-for="m in data.months" :key="m.month" class="border-t border-line">
            <th scope="row" class="font-normal text-left py-1 pr-3">{{ monthName(m.month) }}{{ m.partial ? ' so far' : '' }}</th>
            <td v-for="g in shown" :key="g" class="py-1 pr-3 text-right tabular-nums">{{ m.pct ? `${m.pct[g]}%` : 'no figure' }}</td>
          </tr>
        </tbody>
      </table>
      <p class="text-[12px] text-carbon-2 m-0 mt-2">Shares of this unit's usage per UTC month. No project includes its people's untagged work, which no Business Unit holds until it is tagged. * {{ monthName(data.months.at(-1)?.month ?? data.today) }} is month to date, settled days only. The daily rollup does not tell a tag made at the time from one made later by hand, so both are in the first group.</p>
      <button type="button" class="text-[12px] underline text-carbon-2 mt-1 bg-transparent border-0 p-0 cursor-pointer" :aria-pressed="asTable" data-testid="unit-path-toggle" @click="asTable = !asTable">{{ asTable ? 'Show the chart' : 'Show the months as a table' }}</button>
    </template>
  </section>
</template>
