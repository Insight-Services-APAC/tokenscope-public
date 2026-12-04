<script setup lang="ts">
import { computed, ref, watch } from 'vue'
import UiButton from '../ui/Button.vue'
import {
  BACKING_BUCKETS,
  BACKING_PAGE,
  askSummary,
  reminderSummary,
  usd0,
  type AskManagerResult,
  type BackingProject,
  type BackingUnit,
  type ReminderResult,
  type UnitBacking,
} from '#shared/ai-budget/unit-opening'

const emit = defineEmits<{ open: [unitId: string] }>()
const data = ref<UnitBacking | null>(null)
const absent = ref(false)
const failed = ref(false)
const loading = ref(true)
const offset = ref(0)
const say = ref<Record<string, string>>({})
const busy = ref<string | null>(null)

async function load(): Promise<void> {
  loading.value = true
  failed.value = false
  try {
    data.value = await $fetch<UnitBacking>('/api/v1/ai-budget/unit-backing', { query: { limit: BACKING_PAGE, offset: offset.value }, retry: false })
  } catch (e) {
    const code = (e as { statusCode?: number }).statusCode
    if (code === 404 || code === 403) absent.value = true
    else failed.value = true
  } finally {
    loading.value = false
  }
}
watch(offset, load, { immediate: true })

const COLOUR: Record<string, string> = {
  covered: 'var(--lane-claude)',
  above: '#b50848',
  'no-budget': '#d9822b',
  'no-project': '#6b6b6b',
  'not-broken-down': '#bdbdbd',
}
const widths = (u: BackingUnit) =>
  BACKING_BUCKETS.map((b) => ({ ...b, usd: u.buckets[b.key], pct: u.totalUsd > 0 ? (u.buckets[b.key] / u.totalUsd) * 100 : 0 })).filter((b) => b.usd > 0)
const maxTotal = computed(() => Math.max(1, ...(data.value?.units ?? []).map((u) => u.totalUsd)))

const askable = (u: BackingUnit): BackingProject[] => u.fix.projects.filter((p) => p.managers.length > 0)

async function press(u: BackingUnit, only?: BackingProject): Promise<void> {
  const fix = u.fix
  busy.value = u.unitId
  try {
    let text = ''
    if (fix.kind === 'reminder') {
      text = reminderSummary(await $fetch<ReminderResult>(`/api/v1/ai-budget/unit-opening/${u.unitId}/remind`, { method: 'POST', retry: false }))
    } else if (fix.kind === 'ask') {
      let asked = 0
      let noManager = true
      for (const projectId of only ? [only.id] : askable(u).map((p) => p.id)) {
        const r = await $fetch<AskManagerResult>(`/api/v1/ai-budget/unit-opening/${u.unitId}/ask-manager`, { method: 'POST', body: { projectId }, retry: false })
        asked += r.asked
        noManager = noManager && r.noManager
      }
      text = askSummary({ asked, alreadyAsked: 0, noManager })
    }
    say.value = { ...say.value, [u.unitId]: text }
  } catch {
    say.value = { ...say.value, [u.unitId]: 'That did not go through. Try again.' }
  } finally {
    busy.value = null
  }
}
</script>

