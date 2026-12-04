<script setup lang="ts">
import { computed, nextTick, ref, watch } from 'vue'
import ExportCsvButton from '../ExportCsvButton.vue'
import DrillName from '../DrillName.vue'
import {
  teammateDrillTarget,
  NO_DRILL_GRANTS,
  type DrillFrame,
  type DrillGrants,
} from '../drill-contract'
import { fmtUsd, fmtPct } from '../../../composables/useFormat'
import { showMoreLabel } from '../../../utils/people-paging'
import type { OverSoftCap, OverSoftCapGroup, OverSoftCapRow, PeoplePageMeta } from '#shared/reports/types'
import type { PagedPeopleOf } from '../../../composables/usePagedPeople'
import { BU_LABEL_LOWER } from '#shared/reports/vocabulary'

const props = withDefaults(
  defineProps<{
    data: OverSoftCap
    exportParams?: Record<string, string | number | boolean | null | undefined>
    exportFilename?: string
    drillGrants?: DrillGrants
    drillFrame?: DrillFrame
    paged?: Record<OverSoftCapGroup, PagedPeopleOf<OverSoftCapRow>>
  }>(),
  {
    exportParams: undefined,
    exportFilename: undefined,
    drillGrants: () => NO_DRILL_GRANTS,
    drillFrame: () => ({ src: null }),
    paged: undefined,
  },
)

function targetFor(r: OverSoftCapRow) {
  return teammateDrillTarget(
    props.drillGrants,
    { id: r.teammateId, isActive: r.isActive, isProvisional: r.isProvisional },
    props.drillFrame,
  )
}

const d = computed(() => props.data)

const overUsd = computed(() => d.value.overUsd)
const overCount = computed(() => d.value.overCount)
const anyOver = computed(() => overCount.value > 0)

const barPct = (r: OverSoftCapRow): string =>
  d.value.maxUnallocatedUsd > 0
    ? `${(Math.min(1, r.unallocatedUsd / d.value.maxUnallocatedUsd) * 100).toFixed(1)}%`
    : '0%'

const people = (n: number): string => `${n.toLocaleString('en-US')} ${n === 1 ? 'person' : 'people'}`

function rowsOf(g: OverSoftCapGroup): OverSoftCapRow[] {
  return props.paged?.[g].rows.value ?? d.value.over.filter((r) => r.group === g)
}
function metaOf(g: OverSoftCapGroup): PeoplePageMeta {
  return props.paged?.[g].meta.value ?? d.value.groups[g]
}
function appliedOf(g: OverSoftCapGroup): string {
  return props.paged?.[g].appliedQ.value ?? ''
}

interface GroupSpec {
  key: OverSoftCapGroup
  title: string
  where: string
  sub: string
  pill: string
  rows: OverSoftCapRow[]
  meta: PeoplePageMeta
  searched: boolean
  stale: boolean
  more: { count: number; usd: number } | null
  canLoadMore: boolean
  moreLabel: string
  loadingMore: boolean
  failed: boolean
  reloaded: boolean
  accent: string
}
const SPECS = [
  {
    key: 'on-projects' as const,
    title: 'On projects',
    where: 'on projects',
    sub: 'a budget exists to put this on',
    pill: 'nudge them',
    accent: 'var(--rag-amber)',
  },
  {
    key: 'on-no-project' as const,
    title: 'On no project',
    where: 'on no project',
    sub: 'no budget to put this on',
    pill: 'allocate to projects',
    accent: 'var(--brand-vision)',
  },
]
const groups = computed<GroupSpec[]>(() =>
  SPECS.map((spec) => {
    const rows = rowsOf(spec.key)
    const meta = metaOf(spec.key)
    const searched = appliedOf(spec.key) !== ''
    const paged = props.paged?.[spec.key]
    const stale = paged?.searchPending.value ?? false
    const remaining = meta.total - rows.length
    return {
      ...spec,
      rows,
      meta,
      searched,
      stale,
      more: !searched && meta.restUsd != null && remaining > 0 ? { count: remaining, usd: meta.restUsd } : null,
      canLoadMore: !!paged && !!meta.nextCursor && !stale,
      moreLabel: showMoreLabel((searched ? meta.matched : meta.total) - rows.length),
      loadingMore: paged?.loadingMore.value ?? false,
      failed: !!paged?.error.value,
      reloaded: paged?.reloaded.value ?? false,
    }
  })
    .filter((g) => g.meta.total > 0),
)

const FIRST_PAGE = 25
const searchText = computed(() => props.paged?.['on-projects'].search.value ?? '')
const showSearch = computed(
  () => !!props.paged && (SPECS.some((g) => metaOf(g.key).total > FIRST_PAGE) || searchText.value.trim() !== ''),
)
function setSearch(q: string): void {
  for (const g of SPECS) props.paged?.[g.key].setSearch(q)
}

