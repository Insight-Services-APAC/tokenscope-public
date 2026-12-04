<script setup lang="ts">
import { computed, onMounted, ref } from 'vue'
import UiButton from '../ui/Button.vue'
import { useAdminAccess } from '../../composables/useAdminAccess'
import { apiErrorDetail } from '../../composables/useApiError'
import { usePlacementRead } from '../../composables/usePlacementRead'
import { fmtTimeAgo } from '../../composables/useFormat'
import { BU_LABEL } from '#shared/reports/vocabulary'
import {
  PLACEMENT_PRECEDENCE,
  PLACEMENT_PRECEDENCE_FALLBACK,
  placementClocksWords,
  type PlacementFreshness,
} from '#shared/placement/precedence'

const emit = defineEmits<{ read: [] }>()
const { isPlatform } = useAdminAccess()

const fresh = ref<PlacementFreshness | null>(null)
const starting = ref(false)
const startError = ref<string | null>(null)
const loadError = ref<string | null>(null)

async function load() {
  if (!isPlatform.value) return
  try {
    const res = await $fetch<PlacementFreshness | null>('/api/v1/admin/placement-check/freshness')
    fresh.value = res && typeof res.stale === 'boolean' ? res : null
    loadError.value = null
  } catch (e: unknown) {
    loadError.value = apiErrorDetail(e, 'Could not check when the directory was last read.')
  }
}
onMounted(load)
defineExpose({ refresh: load })

const read = usePlacementRead({
  refresh: load,
  remaining: () => fresh.value?.remaining ?? 0,
})

async function readNow() {
  startError.value = null
  const f = fresh.value
  const startNew = f == null || f.startedAt == null || f.staleReason === 'cycle-old' || f.staleReason === 'no-check'
  if (startNew) {
    starting.value = true
    try {
      await $fetch('/api/v1/admin/placement-check/cycle', { method: 'POST' })
      await load()
    } catch (e: unknown) {
      startError.value = apiErrorDetail(e, 'Could not start a directory read.')
      return
    } finally {
      starting.value = false
    }
  }
  await read.runPass(false)
  await load()
  emit('read')
}
const clocksLine = computed(() => {
  const f = fresh.value
  return f ? placementClocksWords({ startedAt: f.startedAt, lastRunAt: f.lastRunAt ?? null, cadence: f.readCadence ?? null, now: f.now }, fmtTimeAgo) : null
})
const failedWords = computed(() => {
  const n = fresh.value?.failed ?? 0
  return n > 0 ? `${n} ${n === 1 ? 'person' : 'people'} could not be read in this check.` : null
})
// why(invariant): the sentences are joined here, because Vue drops the leading space of a text node inside a v-if template
const clocksWithFailed = computed(() => [clocksLine.value, failedWords.value].filter(Boolean).join(' '))
const clocksWithRoster = computed(() => {
  const f = fresh.value
  const roster = f?.rosterReadAt ? `The company directory itself was last read ${fmtTimeAgo(f.rosterReadAt, f.now)}.` : null
  return [clocksWithFailed.value, roster].filter(Boolean).join(' ')
})
const busy = (): boolean => starting.value || read.busy.value !== null
</script>

<template>
  <section class="mb-6 max-w-3xl" data-testid="placement-intro">
    <div
      v-if="isPlatform && (fresh?.stale || loadError)"
      class="mb-4 flex flex-wrap items-center gap-3 rounded-lg border border-brand-hunger/40 bg-brand-hunger/5 px-4 py-3 text-sm text-carbon"
      role="status"
      data-testid="placement-stale"
    >
      <p class="flex-1 min-w-[240px]">
        <template v-if="fresh?.stale">
          <template v-if="!fresh.startedAt">No placement check has run yet, so placement rests on no evidence.</template>
          <template v-else-if="fresh.staleReason === 'worker-quiet'">The placement check has not run for more than 2 days.</template>
          <template v-else>The full directory check is overdue: a {{ fresh.readCadence === 'week' ? 'weekly' : fresh.readCadence === 'month' ? 'monthly' : '' }} check should have started in the last {{ Math.round(fresh.staleAfterHours / 24) }} days.</template>
          <template v-if="fresh.staleReason"> The Decisions, Rules and Check tabs all rest on that check.</template>
          <span class="block mt-1 text-carbon-3" data-testid="placement-clocks">{{ clocksWithRoster }}</span>
        </template>
        <template v-if="loadError"> {{ loadError }} Placement may rest on an old directory read.</template>
      </p>
      <UiButton kind="primary" size="sm" :disabled="busy()" data-testid="placement-stale-read" @click="readNow">
        {{ starting || read.busy.value ? 'Reading…' : fresh?.staleReason === 'worker-quiet' ? 'Run the check now' : 'Read now' }}
      </UiButton>
    </div>
    <p v-if="isPlatform && fresh && fresh.topSet === false" class="mb-4 text-[12px] text-carbon-3" data-testid="placement-no-top">The placement check does not run until the top of the organisation is set, so there is no check to be late.</p>
    <p v-if="isPlatform && (startError || read.error.value)" class="mb-4 text-xs text-rag-red" role="alert" data-testid="placement-stale-error">
      {{ startError ?? read.error.value }}
    </p>

    <p v-if="isPlatform && clocksLine && !fresh?.stale && fresh?.topSet !== false" class="mb-4 text-[12px] text-carbon-3" data-testid="placement-clocks">{{ clocksWithFailed }}</p>
    <h2 class="text-sm font-bold text-carbon">Each person's {{ BU_LABEL }} comes from the first of these that applies</h2>
    <ol class="mt-2 list-decimal pl-5 text-sm text-carbon-2 leading-relaxed space-y-0.5" data-testid="placement-precedence">
      <li v-for="p in PLACEMENT_PRECEDENCE" :key="p.step" :data-testid="`placement-precedence-${p.step}`">{{ p.text }}</li>
    </ol>
    <p class="mt-2 text-[12px] text-carbon-3 leading-relaxed" data-testid="placement-precedence-fallback">{{ PLACEMENT_PRECEDENCE_FALLBACK }}</p>
  </section>
</template>
