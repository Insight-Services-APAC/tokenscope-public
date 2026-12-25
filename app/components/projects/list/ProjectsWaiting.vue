<script setup lang="ts">
import { computed, ref } from 'vue'
import type { AlertListLine } from '#shared/alerts/menus'
import { fmtUtcDay } from '../../../composables/useFormat'
import KitCard from '../../kit/KitCard.vue'
import KitDrawer from '../../kit/KitDrawer.vue'
import { kitUsd } from '../../kit/format'

const props = defineProps<{ untaggedUsd: number }>()

const SHOWN = 3
// why(perf): the same read, key and options as the alert list in the drawer, so opening it asks nothing again.
const { data: alerts, error } = useLazyFetch<{ title: string; lines: AlertListLine[] }>('/api/v1/me/alerts', {
  key: 'alert-list-my-projects',
  query: { menu: 'my-projects' },
  server: false,
  default: () => ({ title: '', lines: [] }),
})
const { data: asked } = useFetch<{ requests: { id: string; status: string; display_name: string; created_at: string }[] }>('/api/v1/me/project-requests', {
  key: 'me-project-requests',
  default: () => ({ requests: [] }),
})
// why(invariant): what somebody is waiting on me to decide comes before what I only need to know.
const DECIDE = new Set(['quota-request', 'assignment-waiting'])
const open = computed(() => (alerts.value?.lines ?? []).filter((l) => !l.clearedAt).sort((a, b) => Number(DECIDE.has(b.kind)) - Number(DECIDE.has(a.kind))))
const pending = computed(() => (asked.value?.requests ?? []).filter((r) => r.status === 'pending'))
const all = ref(false)
const nothing = computed(() => !open.value.length && !pending.value.length && !(props.untaggedUsd > 0))
</script>

<template>
  <KitCard title="Waiting" data-testid="projects-waiting">
    <ul class="space-y-2 text-[13.5px]">
      <li v-for="l in open.slice(0, SHOWN)" :key="`${l.kind}:${l.subjectKey}`" class="flex items-center justify-between gap-3 rounded-lg bg-paper px-3 py-2" :data-testid="`waiting-${l.kind}`">
        <span class="min-w-0"><b class="block text-[11px] uppercase tracking-wide text-carbon-3">{{ l.label }}</b>{{ l.line }}</span>
        <NuxtLink v-if="l.href" :to="l.href" class="shrink-0 rounded-lg border border-rule bg-white px-3 py-1.5 font-semibold text-brand-harmony hover:bg-brand-harmony-sheer">Review</NuxtLink>
      </li>
      <li v-for="r in pending" :key="r.id" class="flex items-center justify-between gap-3 rounded-lg bg-paper px-3 py-2" data-testid="waiting-project-request">
        <span class="min-w-0"><b class="block truncate">{{ r.display_name }}</b>I asked for this project on {{ fmtUtcDay(r.created_at.slice(0, 10)) }}</span>
        <span class="shrink-0 rounded-full bg-pill-heading-bg px-2.5 py-0.5 font-semibold text-pill-heading-ink">Waiting</span>
      </li>
      <li v-if="untaggedUsd > 0" class="flex items-center justify-between gap-3 rounded-lg bg-paper px-3 py-2">
        <span>{{ kitUsd(untaggedUsd) }} of mine has no project</span>
        <NuxtLink to="/usage" class="shrink-0 rounded-lg border border-rule bg-white px-3 py-1.5 font-semibold text-brand-harmony hover:bg-brand-harmony-sheer" data-testid="projects-untagged-pullthrough">Sort it</NuxtLink>
      </li>
    </ul>
    <p v-if="error" class="text-[13px] text-carbon-3" data-testid="projects-waiting-error">Could not load what is waiting.</p>
    <p v-else-if="nothing" class="text-[13px] text-carbon-3" data-testid="projects-waiting-none">Nothing is waiting for me or on me.</p>
    <button v-if="alerts.lines.length" type="button" class="mt-auto self-start pt-2 text-[13px] font-semibold text-brand-harmony" data-testid="projects-alerts-open" @click="all = true">
      All alerts<template v-if="open.length > SHOWN"> ({{ open.length }})</template>
    </button>
    <KitDrawer :open="all" title="Alerts" @close="all = false">
      <AlertsAlertList menu="my-projects" />
    </KitDrawer>
  </KitCard>
</template>
