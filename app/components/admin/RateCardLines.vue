<script setup lang="ts">
import { computed, onMounted, ref } from 'vue'
import UiAuxFetchError from '../ui/AuxFetchError.vue'
import UiBadge from '../ui/Badge.vue'
import UiButton from '../ui/Button.vue'
import { apiErrorDetail } from '../../composables/useApiError'
import { handSetNote, heldPrice, heldReason, rateRefreshWords } from '../../utils/rate-card-words'
import { rateLineTable, rateUnitLabel, type RateCardLinesResponse } from '#shared/admin/rate-card-line-table'
import type { RateRefreshHeldChange } from '#shared/admin/rate-refresh'
import { modelDisplay } from '#shared/format/model-display'

const props = defineProps<{
  cardId: string
  caption: string
}>()
const emit = defineEmits<{ replaced: [newCardId: string]; decided: [] }>()

const data = ref<RateCardLinesResponse | null>(null)
const loading = ref(false)
const error = ref<unknown>(null)

async function load() {
  loading.value = true
  error.value = null
  try {
    data.value = await $fetch<RateCardLinesResponse>(`/api/v1/admin/rate-cards/${props.cardId}/lines`)
  } catch (err) {
    error.value = err
  } finally {
    loading.value = false
  }
}
onMounted(load)

const table = computed(() => (data.value ? rateLineTable(data.value.lines) : null))
// why(provider): a model with no line for a unit is priced by the model-less line for that unit, so say so rather than "No line".
const fallbackCells = computed(() => table.value?.rows.find((r) => r.key === '')?.cells ?? [])

const SHOWN = 10
const showAll = ref(false)
const models = computed(() => table.value?.rows.filter((r) => r.key !== '') ?? [])
const rows = computed(() => {
  const all = table.value?.rows ?? []
  return showAll.value ? all : [...models.value.slice(0, SHOWN), ...all.filter((r) => r.key === '')]
})

const refresh = computed(() => data.value?.refresh ?? null)
const status = computed(() => (refresh.value?.status ? rateRefreshWords(refresh.value.status) : null))

function isAuto(model: string): boolean {
  return !!refresh.value && !!data.value?.lines.every((l) => l.model !== model || l.hand_set_at === null)
}
const notes = computed(() => {
  const d = data.value
  return new Map((table.value?.rows ?? []).map((r) => [r.key, d && r.key ? handSetNote(r.key, d.lines, d.refresh?.list ?? null) : null]))
})

function oldPrice(h: RateRefreshHeldChange): string {
  if (h.old_cost_usd !== null) return heldPrice(h.old_cost_usd)
  const priced = data.value?.lines.some((l) => l.model === null && l.unit === h.unit)
  return priced ? 'Fallback' : 'Not priced'
}
// why(invariant): two models can share a display name (a model and its dated release), so a price to decide on always carries the exact id, read aloud on its buttons too.
const held = computed(() =>
  (refresh.value?.held ?? []).map((h) => {
    const label = modelDisplay(h.model).label
    const unit = rateUnitLabel(h.unit).toLowerCase()
    const id = label === h.model ? null : h.model
    return { ...h, name: `${label}, ${unit}`, modelId: id, spoken: `the ${unit} price of ${id ? `${label}, ${id}` : label}` }
  }),
)
const deciding = ref(false)
const decideError = ref<string | null>(null)
async function decide(h: RateRefreshHeldChange, action: 'accept' | 'dismiss') {
  if (deciding.value) return
  deciding.value = true
  decideError.value = null
  try {
    const res = await $fetch<{ rate_card_id: string | null }>(`/api/v1/admin/rate-cards/held/${h.id}`, { method: 'POST', body: { action } })
    if (res.rate_card_id) {
      emit('replaced', res.rate_card_id)
      return
    }
    await load()
    emit('decided')
  } catch (err) {
    decideError.value = apiErrorDetail(err, 'The change could not be saved.')
    await load()
    emit('decided')
  } finally {
    deciding.value = false
  }
}
</script>

