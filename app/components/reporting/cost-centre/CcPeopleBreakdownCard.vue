<script setup lang="ts">
import { computed } from 'vue'
import BrokenDownBar from '../../usage/BrokenDownBar.vue'
import InfoDot from '../../ui/InfoDot.vue'
import { fmtPct, fmtUsd } from '../../../composables/useFormat'
import { BU_LABEL_LOWER } from '#shared/reports/vocabulary'
import {
  assignUnitPeopleHref,
  noAmountNote,
  signedInOf,
  taggedByPeopleShare,
  unclaimedUsd,
  unitPeopleParts,
  type UnitPeopleUsage,
} from '#shared/reports/unit-people'

const props = defineProps<{
  unit: { id: string; displayName: string }
  people: UnitPeopleUsage
  periodLabel: string
}>()

const share = computed(() => taggedByPeopleShare(props.people))
const unclaimed = computed(() => unclaimedUsd(props.people))
const noAmount = computed(() => noAmountNote(props.people))
const hasPeople = computed(() => props.people.peopleWithUsage > 0)
const nobodySignedIn = computed(() => hasPeople.value && props.people.peopleSignedIn === 0)
</script>

<template>
  <section
    class="bg-white rounded-xl border border-calm-2/80 shadow-[0_1px_2px_rgba(62,51,45,0.03)] p-4 sm:p-5"
    data-testid="cc-people-breakdown-card"
  >
    <div class="flex items-baseline gap-2">
      <h3 class="text-sm font-semibold text-carbon-1">{{ unit.displayName }} people: how their usage was broken down</h3>
      <InfoDot :label="`About the usage of ${unit.displayName} people`">
        <span data-testid="cc-people-card-what">
          The usage of the people who sit in this {{ BU_LABEL_LOWER }} now, wherever it counts, including on
          another {{ BU_LABEL_LOWER }}'s projects. It is not the burn above, which is usage on the projects
          this {{ BU_LABEL_LOWER }} leads, and the two are never added.
        </span>
      </InfoDot>
    </div>

    <p v-if="!hasPeople" class="mt-3 text-[13px] text-carbon-3" data-testid="cc-people-card-no-usage">
      No usage from {{ unit.displayName }} people in this period.
    </p>

    <template v-else>
      <dl class="mt-3 flex flex-wrap gap-x-8 gap-y-3">
        <div>
          <dt class="text-[10.5px] font-bold uppercase tracking-[1.1px] text-carbon-3">{{ periodLabel }}</dt>
          <dd class="text-[22px] font-extrabold tabular-nums text-carbon leading-tight" data-testid="cc-people-card-total">
            {{ fmtUsd(people.totalUsd) }}
          </dd>
        </div>
        <div v-if="share != null">
          <dt class="text-[10.5px] font-bold uppercase tracking-[1.1px] text-carbon-3">
            Tagged by the people who did the work
          </dt>
          <dd class="text-[22px] font-extrabold tabular-nums text-carbon leading-tight" data-testid="cc-people-card-tagged">
            {{ fmtPct(share) }}
          </dd>
        </div>
        <div>
          <dt class="text-[10.5px] font-bold uppercase tracking-[1.1px] text-carbon-3">People signed in</dt>
          <dd class="text-[22px] font-extrabold tabular-nums text-carbon leading-tight" data-testid="cc-people-card-signed-in">
            {{ signedInOf(people) }}
            <span class="sr-only">people with usage have signed in</span>
          </dd>
        </div>
      </dl>

      <BrokenDownBar
        v-if="people.totalUsd > 0"
        class="mt-4"
        :segments="unitPeopleParts(people)"
        :total="people.totalUsd"
        :label="`${unit.displayName}, ${periodLabel}: how the usage of its people was broken down`"
      />

      <div class="mt-3 space-y-1 text-[12px] text-carbon-2">
        <p v-if="share != null" class="text-[11px] text-carbon-3" data-testid="cc-people-card-tagged-rule">
          Tagged counts what people tagged themselves and what their own default placed. Usage a manager
          assigned is not counted as tagged.
        </p>
        <p v-if="noAmount" data-testid="cc-people-card-no-amount">{{ noAmount }}.</p>
        <p v-if="nobodySignedIn" data-testid="cc-people-card-nobody-signed-in">
          None of the people with usage here have signed in yet.
        </p>
        <p v-if="unclaimed > 0" data-testid="cc-people-card-unclaimed">
          {{ unit.displayName }}: <span class="font-semibold tabular-nums">{{ fmtUsd(unclaimed) }}</span> nobody has
          claimed.
          <NuxtLink
            v-if="people.canAssign"
            :to="assignUnitPeopleHref(unit.id)"
            class="font-semibold text-brand-harmony hover:underline"
            data-testid="cc-people-card-assign"
          >Put {{ unit.displayName }} people on a budget</NuxtLink>
        </p>
        <p
          v-else-if="people.totalUsd > 0"
          class="text-carbon-3"
          data-testid="cc-people-card-all-broken-down"
        >All of this usage has been broken down.</p>
      </div>
    </template>
  </section>
</template>
