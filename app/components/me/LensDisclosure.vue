<script setup lang="ts">
import { computed, ref } from 'vue'
import InfoDot from '../ui/InfoDot.vue'
import { CLAUDE_FAMILY_TOOLS } from '#shared/usage/surface'
import { BILL_PROVIDERS, billProviderOfRow } from '#shared/usage/provider-capabilities'
import { chargeText } from '../reporting/charge-text'

export interface DeclaredPersonal {
  tool: string
  label: string
  subscription_type: string
  monthly_cost_usd: string
  declared_at: string
  usage_mtd_usd: string
}

export interface ToolGap {
  tool: string
  label: string
  attributed_usage_usd: string
  provider_reported_usd: string
  state: 'declared' | 'material_gap' | 'provider_record_missing' | 'nothing_to_disclose'
  has_open_review: boolean
}

export interface BillingState {
  tool: string
  label: string
  state: 'declared-personal' | 'exempt' | 'charged'
  usd: string | null
  charge_incomplete?: true
  subscription_type: string | null
}

export interface LensDisclosureData {
  attributed_usage_usd: string
  provider_reported_usd: string
  chargeable_usd: string | null
  charge_incomplete?: true
  declared_personal: DeclaredPersonal[]
  declared_personal_usage_usd: string
  tool_gaps: ToolGap[]
  cost_centre?: string | null
  billing_states?: BillingState[]
}

const props = withDefaults(
  defineProps<{
    disclosure: LensDisclosureData | null | undefined
    variant?: 'dot' | 'line'
  }>(),
  { variant: 'dot' },
)

const d = computed(() => props.disclosure ?? null)
const declarations = computed(() => d.value?.declared_personal ?? [])
const toolGaps = computed(() => d.value?.tool_gaps ?? [])
const materialGaps = computed(() => toolGaps.value.filter((g) => g.state === 'material_gap'))
const missingRecords = computed(() =>
  toolGaps.value.filter((g) => g.state === 'provider_record_missing'),
)

function isDeclarable(tool: string): boolean {
  return (CLAUDE_FAMILY_TOOLS as readonly string[]).includes(tool)
}
const anyDeclarable = computed(() =>
  [...materialGaps.value, ...missingRecords.value].some((g) => isDeclarable(g.tool)),
)

const costCentre = computed(() => d.value?.cost_centre ?? null)
const billingStates = computed(() => d.value?.billing_states ?? [])
const amountText = (usd: string | null, incomplete?: boolean) => chargeText(usd === null ? null : Number(usd), incomplete)
// why(invariant): a charge with no price reaches the unit all the same: it is an unknown amount, not none.
const reaches = computed(() => Number(d.value?.chargeable_usd ?? 0) > 0 || d.value?.charge_incomplete === true)
const reachesText = computed(() => {
  const words = amountText(d.value?.chargeable_usd ?? null, d.value?.charge_incomplete)
  return words === 'Unknown' ? 'An unknown amount' : words.replace(/^at/, 'At')
})

function whyText(b: BillingState): string {
  if (b.state === 'declared-personal') {
    return `usage recorded while your declared ${b.subscription_type ?? 'personal subscription'} was active.`
  }
  if (b.state === 'exempt') {
    return `your ${b.label} usage is on a provider agreement that is not charged on: real usage, no money. That is a property of the agreement, not of ${b.label}.`
  }
  const { label: provider, invoice } = BILL_PROVIDERS[billProviderOfRow(b.tool)]
  const billed = invoice ? 'invoiced by' : 'priced by'
  return costCentre.value
    ? `${billed} ${provider} and charged to ${costCentre.value}.`
    : `${billed} ${provider}. Your placement resolves to no Business Unit, so it is not yet charged to one.`
}

const popoverOpen = ref(false)
</script>