<template>
  <div :data-testid="`rate-card-lines-${cardId}`" :aria-busy="loading">
    <UiAuxFetchError
      :error="error"
      label="this card's lines"
      :testid="`rate-card-lines-error-${cardId}`"
      @retry="load"
    />
    <template v-if="refresh">
      <p
        v-if="status"
        class="text-xs mb-2"
        :class="status.failed ? 'text-rag-red font-semibold' : 'text-carbon-2'"
        :data-testid="`rate-refresh-status-${cardId}`"
      >
        {{ status.text }}
      </p>
      <p v-if="refresh.reference_only" class="text-xs text-carbon-2 mb-2" :data-testid="`rate-refresh-reference-${cardId}`">
        Reference prices. Copilot usage is costed from GitHub's billed credits, not from these lines.
      </p>
      <p v-if="decideError" class="text-xs text-rag-red mb-2" role="alert">{{ decideError }}</p>
      <section v-if="held.length > 0" class="mb-4" :data-testid="`rate-refresh-held-${cardId}`">
        <h3 class="text-xs font-bold text-carbon mb-1">Needs a look</h3>
        <ul class="divide-y divide-calm-2">
          <li v-for="h in held" :key="h.id" class="flex flex-wrap items-center gap-x-4 gap-y-1 py-1.5 text-sm" :data-testid="`rate-refresh-held-row-${h.id}`">
            <span class="text-carbon">
              {{ h.name }} <span v-if="h.modelId" class="block font-mono text-[11px] text-carbon-3">{{ h.modelId }}</span>
            </span>
            <span class="text-carbon-2">
              Now <span class="font-mono tabular-nums">{{ oldPrice(h) }}</span>, proposed <span class="font-mono tabular-nums">{{ heldPrice(h.proposed_cost_usd) }}</span>
            </span>
            <span class="text-xs text-carbon-2">{{ heldReason(h.reason) }}</span>
            <span class="flex gap-2">
              <UiButton v-if="!h.proposed_cost_usd.startsWith('-')" kind="secondary" size="sm" :disabled="deciding" :data-testid="`rate-refresh-accept-${h.id}`" @click="decide(h, 'accept')">
                Accept<span class="sr-only"> {{ h.spoken }}</span>
              </UiButton>
              <UiButton kind="ghost" size="sm" :disabled="deciding" :data-testid="`rate-refresh-dismiss-${h.id}`" @click="decide(h, 'dismiss')">
                Dismiss<span class="sr-only"> {{ h.spoken }}</span>
              </UiButton>
            </span>
          </li>
        </ul>
      </section>
    </template>
    <p v-if="!error && !table" class="text-xs text-carbon-2" role="status">Loading the lines…</p>
    <p
      v-else-if="table && table.rows.length === 0"
      class="text-xs text-carbon-2"
      :data-testid="`rate-card-lines-empty-${cardId}`"
    >
      This card has no lines, so it prices nothing.
    </p>
    <template v-else-if="table">
      <p class="text-xs text-carbon-2 mb-2">
        {{ table.per ? `US dollars per ${table.per}, as stored on the card.` : 'US dollars per the quantity shown, as stored on the card.' }}
        Read only: a price change is a new card.
      </p>
      <table :id="`rate-card-lines-table-${cardId}`" class="text-sm" :data-testid="`rate-card-lines-table-${cardId}`">
        <caption class="sr-only">{{ caption }}</caption>
        <thead>
          <tr class="border-b border-calm-2">
            <th scope="col" class="text-left text-[11px] font-bold uppercase tracking-[1.2px] text-carbon-3 pr-6 py-1.5">Model</th>
            <th
              v-for="u in table.units"
              :key="u.key"
              scope="col"
              class="text-right text-[11px] font-bold uppercase tracking-[1.2px] text-carbon-3 px-4 py-1.5 whitespace-nowrap"
            >
              {{ u.label }}
            </th>
          </tr>
        </thead>
        <tbody class="divide-y divide-calm-2">
          <template v-for="row in rows" :key="row.key">
          <tr :data-testid="`rate-card-line-row-${row.key || 'any'}`">
            <th scope="row" class="text-left font-normal pr-6 py-1.5 align-top">
              <span class="text-carbon">{{ row.label }}</span> <UiBadge v-if="row.key && isAuto(row.key)">Auto</UiBadge> <span v-if="row.modelId" class="block font-mono text-[11px] text-carbon-3">{{ row.modelId }}</span>
            </th>
            <td
              v-for="(cell, i) in row.cells"
              :key="table.units[i]!.key"
              class="text-right font-mono tabular-nums px-4 py-1.5 align-top whitespace-nowrap"
            >
              <template v-if="cell">
                <span class="text-carbon">{{ cell.price }}</span>
                <span v-if="cell.per" class="text-carbon-3"> per {{ cell.per }}</span>
              </template>
              <span v-else class="font-sans text-xs text-carbon-3">{{ row.key !== '' && fallbackCells[i] ? 'Fallback' : 'No line' }}</span>
            </td>
          </tr>
          <tr v-if="notes.get(row.key)" class="!border-t-0">
            <td :colspan="table.units.length + 1" class="pb-1.5 text-xs text-carbon-2" :data-testid="`rate-card-hand-set-${row.key}`">{{ notes.get(row.key) }}</td>
          </tr>
          </template>
        </tbody>
      </table>
      <p v-if="models.length > SHOWN" class="mt-2 text-sm text-carbon-2">
        <template v-if="!showAll">Showing {{ SHOWN }} of {{ models.length }} models.</template>
        <button
          type="button"
          class="ml-1 min-h-[44px] font-semibold text-brand-harmony hover:underline"
          :aria-expanded="showAll"
          :aria-controls="`rate-card-lines-table-${cardId}`"
          :data-testid="`rate-card-lines-more-${cardId}`"
          @click="showAll = !showAll"
        >
          {{ showAll ? 'Show fewer' : `Show all (${models.length})` }}
        </button>
      </p>
    </template>
  </div>
</template>
