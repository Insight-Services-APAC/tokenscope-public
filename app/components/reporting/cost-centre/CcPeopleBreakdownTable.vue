<script setup lang="ts">
import { computed } from 'vue'
import BrokenDownBar from '../../usage/BrokenDownBar.vue'
import { fmtPct, fmtUsd } from '../../../composables/useFormat'
import { BU_LABEL, BU_LABEL_PLURAL } from '#shared/reports/vocabulary'
import {
  UNIT_PEOPLE_PART_COLOUR,
  UNIT_PEOPLE_PART_KEYS,
  UNIT_PEOPLE_PART_LABEL,
  assignUnitPeopleHref,
  noAmountNote,
  signedInOf,
  sumUnitPeople,
  taggedByPeopleShare,
  unclaimedUsd,
  unitPeopleParts,
  type UnitPeopleUsage,
} from '#shared/reports/unit-people'
import type { CostCentreCard } from './cost-centre-view-types'

const props = defineProps<{
  cards: CostCentreCard[]
  periodLabel: string
}>()
const emit = defineEmits<{ select: [ccId: string] }>()

const UNCLAIMED_LINES = 3

const HATCH = 'repeating-linear-gradient(135deg, var(--calm-2) 0 6px, var(--calm) 6px 12px)'
const legend = UNIT_PEOPLE_PART_KEYS.map((key) => ({
  key,
  label: UNIT_PEOPLE_PART_LABEL[key],
  background: UNIT_PEOPLE_PART_COLOUR[key] === 'hatch' ? HATCH : UNIT_PEOPLE_PART_COLOUR[key],
}))

interface Row {
  id: string
  code: string
  name: string
  region: string
  people: UnitPeopleUsage
  noAmount: string | null
}

const rows = computed<Row[]>(() =>
  props.cards
    .filter((c): c is CostCentreCard & { peopleUsage: UnitPeopleUsage } => c.peopleUsage != null)
    .map((c) => ({
      id: c.id,
      code: c.code,
      name: c.displayName,
      region: c.regionCode.toUpperCase(),
      people: c.peopleUsage,
      noAmount: noAmountNote(c.peopleUsage),
    }))
    .sort((a, b) => b.people.totalUsd - a.people.totalUsd),
)

const all = computed(() => sumUnitPeople(rows.value.map((r) => r.people)))
const share = computed(() => taggedByPeopleShare(all.value))

const unclaimed = computed(() =>
  rows.value
    .map((r) => ({ id: r.id, code: r.code, name: r.name, usd: unclaimedUsd(r.people), canAssign: r.people.canAssign }))
    .filter((r) => r.usd > 0)
    .sort((a, b) => b.usd - a.usd),
)
const unclaimedShown = computed(() => unclaimed.value.slice(0, UNCLAIMED_LINES))
const unclaimedMore = computed(() => unclaimed.value.length - unclaimedShown.value.length)
</script>