<template>
  <section v-if="!absent" class="mb-5" data-testid="unit-backing" aria-label="Who stands behind the spend">
    <h2 class="text-[17px] font-semibold m-0 mb-1">Who stands behind the spend?</h2>
    <p v-if="failed" class="text-[13px] text-carbon-2" role="alert">This view could not be loaded.</p>
    <p v-else-if="loading && !data" class="text-[13px] text-carbon-2" role="status">Loading...</p>
    <template v-else-if="data">
      <p class="text-[14px] m-0 mb-3" data-testid="unit-backing-sentence">{{ data.sentence }}</p>
      <ul class="flex flex-wrap gap-x-4 gap-y-1 text-[12px] text-carbon-2 mb-3 list-none p-0" aria-label="Key">
        <li v-for="b in BACKING_BUCKETS" :key="b.key" class="inline-flex items-center gap-1.5">
          <span class="inline-block w-3 h-3 rounded-sm" :style="{ background: COLOUR[b.key] }" aria-hidden="true" />{{ b.label }}
        </li>
      </ul>
      <p v-if="data.units.length === 0" class="text-[13px] text-carbon-2" data-testid="unit-backing-empty">No spend has settled in these units yet this month.</p>
      <div v-else role="table" aria-label="Spend and the part with no budget behind it, by Business Unit" data-testid="unit-backing-table">
        <div role="row" class="sr-only md:not-sr-only md:grid gap-x-4 text-[12px] font-semibold text-carbon-2 mb-1 md:grid-cols-[minmax(0,1.3fr)_7rem_7rem_minmax(0,2fr)]" data-testid="unit-backing-head">
          <span role="columnheader">Business Unit</span>
          <span role="columnheader" class="md:text-right">Spend this month</span>
          <span role="columnheader" class="md:text-right">No budget behind it</span>
          <span role="columnheader">The largest fix</span>
        </div>
        <div role="rowgroup" class="grid gap-3">
          <div v-for="u in data.units" :key="u.unitId" role="row" class="text-[13px]" data-testid="unit-backing-row">
            <div class="grid gap-x-4 gap-y-1 mb-1 md:grid-cols-[minmax(0,1.3fr)_7rem_7rem_minmax(0,2fr)] md:items-start">
              <span role="cell"><button type="button" class="underline text-left" @click="emit('open', u.unitId)">{{ u.name }}</button></span>
              <span role="cell" class="md:text-right" data-testid="unit-backing-spend"><span class="md:hidden text-carbon-2" aria-hidden="true">Spend this month: </span>{{ usd0(u.totalUsd) }}</span>
              <span role="cell" class="md:text-right" data-testid="unit-backing-nobudget"><span class="md:hidden text-carbon-2" aria-hidden="true">No budget behind it: </span>{{ usd0(u.unbackedUsd) }}</span>
              <span role="cell" class="flex flex-wrap items-center gap-x-3 text-carbon-2" data-testid="unit-backing-fix">
                <span>{{ u.fix.line }}</span>
                <UiButton v-if="u.fix.buttonLabel && u.canAct && u.fix.kind !== 'assign' && (u.fix.kind !== 'ask' || askable(u).length > 1)" size="sm" :disabled="busy !== null" @click="press(u)">{{ u.fix.buttonLabel }}</UiButton>
                <NuxtLink v-else-if="u.fix.kind === 'assign' && u.canAct" :to="u.assignHref" class="underline">{{ u.fix.buttonLabel }}</NuxtLink>
                <span v-if="say[u.unitId]" role="status">{{ say[u.unitId] }}</span>
                <ul v-if="u.fix.kind === 'ask' && u.canAct && u.fix.projects.length > 0" class="basis-full list-none p-0 m-0 mt-1 grid gap-1" data-testid="unit-backing-projects" aria-label="Projects with no budget">
                  <li v-for="p in u.fix.projects" :key="p.id" class="flex flex-wrap items-center gap-x-3" data-testid="unit-backing-project">
                    <NuxtLink :to="`/projects/${encodeURIComponent(p.code)}`" class="underline">{{ p.name }}</NuxtLink>
                    <template v-if="p.managers.length > 0">
                      <span data-testid="unit-backing-managers">Managed by {{ p.managers.join(', ') }}</span>
                      <UiButton size="sm" :disabled="busy !== null" @click="press(u, p)">Send to them</UiButton>
                    </template>
                    <span v-else data-testid="unit-backing-no-manager">
                      No manager set.
                      <NuxtLink :to="`/projects/${encodeURIComponent(p.code)}`" class="underline">An admin can set one on the project page</NuxtLink>
                    </span>
                  </li>
                </ul>
              </span>
            </div>
            <div role="cell">
              <div class="flex h-3 rounded overflow-hidden bg-calm-2" :style="{ width: `${(u.totalUsd / maxTotal) * 100}%`, minWidth: '4px' }" role="img" :aria-label="widths(u).map((b) => `${b.label}: ${usd0(b.usd)}`).join('. ')">
                <span v-for="b in widths(u)" :key="b.key" :style="{ width: `${b.pct}%`, background: COLOUR[b.key] }" />
              </div>
            </div>
          </div>
        </div>
      </div>
      <nav v-if="data.total > data.limit" class="flex items-center gap-3 mt-3 text-[13px]" aria-label="Pages">
        <UiButton size="sm" :disabled="offset === 0 || loading" @click="offset = Math.max(0, offset - BACKING_PAGE)">Previous</UiButton>
        <span>{{ data.offset + 1 }} to {{ Math.min(data.offset + data.limit, data.total) }} of {{ data.total }}</span>
        <UiButton size="sm" :disabled="data.nextOffset === null || loading" @click="offset = data.nextOffset ?? offset">Next</UiButton>
      </nav>
    </template>
  </section>
</template>
