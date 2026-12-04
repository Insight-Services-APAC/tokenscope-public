<script setup lang="ts">
import { computed, ref } from 'vue'
import { dayWords, type AdoptionByUnit } from '#shared/admin/overview'

const props = defineProps<{ adoption: AdoptionByUnit }>()

const hasPeople = computed(() => props.adoption.units.length > 0)

// why(invariant): an organisation can have dozens of Business Units; the Overview shows the largest few and expands in place, with "No Business Unit" always kept.
const SHOWN = 10
const showAll = ref(false)
const named = computed(() => props.adoption.units.filter((u) => u.unitId !== null))
const unplaced = computed(() => props.adoption.units.filter((u) => u.unitId === null))
const hidden = computed(() => Math.max(0, named.value.length - SHOWN))
const rows = computed(() => (showAll.value || hidden.value === 0 ? props.adoption.units : [...named.value.slice(0, SHOWN), ...unplaced.value]))

const fmt = (n: number) => n.toLocaleString('en-AU')

function cell(n: number | null, people: number): string {
  if (n == null) return '-'
  if (people <= 0) return fmt(n)
  return `${fmt(n)} · ${Math.round((n / people) * 100)}%`
}

const key = (u: AdoptionByUnit['units'][number]) => u.unitId ?? 'none'
</script>

<template>
  <section class="mb-10" aria-labelledby="adoption-h" data-testid="admin-adoption">
    <h2 id="adoption-h" class="text-base font-bold text-carbon tracking-tight mb-1">Who has started using it</h2>
    <p class="text-sm text-carbon-2 mb-3" data-testid="admin-adoption-sub">
      Counts of people per Business Unit, largest first. Each column is a share of People on its own: usage a provider reports counts even for someone with no device.
      <template v-if="adoption.through">Used AI and tagged cover this month up to {{ dayWords(adoption.through) }} (UTC).</template>
      <template v-else>Used AI and tagged show once a day of this month has settled.</template>
    </p>
    <p v-if="!hasPeople" class="text-sm text-carbon-2 m-0 p-4 rounded-xl border border-calm-2" data-testid="admin-adoption-empty">
      No people yet. They appear here once the directory sync adds them.
    </p>
    <div v-else class="overflow-x-auto border border-calm-2 rounded-xl" data-testid="admin-adoption-scroll">
      <table id="admin-adoption-table" class="w-full text-sm border-collapse tabular-nums" aria-labelledby="adoption-h" data-testid="admin-adoption-table">
        <thead>
          <tr class="text-left text-[11px] text-carbon-3 border-b border-calm-2">
            <th scope="col" class="px-4 py-2 font-semibold">Business Unit</th>
            <th scope="col" class="px-4 py-2 font-semibold text-right">People</th>
            <th scope="col" class="px-4 py-2 font-semibold text-right">Connected a device</th>
            <th scope="col" class="px-4 py-2 font-semibold text-right">Used AI this month</th>
            <th scope="col" class="px-4 py-2 font-semibold text-right">Tagged to a project</th>
          </tr>
        </thead>
        <tbody class="divide-y divide-calm-2">
          <tr v-for="u in rows" :key="key(u)" :data-testid="`admin-adoption-row-${key(u)}`">
            <th scope="row" class="px-4 py-2 font-semibold text-carbon text-left" :data-testid="`admin-adoption-name-${key(u)}`">{{ u.name }}</th>
            <td class="px-4 py-2 text-right text-carbon" :data-testid="`admin-adoption-people-${key(u)}`">{{ fmt(u.people) }}</td>
            <td class="px-4 py-2 text-right text-carbon" :data-testid="`admin-adoption-device-${key(u)}`">{{ cell(u.device, u.people) }}</td>
            <td class="px-4 py-2 text-right text-carbon" :data-testid="`admin-adoption-used-${key(u)}`">{{ cell(u.usedAi, u.people) }}</td>
            <td class="px-4 py-2 text-right text-carbon" :data-testid="`admin-adoption-tagged-${key(u)}`">{{ cell(u.tagged, u.people) }}</td>
          </tr>
        </tbody>
      </table>
    </div>
    <p v-if="hasPeople && hidden > 0" class="mt-2 text-sm text-carbon-2">
      <template v-if="!showAll">Showing the {{ SHOWN }} largest of {{ fmt(named.length) }} Business Units.</template>
      <button
        type="button"
        class="ml-1 min-h-[44px] font-semibold text-brand-harmony hover:underline"
        :aria-expanded="showAll"
        aria-controls="admin-adoption-table"
        data-testid="admin-adoption-more"
        @click="showAll = !showAll"
      >
        {{ showAll ? 'Show fewer' : `Show all (${fmt(named.length)})` }}
      </button>
    </p>
  </section>
</template>
