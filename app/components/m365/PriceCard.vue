<script setup lang="ts">
import { computed, ref } from 'vue'
import UiCard from '../ui/Card.vue'
import UiButton from '../ui/Button.vue'
import PreviewBadge from './PreviewBadge.vue'
import EstimatedBadge from './EstimatedBadge.vue'
import { useM365 } from '../../composables/useM365'
import { apiErrorDetail } from '../../composables/useApiError'
import { formatUsd } from '../../utils/money'
import type { M365Price } from './types'

const PRICES_URL: string = '/api/v1/m365/prices'
const { data, absent, ready, failed, refresh } = useM365<{ prices: M365Price[] }>(PRICES_URL)

const kind = ref<'credit' | 'seat'>('credit')
const month = ref('')
const fundingClass = ref('')
const usd = ref<number | null>(null)
const busy = ref(false)
const message = ref<{ kind: 'ok' | 'error'; text: string } | null>(null)

const credit = computed(() => (data.value?.prices ?? []).filter((p) => p.kind === 'credit'))
const seat = computed(() => (data.value?.prices ?? []).filter((p) => p.kind === 'seat'))

async function save() {
  busy.value = true
  message.value = null
  try {
    await $fetch<unknown>(PRICES_URL, {
      method: 'POST',
      body: {
        kind: kind.value,
        effectiveMonth: month.value,
        usdPerUnit: Number(usd.value),
        ...(kind.value === 'credit' && fundingClass.value.trim() ? { fundingClass: fundingClass.value.trim() } : {}),
      },
    })
    message.value = { kind: 'ok', text: 'Price saved. Every month it covers shows the new estimate.' }
    usd.value = null
    fundingClass.value = ''
    await refresh()
  } catch (e) {
    message.value = { kind: 'error', text: apiErrorDetail(e, 'The price was not saved.') }
  } finally {
    busy.value = false
  }
}

async function retire(p: M365Price) {
  busy.value = true
  message.value = null
  try {
    await $fetch<unknown>(`${PRICES_URL}/retire`, { method: 'POST', body: { id: p.id } })
    message.value = { kind: 'ok', text: 'Price removed. Its months use an earlier price, or show credits only.' }
    await refresh()
  } catch (e) {
    message.value = { kind: 'error', text: apiErrorDetail(e, 'The price was not removed.') }
  } finally {
    busy.value = false
  }
}

const unitLabel = (p: M365Price) => (p.kind === 'credit' ? 'per credit' : 'per seat per month')
</script>

<template>
  <UiCard v-if="!absent && (ready || failed)" accent="zeal" class="mb-6" data-testid="m365-price-card">
    <div class="flex items-center gap-2 mb-1">
      <h3 class="text-base font-bold text-carbon">Microsoft 365 Copilot prices</h3>
      <PreviewBadge />
      <EstimatedBadge />
    </div>
    <p class="text-xs text-carbon-3 mb-4">
      Microsoft reports credits, not dollars. Set your price per credit and per Copilot seat; every Microsoft dollar figure is this price times Microsoft's count, marked estimated. With no price, only credits and seat counts show.
    </p>
    <p v-if="failed" class="text-sm text-rag-red" role="alert">The Microsoft prices could not be read. Reload the page to try again.</p>
    <template v-else>
      <div v-for="group in [{ name: 'Credit', rows: credit }, { name: 'Seat', rows: seat }]" :key="group.name" class="mb-3">
        <h4 class="text-xs font-bold uppercase tracking-wide text-carbon-3 mb-1">{{ group.name }} prices</h4>
        <p v-if="!group.rows.length" class="text-sm text-carbon-3 italic" :data-testid="`m365-no-${group.name.toLowerCase()}-price`">No {{ group.name.toLowerCase() }} price set.</p>
        <ul v-else class="text-sm divide-y divide-calm-2">
          <li v-for="p in group.rows" :key="p.id" class="flex flex-wrap items-center gap-x-3 py-1.5" :data-testid="`m365-price-${p.id}`">
            <span class="font-mono">{{ formatUsd(p.usdPerUnit) }}</span>
            <span class="text-carbon-3">{{ unitLabel(p) }}</span>
            <span>from {{ p.effectiveMonth }}</span>
            <span v-if="p.fundingClass" class="text-carbon-3">funding class {{ p.fundingClass }}</span>
            <span class="text-xs text-carbon-3">set by {{ p.setBy ?? 'an admin' }}</span>
            <UiButton size="sm" kind="ghost" :disabled="busy" :aria-label="`Remove the ${p.kind} price from ${p.effectiveMonth}`" @click="retire(p)">Remove</UiButton>
          </li>
        </ul>
      </div>

      <form class="flex flex-wrap items-end gap-3 mt-4" data-testid="m365-price-form" @submit.prevent="save">
        <label class="text-xs text-carbon-3">Kind
          <select v-model="kind" class="block rounded-md border border-calm px-2 py-1 text-sm">
            <option value="credit">Per credit</option>
            <option value="seat">Per seat per month</option>
          </select>
        </label>
        <label class="text-xs text-carbon-3">From month
          <input v-model="month" type="month" required class="block rounded-md border border-calm px-2 py-1 text-sm">
        </label>
        <label v-if="kind === 'credit'" class="text-xs text-carbon-3">Funding class (optional)
          <input v-model="fundingClass" maxlength="60" pattern="[A-Za-z][A-Za-z0-9]*" class="block rounded-md border border-calm px-2 py-1 text-sm" placeholder="all classes">
        </label>
        <label class="text-xs text-carbon-3">US dollars
          <input v-model.number="usd" type="number" min="0.000001" step="any" required class="block rounded-md border border-calm px-2 py-1 text-sm w-32">
        </label>
        <UiButton kind="primary" size="sm" type="submit" :disabled="busy" data-testid="m365-price-save">Save price</UiButton>
      </form>
      <p v-if="message" :class="message.kind === 'ok' ? 'text-brand-harmony' : 'text-rag-red'" class="text-xs mt-3" role="status">{{ message.text }}</p>
    </template>
  </UiCard>
</template>