<template>
  <section
    v-if="rows.length"
    class="bg-white rounded-xl border border-calm-2/80 shadow-[0_1px_2px_rgba(62,51,45,0.03)] overflow-hidden"
    data-testid="cc-people-breakdown"
  >
    <header class="px-4 sm:px-5 py-4 border-b border-calm-1">
      <h3 class="text-sm font-semibold text-carbon-1">Every dollar counted, and how it was broken down</h3>
      <p class="text-[11px] text-carbon-3 mt-0.5" data-testid="cc-people-breakdown-what">
        The usage of the people who sit in each {{ BU_LABEL }} now, wherever it counts. Not the burn in
        the tracker below, which is usage on the projects a {{ BU_LABEL }} leads. The two are never added.
      </p>
      <p v-if="share != null" class="mt-2 text-[13px] text-carbon-1" data-testid="cc-people-tagged-headline">
        <span class="text-[18px] font-bold tabular-nums text-carbon">{{ fmtPct(share) }}</span>
        tagged by the people who did the work.
        <span class="text-[11px] text-carbon-3">
          Counts what people tagged themselves and what their own default placed. Usage a manager
          assigned is not counted as tagged.
        </span>
      </p>
      <p v-else class="mt-2 text-[12px] text-carbon-3" data-testid="cc-people-tagged-headline-none">
        No usage with a dollar amount from these people in this period, so there is no share to show.
      </p>
    </header>

    <div class="relative overflow-x-auto">
      <table class="w-full text-[13px]">
        <caption class="sr-only">
          {{ BU_LABEL_PLURAL }}: the usage of each one's people in {{ periodLabel }}, how it was broken down, and
          how many of the people with usage have signed in
        </caption>
        <thead>
          <tr class="text-left text-[10px] font-bold uppercase tracking-[1px] text-carbon-3">
            <th scope="col" class="px-4 sm:px-5 py-2.5 font-bold">{{ BU_LABEL }}</th>
            <th scope="col" class="px-3 py-2.5 text-right font-bold whitespace-nowrap">{{ periodLabel }}</th>
            <th scope="col" class="px-3 py-2.5 font-bold min-w-[180px] w-[40%]">Broken down by</th>
            <th scope="col" class="px-4 sm:px-5 py-2.5 text-right font-bold whitespace-nowrap">People signed in</th>
          </tr>
        </thead>
        <tbody class="divide-y divide-calm-1">
          <tr v-for="r in rows" :key="r.id" :data-testid="`cc-people-row-${r.code}`">
            <th scope="row" class="px-4 sm:px-5 py-3 text-left font-normal align-top">
              <button
                type="button"
                class="text-left text-[14px] font-semibold text-carbon hover:text-brand-harmony focus-visible:text-brand-harmony transition-colors"
                :data-testid="`cc-people-open-${r.code}`"
                @click="emit('select', r.id)"
              >{{ r.name }}</button>
              <div class="text-[11px] uppercase tracking-[0.6px] text-carbon-3">{{ r.region }}</div>
            </th>
            <td class="px-3 py-3 text-right tabular-nums font-semibold text-carbon align-top">
              {{ fmtUsd(r.people.totalUsd) }}
            </td>
            <td class="px-3 py-3 align-top">
              <BrokenDownBar
                v-if="r.people.totalUsd > 0"
                class="mt-1"
                :segments="unitPeopleParts(r.people)"
                :total="r.people.totalUsd"
                :label="`${r.name}, ${periodLabel}: how the usage of its people was broken down`"
                :legend="false"
              />
              <span
                v-else-if="!r.noAmount"
                class="text-[12px] text-carbon-3"
                :data-testid="`cc-people-no-usage-${r.code}`"
              >No usage in this period</span>
              <span
                v-if="r.noAmount"
                class="block text-[11px] text-carbon-3"
                :class="r.people.totalUsd > 0 ? 'mt-1' : ''"
                :data-testid="`cc-people-no-amount-${r.code}`"
              >{{ r.noAmount }}</span>
            </td>
            <td
              class="px-4 sm:px-5 py-3 text-right tabular-nums text-carbon-1 align-top whitespace-nowrap"
              :data-testid="`cc-people-signed-in-${r.code}`"
            >
              <template v-if="r.people.peopleWithUsage > 0">
                {{ signedInOf(r.people) }}
                <span class="sr-only">people with usage have signed in</span>
              </template>
              <span v-else class="text-carbon-3">Nobody with usage</span>
            </td>
          </tr>
        </tbody>
      </table>
    </div>

    <footer class="px-4 sm:px-5 py-3 border-t border-calm-1 space-y-2">
      <ul
        class="flex flex-wrap gap-x-4 gap-y-1 text-[12px] text-carbon-2"
        aria-label="How usage was broken down"
        data-testid="cc-people-legend"
      >
        <li v-for="l in legend" :key="l.key" class="inline-flex items-center gap-1.5" :data-legend="l.key">
          <span class="inline-block h-[10px] w-[10px] rounded-[3px]" :style="{ background: l.background }" aria-hidden="true" />
          {{ l.label }}
        </li>
      </ul>
      <p
        v-for="u in unclaimedShown"
        :key="u.id"
        class="text-[12px] text-carbon-2"
        :data-testid="`cc-people-unclaimed-${u.code}`"
      >
        {{ u.name }}: <span class="font-semibold tabular-nums">{{ fmtUsd(u.usd) }}</span> nobody has claimed.
        <NuxtLink
          v-if="u.canAssign"
          :to="assignUnitPeopleHref(u.id)"
          class="font-semibold text-brand-harmony hover:underline"
          :data-testid="`cc-people-assign-${u.code}`"
        >Put {{ u.name }} people on a budget</NuxtLink>
      </p>
      <p v-if="unclaimedMore > 0" class="text-[11px] text-carbon-3" data-testid="cc-people-unclaimed-more">
        {{ unclaimedMore }} more {{ unclaimedMore === 1 ? `${BU_LABEL} has` : `${BU_LABEL_PLURAL} have` }} usage nobody
        has claimed. Open one to see it.
      </p>
    </footer>
  </section>
</template>