const announcement = ref('')
watch(
  () => [searchText.value, appliedOf('on-projects'), appliedOf('on-no-project')] as const,
  () => {
    announcement.value = ''
  },
)
const listEls = ref<Record<string, HTMLElement | null>>({})
async function loadMore(g: GroupSpec): Promise<void> {
  const paged = props.paged?.[g.key]
  if (!paged || !g.canLoadMore || g.loadingMore) return
  const before = rowsOf(g.key).length
  await paged.loadMore()
  await nextTick()
  const after = rowsOf(g.key).length
  if (after <= before) return
  const n = after - before
  announcement.value = ''
  await nextTick()
  announcement.value = `${n.toLocaleString('en-US')} more ${n === 1 ? 'person' : 'people'} ${g.where} shown`
  const first = listEls.value[g.key]?.querySelectorAll<HTMLElement>('[data-testid="cc-osc-row"]')[before]
  first?.focus()
}
function retry(g: GroupSpec): void {
  props.paged?.[g.key].retry()
}

const showExport = computed(() => Boolean(props.exportParams && props.exportFilename))
</script>

<template>
  <section
    class="bg-white rounded-xl border border-calm-2/80 shadow-[0_1px_2px_rgba(62,51,45,0.03)] p-5"
    data-testid="cc-over-soft-cap"
  >
    <div class="text-sm font-semibold text-carbon-1">Unallocated spend over the base allowance</div>
    <p class="text-[12px] text-carbon-2 mt-0.5">Soft: it alerts, it never blocks. Past the allowance, spend should be on a budget</p>

    <template v-if="anyOver">
      <div class="flex items-baseline gap-3.5 flex-wrap mt-3" data-testid="cc-osc-headline">
        <span class="text-[34px] leading-none font-extrabold tracking-[-0.03em] tabular-nums text-carbon">
          {{ fmtUsd(overUsd, { whole: true }) }}
        </span>
        <span class="text-[13px] text-carbon-2">
          across <b>{{ overCount.toLocaleString('en-US') }}</b>
          {{ overCount === 1 ? 'person' : 'people' }} over the
          {{ fmtUsd(d.softCapUsd, { whole: true }) }} base allowance
        </span>
      </div>

      <p class="text-[11px] text-carbon-3 mt-1.5" data-testid="cc-osc-denominator">
        The base allowance is the same for every teammate and set by an admin. Measured over
        <span class="font-semibold">{{ people(d.rosterCount) }} placed in this {{ BU_LABEL_LOWER }}</span>,
        whose own spend this period totals
        <span class="font-semibold tabular-nums">{{ fmtUsd(d.rosterUsd) }}</span> — not the burn
        above.
      </p>

      <div v-if="showSearch" class="mt-4 flex flex-wrap items-end gap-2" data-testid="cc-osc-search">
        <label class="flex flex-col gap-1 text-[11px] text-carbon-2">
          <span>Find a person</span>
          <input
            type="search"
            class="h-8 w-64 max-w-full rounded-md border border-carbon-3 px-2 text-[12px] text-carbon-1 focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-1"
            :value="searchText"
            autocomplete="off"
            data-testid="cc-osc-search-input"
            @input="setSearch(($event.target as HTMLInputElement).value)"
          >
        </label>
        <button
          v-if="searchText.trim() !== ''"
          type="button"
          class="h-8 px-2 text-[12px] text-carbon-2 underline"
          data-testid="cc-osc-search-clear"
          @click="setSearch('')"
        >Clear search</button>
      </div>
      <p class="sr-only" aria-live="polite" data-testid="cc-osc-announce">{{ announcement }}</p>

      <div
        v-for="g in groups"
        :key="g.key"
        class="mt-5"
        :data-testid="`cc-osc-group-${g.key}`"
      >
        <div
          class="flex items-baseline gap-2.5 flex-wrap pl-2.5 border-l-[3px]"
          :style="{ borderColor: g.accent }"
        >
          <b class="text-[13.5px] text-carbon-1">{{ g.title }}</b>
          <span
            v-if="!(g.searched && !g.stale && g.meta.matched === 0)"
            class="text-[11px] text-carbon-3"
            :data-testid="`cc-osc-heading-${g.key}`"
          >
            <template v-if="g.stale && !g.failed">Finding people…</template>
            <template v-else-if="g.searched">
              {{ g.meta.matched.toLocaleString('en-US') }} of {{ people(g.meta.total) }} match
            </template>
            <template v-else>
              {{ people(g.meta.total) }} · {{ fmtUsd(g.meta.totalUsd) }} · {{ g.sub }}
            </template>
          </span>
          <span
            class="ml-auto text-[10.5px] font-semibold rounded-full px-2 py-0.5"
            :style="{ color: g.accent, background: `color-mix(in srgb, ${g.accent} 14%, transparent)` }"
            :data-testid="`cc-osc-pill-${g.key}`"
          >{{ g.pill }}</span>
        </div>

        <p
          v-if="g.searched && !g.stale && g.meta.matched === 0"
          class="mt-2 text-[12px] text-carbon-3"
          :data-testid="`cc-osc-nomatch-${g.key}`"
        >No people match</p>
        <ul
          :ref="(el) => (listEls[g.key] = el as HTMLElement | null)"
          class="relative mt-2 space-y-1.5 overflow-x-auto"
          :aria-busy="g.loadingMore || g.stale ? 'true' : 'false'"
        >
          <li
            v-for="r in g.rows"
            :key="r.teammateId"
            tabindex="-1"
            class="flex items-center gap-3 text-[12px] focus-visible:outline focus-visible:outline-2"
            data-testid="cc-osc-row"
          >
            <span class="shrink-0 w-[170px] truncate font-medium">
            <DrillName :target="targetFor(r)" :label="r.teammate" />
          </span>
            <span class="flex-1 min-w-[40px] h-2 rounded-full bg-calm-2/70 overflow-hidden">
              <i class="block h-full rounded-full" :style="{ width: barPct(r), background: g.accent }" />
            </span>
            <span class="shrink-0 w-[92px] text-right tabular-nums font-semibold text-carbon">
              {{ fmtUsd(r.unallocatedUsd) }}
            </span>
            <span class="shrink-0 w-[70px] text-right text-carbon-2 tabular-nums">
              <template v-if="r.capMultiple != null"><b>{{ r.capMultiple.toFixed(1) }}×</b> cap</template>
              <template v-else>—</template>
            </span>
            <span class="shrink-0 w-[150px] text-carbon-3">
              <template v-if="r.projects > 0">
                {{ fmtPct(r.taggedRate) }} tagged · {{ r.projects }}
                {{ r.projects === 1 ? 'project' : 'projects' }}
              </template>
              <template v-else>on no project</template>
            </span>
          </li>
          <li
            v-if="g.more"
            class="flex items-center gap-3 text-[12px] text-carbon-3"
            :data-testid="`cc-osc-more-row-${g.key}`"
          >
            <span class="shrink-0 w-[170px]">{{ g.more.count.toLocaleString('en-US') }} more {{ g.more.count === 1 ? 'person' : 'people' }}</span>
            <span class="flex-1 min-w-[40px]" />
            <span class="shrink-0 w-[92px] text-right tabular-nums">{{ fmtUsd(g.more.usd) }}</span>
            <span class="shrink-0 w-[70px]" />
            <span class="shrink-0 w-[150px]" />
          </li>
        </ul>
        <div v-if="g.failed" class="mt-2 text-[12px] text-carbon-2" :data-testid="`cc-osc-error-${g.key}`">
          {{ g.stale ? 'The search could not be run; the people shown are from before it.' : 'More people could not be loaded.' }}
          <button type="button" class="underline" @click="retry(g)">Try again</button>
        </div>
        <p
          v-if="g.reloaded"
          role="status"
          class="mt-2 text-[12px] text-carbon-2"
          :data-testid="`cc-osc-reloaded-${g.key}`"
        >The figures changed while you were reading, so this list was loaded again from the top.</p>
        <button
          v-if="g.canLoadMore"
          type="button"
          class="mt-2 text-[12px] font-semibold text-carbon-1 underline"
          :aria-disabled="g.loadingMore ? 'true' : 'false'"
          :data-testid="`cc-osc-more-${g.key}`"
          @click="loadMore(g)"
        >{{ g.loadingMore ? 'Loading…' : g.moreLabel }}</button>
      </div>

      <p class="text-[11px] text-carbon-3 mt-4" data-testid="cc-osc-within">
        Within allowance: <b>{{ fmtUsd(d.withinAllowance.unallocatedUsd) }}</b> across
        {{ people(d.withinAllowance.teammates) }}, not shown.
        {{ d.withinAllowance.fullyAllocated }} fully allocated.
      </p>
    </template>

    <div
      v-else
      class="mt-3 flex flex-wrap items-baseline gap-x-5 gap-y-1 text-[13px]"
      style="font-variant-numeric: tabular-nums"
      data-testid="cc-osc-all-within"
    >
      <span class="font-semibold text-rag-green">✓ All within allowance</span>
      <span class="text-carbon-3">{{ people(d.rosterCount) }} · cap
        {{ fmtUsd(d.softCapUsd, { whole: true }) }}</span>
      <span v-if="d.withinAllowance.unallocatedUsd > 0" class="text-carbon-2">
        <b class="text-carbon-1">{{ fmtUsd(d.withinAllowance.unallocatedUsd) }}</b> unallocated
      </span>
    </div>

    <div v-if="showExport" class="flex justify-end mt-3">
      <ExportCsvButton
        endpoint="/api/v1/reports/export"
        :params="exportParams!"
        :filename="exportFilename!"
      />
    </div>
  </section>
</template>