<template>
  <div v-if="variant === 'line' && d" data-testid="lens-disclosure-line">
    <div class="flex items-center gap-2 text-[12.5px] text-carbon-3">
      <button
        v-if="billingStates.length"
        type="button"
        class="inline-flex items-center justify-center w-[18px] h-[18px] shrink-0 rounded-full border border-calm text-[11px] font-bold text-carbon-3 hover:border-brand-harmony hover:text-brand-harmony transition-colors cursor-pointer"
        :aria-expanded="popoverOpen"
        aria-controls="chargeable-breakdown"
        aria-label="Why this month does or does not reach a Business Unit"
        data-testid="chargeable-info-toggle"
        @click="popoverOpen = !popoverOpen"
      >
        i
      </button>
      <span data-testid="chargeable-line">
        <template v-if="reaches && costCentre">{{ reachesText }} of this month reaches {{ costCentre }}</template>
        <template v-else-if="reaches">{{ reachesText }} of this month is chargeable, but your placement resolves to no Business Unit</template>
        <template v-else-if="costCentre">None of this month reaches {{ costCentre }}</template>
        <template v-else>Nothing this month is chargeable to a Business Unit</template>
      </span>
    </div>
    <div
      v-if="popoverOpen && billingStates.length"
      id="chargeable-breakdown"
      class="mt-2 max-w-[62ch] rounded-lg border border-calm px-4 py-3 bg-white text-[12.5px] text-carbon-2"
      data-testid="chargeable-breakdown"
    >
      <dl class="grid grid-cols-[auto_1fr] gap-x-3 gap-y-1.5 m-0">
        <template v-for="b in billingStates" :key="`${b.state}-${b.tool}`">
          <dt
            class="font-bold text-carbon"
            style="font-variant-numeric: tabular-nums"
            :data-testid="`billing-state-${b.state}-${b.tool}`"
          >
            {{ amountText(b.usd, b.charge_incomplete) }}
          </dt>
          <dd class="m-0">
            <span class="font-bold text-carbon">{{ b.label }}</span> : {{ whyText(b) }}
          </dd>
        </template>
      </dl>
      <NuxtLink
        to="/usage?lane=chargeback"
        class="inline-block mt-2.5 text-brand-harmony font-semibold hover:underline"
        data-testid="chargeback-view-link"
      >
        Chargeback view →
      </NuxtLink>
    </div>
  </div>

  <InfoDot
    v-else-if="d"
    label="About the usage and chargeback lenses"
    data-testid="lens-disclosure-dot"
  >
    <span class="block space-y-2">
      <span class="block" data-testid="lens-disclosure-lead">
        Chargeback follows the provider bill: usage with no provider bill behind it is not charged to a
        Business Unit{{ costCentre ? ` (yours is ${costCentre})` : '' }}.
        <NuxtLink to="/help#not-the-providers-number" class="underline" data-testid="help-link-not-providers">Why is my number not the provider's?</NuxtLink>
      </span>

      <span
        v-for="decl in declarations"
        :key="decl.tool"
        class="block"
        :data-testid="`declared-personal-${decl.tool}`"
      >
        <b class="font-bold text-carbon">{{ fmtUsd(decl.usage_mtd_usd) }}</b>
        of this month is on {{ decl.label }}, declared as a personal subscription
        ({{ decl.subscription_type }}, {{ fmtUsd(decl.monthly_cost_usd) }}/month). Declaring it
        stops that usage being queried as unexplained emission; it does not by itself change what
        is charged back.
      </span>

      <span
        v-for="gap in materialGaps"
        :key="gap.tool"
        class="block"
        :data-testid="`undeclared-gap-${gap.tool}`"
      >
        Your {{ gap.label }} usage this month is materially higher than the provider usage records
        behind it<template v-if="isDeclarable(gap.tool)">, and you have no personal subscription
        declared for {{ gap.label }}</template>.
        <template v-if="gap.has_open_review">
          Some of the days behind it are open for review on your
          <NuxtLink to="/" class="underline">dashboard</NuxtLink>.
        </template>
      </span>

      <span
        v-for="gap in missingRecords"
        :key="gap.tool"
        class="block"
        :data-testid="`no-provider-record-${gap.tool}`"
      >
        No provider usage record has arrived for {{ gap.label }} this month, so this month's
        {{ gap.label }} usage has nothing to reconcile against yet.
      </span>

      <span
        v-if="declarations.length"
        class="block text-carbon-3"
        data-testid="lens-disclosure-manage-cta"
      >
        Manage your declarations on your
        <NuxtLink to="/account#personal-subscription" class="underline">account page</NuxtLink>.
      </span>
      <span
        v-else-if="anyDeclarable"
        class="block text-carbon-3"
        data-testid="lens-disclosure-declare-cta"
      >
        If you pay for one of these yourself, declare it on your
        <NuxtLink to="/account#personal-subscription" class="underline">account page</NuxtLink>.
      </span>
    </span>
  </InfoDot>
</template>
