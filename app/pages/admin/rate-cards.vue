<script setup lang="ts">

import AdminResultToast from '../../components/admin/AdminResultToast.vue'
import M365PriceCard from '../../components/m365/PriceCard.vue'
import { useResultToast } from '../../composables/useResultToast'
import { computed, onBeforeUnmount, ref, watch, type Ref } from 'vue'
import RateCardPreview from '../../components/admin/RateCardPreview.vue'
import RateCardLines from '../../components/admin/RateCardLines.vue'
import type { RateCardPreviewResponse } from '#shared/admin/rate-card-preview'
import { RATE_CARD_MAX_LINES } from '#shared/admin/rate-card-lines'
import { consola } from 'consola'
import AdminDataTable from '../../components/admin/AdminDataTable.vue'
import AdminPageSkeleton from '../../components/admin/AdminPageSkeleton.vue'
import { useModalA11y } from '../../composables/useModalA11y'
import { heldCountWords, rateCardBasis, rateCardDay, rateCardPeriod, rateCardScopeLabel, rateCardStatus } from '../../utils/rate-card-words'
import { BU_LABEL } from '#shared/reports/vocabulary'
definePageMeta({ layout: 'admin', middleware: 'admin' })

interface CardRow extends Record<string, unknown> {
  id: string
  scope_key: string
  region_id: string | null
  region_code: string | null
  cou_id: string | null
  cou_name: string | null
  cou_code: string | null
  effective: string
  effective_from: string | null
  effective_to: string | null
  basis: string
  provenance: Record<string, unknown>
  version: number
  retired_at: string | null
  line_count: number
  held_count?: number
}

const { session } = useSession()

const isAdmin = computed(() => {
  const r = session.value?.role
  return r === 'admin' || r === 'platform-admin'
})
const isOrgWide = computed(() => {
  const r = session.value?.role
  return r === 'platform-admin'
})
const regionId = computed(() => session.value?.regionId ?? '')

const { data, error, refresh } = useLazyFetch<{ now: string; rate_cards: CardRow[] } | null>(
  '/api/v1/admin/rate-cards',
  { server: false, default: () => null, immediate: isAdmin.value },
)
const skeleton = computed(() => !error.value && data.value == null)

const {
  data: regionsData,
  error: regionsError,
  refresh: refreshRegions,
} = useLazyFetch<{ regions: { id: string; code: string; display_name: string }[] } | null>(
  '/api/v1/admin/regions',
  { server: false, default: () => null, immediate: isAdmin.value },
)

const { data: unitsData, error: unitsError, refresh: refreshUnits } = useLazyFetch<{
  units: { id: string; display_name: string; code: string; region_id: string }[]
} | null>('/api/v1/pickers/business-units', { server: false, default: () => null, immediate: isAdmin.value })

const groups = computed<{ scopeKey: string; cards: CardRow[] }[]>(() => {
  const out: { scopeKey: string; cards: CardRow[] }[] = []
  for (const card of data.value?.rate_cards ?? []) {
    const last = out[out.length - 1]
    if (last && last.scopeKey === card.scope_key) last.cards.push(card)
    else out.push({ scopeKey: card.scope_key, cards: [card] })
  }
  return out
})
const scopeKeySuggestions = computed(() => groups.value.map((g) => g.scopeKey))

type CardStatus = 'retired' | 'current' | 'future' | 'ended'
function statusOf(card: CardRow): CardStatus {
  if (card.retired_at) return 'retired'
  const now = Date.parse(data.value?.now ?? '')
  const from = card.effective_from ? new Date(card.effective_from).getTime() : -Infinity
  const to = card.effective_to ? new Date(card.effective_to).getTime() : Infinity
  if (from > now) return 'future'
  if (now < to) return 'current'
  return 'ended'
}
const STATUS_BADGE: Record<CardStatus, 'rag-green' | 'vision' | 'harmony' | 'neutral'> = {
  current: 'rag-green',
  future: 'vision',
  ended: 'neutral',
  retired: 'neutral',
}

const fmtDay = rateCardDay

const { toast, flashToast, dismissToast } = useResultToast()

const columns = [
  { key: 'scope', label: 'Applies to' },
  { key: 'effective', label: 'Period' },
  { key: 'basis', label: 'Price type' },
  { key: 'version', label: 'Version' },
  { key: 'line_count', label: 'Lines' },
  { key: 'status', label: 'Status' },
  { key: 'actions', label: 'Actions' },
]

function asCard(row: Record<string, unknown>): CardRow {
  return row as unknown as CardRow
}

const linesOpen = ref<Set<string>>(new Set())
const earlierOpen = ref<Set<string>>(new Set())
function isEarlier(card: CardRow): boolean {
  const status = statusOf(card)
  return status === 'ended' || status === 'retired'
}
// why(invariant): a card whose lines are open stays listed when it ends, so an answer shown in its panel does not vanish with the row.
const tables = computed(() =>
  groups.value.map((g) => {
    const expanded = earlierOpen.value.has(g.scopeKey)
    const shown = g.cards.filter((c) => expanded || !isEarlier(c) || linesOpen.value.has(c.id))
    return { ...g, expanded, shown, hidden: g.cards.length - shown.length }
  }),
)
function toggleEarlier(group: { scopeKey: string; cards: CardRow[] }) {
  const next = new Set(earlierOpen.value)
  if (next.delete(group.scopeKey)) {
    const closing = new Set(group.cards.filter(isEarlier).map((c) => c.id))
    linesOpen.value = new Set([...linesOpen.value].filter((id) => !closing.has(id)))
  } else next.add(group.scopeKey)
  earlierOpen.value = next
}
function toggleLines(id: string) {
  const next = new Set(linesOpen.value)
  if (next.has(id)) next.delete(id)
  else next.add(id)
  linesOpen.value = next
}
// why(invariant): an accepted price is on a new version of the card, so the panel moves to it instead of staying on the version that just ended.
async function showNewVersion(oldId: string, newId: string) {
  flashToast('ok', 'Price accepted. It is on a new version of the card, from today (UTC).')
  await refresh()
  linesOpen.value = new Set([...linesOpen.value].map((id) => (id === oldId ? newId : id)))
}
function cardName(card: CardRow): string {
  return `${rateCardScopeLabel(card.scope_key)} for ${cardScope(card)}, version ${card.version}`
}

const mutating = ref<Set<string>>(new Set())
function markBusy(id: string, busy: boolean) {
  const next = new Set(mutating.value)
  if (busy) next.add(id)
  else next.delete(id)
  mutating.value = next
}
const sharedUnitNames = computed(() => {
  const ids = new Map<string, Set<string>>()
  for (const card of data.value?.rate_cards ?? []) {
    if (!card.cou_id || !card.cou_name) continue
    ids.set(card.cou_name, (ids.get(card.cou_name) ?? new Set()).add(card.cou_id))
  }
  return new Set([...ids].filter(([, set]) => set.size > 1).map(([name]) => name))
})
function unitLabel(card: CardRow): string {
  const name = card.cou_name ?? BU_LABEL
  return card.cou_code && sharedUnitNames.value.has(name) ? `${name} (${card.cou_code})` : name
}
function cardScope(card: CardRow): string {
  const region = card.region_code ?? 'all regions'
  return card.cou_id ? `${unitLabel(card)}, ${region}` : region
}

function canRetire(card: CardRow): boolean {
  if (card.retired_at) return false
  return isOrgWide.value || card.region_id === regionId.value
}
async function retire(card: CardRow) {
  if (
    !confirm(
      `Retire ${rateCardScopeLabel(card.scope_key)} for ${cardScope(card)}, version ${card.version} (${rateCardPeriod(card.effective_from, card.effective_to)})? ` +
        'It stops pricing future events; already-costed records keep it pinned. This cannot be undone.',
    )
  )
    return
  markBusy(card.id, true)
  try {
    await $fetch(`/api/v1/admin/rate-cards/${card.id}/retire`, { method: 'POST' })
    flashToast('ok', `Retired ${rateCardScopeLabel(card.scope_key)} version ${card.version}.`)
    await refresh()
  } catch (err) {
    flashToast('err', apiErrorDetail(err, 'Retire refused.'))
    consola.warn('rate-card retire failed', err)
  } finally {
    markBusy(card.id, false)
  }
}

interface LineDraft {
  unit: string
  qty: string
  cost: string
  model: string
}
const COST_RE = /^\d{1,6}(\.\d{1,8})?$/
const ANTHROPIC_TEMPLATE: LineDraft[] = [
  { unit: 'input', qty: '1000000', cost: '', model: '' },
  { unit: 'output', qty: '1000000', cost: '', model: '' },
  { unit: 'cache-read', qty: '1000000', cost: '', model: '' },
  { unit: 'cache-write', qty: '1000000', cost: '', model: '' },
]

const showCreate = ref(false)
const newScopeKey = ref('')
const newRegionId = ref('')
const newCouId = ref('')
const regionUnits = computed(() => {
  const units = (unitsData.value?.units ?? []).filter((u) => u.region_id === newRegionId.value)
  const named = new Map<string, number>()
  for (const u of units) named.set(u.display_name, (named.get(u.display_name) ?? 0) + 1)
  return units.map((u) => ({ id: u.id, label: (named.get(u.display_name) ?? 0) > 1 ? `${u.display_name} (${u.code})` : u.display_name }))
})
watch(newRegionId, () => {
  newCouId.value = ''
})
const newFrom = ref('')
const newTo = ref('')
const toInput = ref<HTMLInputElement | null>(null)
const newBasis = ref<'list' | 'negotiated' | 'invoice-derived'>('list')
const newNote = ref('')
const newLines = ref<LineDraft[]>([{ unit: '', qty: '1000000', cost: '', model: '' }])
const linesTouched = ref(false)
const saving = ref(false)
const createErrorMsg = ref<string | null>(null)
const dialogEl = ref<HTMLElement | null>(null)
const firstField = ref<HTMLInputElement | null>(null)

useModalA11y({
  isOpen: () => showCreate.value,
  dialogEl,
  firstField: firstField as Ref<HTMLElement | null>,
  onClose: () => { showCreate.value = false },
  onOpen: () => {
    newScopeKey.value = ''
    newRegionId.value = isOrgWide.value ? '' : regionId.value
    newCouId.value = ''
    newFrom.value = ''
    newTo.value = ''
    newBasis.value = 'list'
    newNote.value = ''
    newLines.value = [{ unit: '', qty: '1000000', cost: '', model: '' }]
    linesTouched.value = false
    createErrorMsg.value = null
  },
})

watch(newScopeKey, (key) => {
  if (linesTouched.value) return
  if (key.startsWith('anthropic:')) {
    newLines.value = ANTHROPIC_TEMPLATE.map((l) => ({ ...l }))
  }
})

function addLine() {
  if (newLines.value.length >= RATE_CARD_MAX_LINES) return
  linesTouched.value = true
  newLines.value.push({ unit: '', qty: '1000000', cost: '', model: '' })
}
function removeLine(i: number) {
  linesTouched.value = true
  newLines.value.splice(i, 1)
}

function lineValid(l: LineDraft): boolean {
  if (!l.unit.trim()) return false
  const qty = Number(l.qty)
  if (!Number.isInteger(qty) || qty <= 0) return false
  return COST_RE.test(l.cost) && Number(l.cost) > 0
}
const draftValid = computed(() => {
  if (!/^[a-z0-9-]+:[a-z0-9-]+$/.test(newScopeKey.value)) return false
  if (!isOrgWide.value && !newRegionId.value) return false
  if (!newFrom.value || (newTo.value && newFrom.value >= newTo.value)) return false
  if (newLines.value.length < 1 || newLines.value.length > RATE_CARD_MAX_LINES) return false
  return newLines.value.every(lineValid)
})
const canSubmit = computed(() => !saving.value && draftValid.value)

function draftBody() {
  return {
    scope_key: newScopeKey.value,
    region_id: newRegionId.value || null,
    cou_id: newCouId.value || null,
    effective: `[${newFrom.value}T00:00:00Z,${newTo.value ? `${newTo.value}T00:00:00Z` : ''})`,
    basis: newBasis.value,
    provenance: {
      source: 'admin-ui',
      ...(newNote.value.trim() ? { note: newNote.value.trim() } : {}),
    },
    lines: newLines.value.map((l) => ({
      unit: l.unit.trim(),
      unit_qty: Number(l.qty),
      unit_cost_usd: l.cost,
      model: l.model.trim() ? l.model.trim() : null,
    })),
  }
}

const PREVIEW_DEBOUNCE_MS = 500
const preview = ref<RateCardPreviewResponse | null>(null)
const previewLoading = ref(false)
const previewError = ref<string | null>(null)
let previewTimer: ReturnType<typeof setTimeout> | null = null
let previewSeq = 0

function clearPreview() {
  if (previewTimer) clearTimeout(previewTimer)
  previewTimer = null
  previewSeq += 1
  preview.value = null
  previewLoading.value = false
  previewError.value = null
}

async function loadPreview() {
  const seq = ++previewSeq
  previewLoading.value = true
  previewError.value = null
  try {
    const res = await $fetch<RateCardPreviewResponse>('/api/v1/admin/rate-cards/preview', {
      method: 'POST',
      body: draftBody(),
    })
    if (seq === previewSeq) preview.value = res
  } catch (err) {
    if (seq !== previewSeq) return
    previewError.value = apiErrorDetail(err, 'The estimate could not be loaded.')
    consola.warn('rate-card preview failed', err)
  } finally {
    if (seq === previewSeq) previewLoading.value = false
  }
}

watch(
  () => (showCreate.value && draftValid.value ? JSON.stringify(draftBody()) : null),
  (key) => {
    if (previewTimer) clearTimeout(previewTimer)
    previewTimer = null
    if (key === null) {
      clearPreview()
      return
    }
    previewSeq += 1
    previewLoading.value = true
    previewTimer = setTimeout(() => {
      previewTimer = null
      void loadPreview()
    }, PREVIEW_DEBOUNCE_MS)
  },
)
onBeforeUnmount(clearPreview)

async function createCard() {
  if (!canSubmit.value) return
  // why(invariant): a half-typed date reads as blank, which would create a card with no end that cannot be edited.
  if (toInput.value?.validity?.badInput) {
    createErrorMsg.value = 'Finish the "Effective to" date, or clear it for no end date.'
    return
  }
  saving.value = true
  createErrorMsg.value = null
  try {
    await $fetch('/api/v1/admin/rate-cards', {
      method: 'POST',
      body: draftBody(),
    })
    showCreate.value = false
    flashToast('ok', `Created rate card ${newScopeKey.value}.`)
    await refresh()
  } catch (err) {
    createErrorMsg.value = apiErrorDetail(err, 'Rate-card creation failed.')
    consola.warn('rate-card create failed', err)
  } finally {
    saving.value = false
  }
}
</script>

<template>
  <div v-if="isAdmin" class="max-w-[1600px] mx-auto px-10 py-8 pb-20" data-testid="admin-rate-cards" data-admin-page="/admin/rate-cards">
    <UiPageHead
      eyebrow="Data"
      title="Rate cards"
:sub="`The prices that usage is costed from, by tool, region or ${BU_LABEL}, and period. A card is never edited or deleted: add a new card, or retire a wrong one.`"
    >
      <template #actions>
        <UiButton kind="primary" size="sm" data-testid="rate-card-new" @click="showCreate = true">
          + New rate card
        </UiButton>
      </template>
    </UiPageHead>

    <AdminResultToast :toast="toast" testid="admin-rate-cards-toast" @dismiss="dismissToast" />

    <M365PriceCard v-if="isOrgWide" />

    <UiFetchErrorBanner v-if="error" :error="error" label="rate cards" @retry="refresh" />
    <AdminPageSkeleton v-else-if="skeleton" :rows="6" :toolbar="false" />
    <UiCard v-else-if="groups.length === 0">
      <div class="py-8 text-center">
        <div class="text-sm font-bold text-carbon">No rate cards</div>
        <p class="text-xs text-carbon-2 mt-1">Create the first card to start pricing spend for a tool.</p>
      </div>
    </UiCard>

    <template v-else>
    <div v-for="group in tables" :key="group.scopeKey" class="mb-6" :data-testid="`rate-card-group-${group.scopeKey}`">
      <div class="flex items-baseline gap-2 mb-2">
        <h2 class="text-sm font-bold text-carbon">{{ rateCardScopeLabel(group.scopeKey) }}</h2>
        <span class="text-[11px] text-carbon-3">{{ group.cards.length === 1 ? '1 rate card' : `${group.cards.length} rate cards` }}</span>
      </div>
      <div :id="`rate-card-versions-${group.scopeKey}`">
      <p v-if="group.shown.length === 0" class="text-sm text-carbon-2">No card in force or starting later.</p>
      <AdminDataTable v-else :rows="group.shown" :columns="columns" row-key="id">
        <template #row="{ row }">
          <tr
            :data-testid="`rate-card-row-${asCard(row).id}`"
            class="hover:bg-brand-harmony-sheer/30"
          >
            <td :class="{ 'opacity-60': !!asCard(row).retired_at }" class="px-5 py-3 text-sm">
              <UiBadge :kind="asCard(row).region_id ? 'harmony' : 'vision'">
                {{ asCard(row).region_code ?? 'All regions' }}
              </UiBadge>
              <span
                v-if="asCard(row).cou_id"
                class="ml-1.5 text-carbon-2"
                :title="`Prices only the people in this ${BU_LABEL}, before the region's card.`"
                :data-testid="`rate-card-bu-${asCard(row).id}`"
              >{{ unitLabel(asCard(row)) }}</span>
            </td>
            <td :class="{ 'opacity-60': !!asCard(row).retired_at }" class="px-5 py-3 text-sm text-carbon-2">
              {{ rateCardPeriod(asCard(row).effective_from, asCard(row).effective_to) }}
            </td>
            <td :class="{ 'opacity-60': !!asCard(row).retired_at }" class="px-5 py-3 text-sm text-carbon-2">{{ rateCardBasis(asCard(row).basis) }}</td>
            <td :class="{ 'opacity-60': !!asCard(row).retired_at }" class="px-5 py-3 text-sm font-mono text-carbon-2">v{{ asCard(row).version }}</td>
            <td class="px-5 py-3 text-sm">
              <button
                type="button"
                class="inline-flex items-center gap-1 rounded text-sm font-semibold text-brand-harmony hover:underline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-brand-harmony"
                :aria-expanded="linesOpen.has(asCard(row).id)"
                :aria-controls="`rate-card-lines-panel-${asCard(row).id}`"
                :data-testid="`rate-card-lines-toggle-${asCard(row).id}`"
                @click="toggleLines(asCard(row).id)"
              >
                <svg
                  aria-hidden="true"
                  viewBox="0 0 16 16"
                  class="w-3 h-3 transition-transform"
                  :class="{ 'rotate-90': linesOpen.has(asCard(row).id) }"
                  fill="none"
                  stroke="currentColor"
                  stroke-width="2"
                ><path d="M6 3l5 5-5 5" /></svg>
                {{ asCard(row).line_count === 1 ? '1 line' : `${asCard(row).line_count} lines` }}<span class="sr-only"> of {{ cardName(asCard(row)) }}</span>
              </button>
              <button
                v-if="asCard(row).held_count"
                type="button"
                class="ml-2 rounded hover:underline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-brand-harmony"
                :aria-expanded="linesOpen.has(asCard(row).id)"
                :aria-controls="`rate-card-lines-panel-${asCard(row).id}`"
                :data-testid="`rate-card-held-${asCard(row).id}`"
                @click="toggleLines(asCard(row).id)"
              >
                <UiBadge kind="rag-amber">{{ heldCountWords(asCard(row).held_count!) }}</UiBadge><span class="sr-only"> on {{ cardName(asCard(row)) }}</span>
              </button>
            </td>
            <td :class="{ 'opacity-60': !!asCard(row).retired_at }" class="px-5 py-3 text-sm">
              <UiBadge :kind="STATUS_BADGE[statusOf(asCard(row))]">{{ rateCardStatus(statusOf(asCard(row))) }}</UiBadge>
            </td>
            <td :class="{ 'opacity-60': !!asCard(row).retired_at }" class="px-5 py-3 text-sm whitespace-nowrap text-right">
              <UiButton
                v-if="canRetire(asCard(row))"
                kind="ghost"
                size="sm"
                :disabled="mutating.has(asCard(row).id)"
                :data-testid="`rate-card-retire-${asCard(row).id}`"
                title="Stop this card pricing future events. Past costed records keep it pinned."
                @click="retire(asCard(row))"
              >
                {{ mutating.has(asCard(row).id) ? '…' : 'Retire' }}
              </UiButton>
              <span
                v-else-if="!asCard(row).retired_at"
                class="text-[11px] text-carbon-3 italic cursor-help"
                title="Global rate cards can only be retired by an Admin."
                :data-testid="`rate-card-readonly-${asCard(row).id}`"
              >
                Read only
              </span>
              <span v-else class="text-[11px] text-carbon-3">Retired {{ fmtDay(asCard(row).retired_at) }}</span>
            </td>
          </tr>
          <tr
            v-show="linesOpen.has(asCard(row).id)"
            :id="`rate-card-lines-panel-${asCard(row).id}`"
            class="bg-calm/20"
          >
            <td :colspan="columns.length" class="px-5 py-3">
              <RateCardLines
                v-if="linesOpen.has(asCard(row).id)"
                :key="asCard(row).id"
                :card-id="asCard(row).id"
                :caption="`Lines of ${cardName(asCard(row))}`"
                @replaced="showNewVersion(asCard(row).id, $event)"
                @decided="refresh()"
              />
            </td>
          </tr>
        </template>
      </AdminDataTable>
      </div>
      <button
        v-if="group.expanded || group.hidden > 0"
        type="button"
        class="mt-1 min-h-[44px] text-sm font-semibold text-brand-harmony hover:underline"
        :aria-expanded="group.expanded"
        :aria-controls="`rate-card-versions-${group.scopeKey}`"
        :data-testid="`rate-card-earlier-${group.scopeKey}`"
        @click="toggleEarlier(group)"
      >
        {{ group.expanded ? 'Hide earlier versions' : group.hidden === 1 ? 'Show 1 earlier version' : `Show ${group.hidden} earlier versions` }}<span class="sr-only"> of {{ rateCardScopeLabel(group.scopeKey) }}</span>
      </button>
    </div>
    </template>

    <div
      v-if="showCreate"
      class="fixed inset-0 z-50 flex items-center justify-center bg-carbon/40 p-4"
      data-testid="rate-card-create-dialog"
      @click.self="showCreate = false"
    >
      <div
        ref="dialogEl"
        class="w-full max-w-2xl bg-white rounded-xl shadow-xl max-h-[90vh] overflow-y-auto"
        role="dialog"
        aria-modal="true"
        aria-labelledby="rate-card-create-title"
      >
        <div class="px-6 py-4 border-b border-calm-2 flex items-start justify-between gap-4">
          <div>
            <p class="text-xs font-bold uppercase tracking-[1.4px] text-brand-harmony">New rate card</p>
            <h2 id="rate-card-create-title" class="text-lg font-bold text-carbon mt-0.5">Create a pricing card</h2>
          </div>
          <UiButton kind="ghost" size="sm" data-testid="rate-card-create-close" @click="showCreate = false">Close</UiButton>
        </div>

        <div class="px-6 py-4">
          <div class="grid grid-cols-2 gap-3">
            <div>
              <label for="rc-scope-key" class="text-[12px] font-semibold text-carbon">Scope key</label>
              <input
                id="rc-scope-key"
                ref="firstField"
                v-model="newScopeKey"
                type="text"
                list="rc-scope-key-options"
                placeholder="anthropic:claude-code"
                class="mt-1 w-full px-3 py-2 text-sm border border-calm-2 rounded-md font-mono focus:border-brand-harmony"
                data-testid="rc-scope-key"
              >
              <datalist id="rc-scope-key-options">
                <option v-for="k in scopeKeySuggestions" :key="k" :value="k" />
              </datalist>
            </div>
            <div>
              <label for="rc-region" class="text-[12px] font-semibold text-carbon">Region tier</label>
              <select
                id="rc-region"
                v-model="newRegionId"
                :disabled="!isOrgWide || !regionsData"
                class="mt-1 w-full px-3 py-2 text-sm border border-calm-2 rounded-md bg-white focus:border-brand-harmony disabled:bg-calm/30"
                data-testid="rc-region"
              >
                <option v-if="isOrgWide" value="">All regions (organisation card)</option>
                <option v-for="r in regionsData?.regions" :key="r.id" :value="r.id">{{ r.display_name }}</option>
              </select>
              <UiAuxFetchError
                :error="regionsError"
                label="regions"
                testid="rc-region-error"
                @retry="refreshRegions"
              />
              <p v-if="!isOrgWide" class="text-[11px] text-carbon-3 mt-1">
                Region admins create cards for their own region. Global cards need an Admin.
              </p>
            </div>
            <div v-if="newRegionId">
              <label for="rc-bu" class="text-[12px] font-semibold text-carbon">{{ BU_LABEL }} (optional)</label>
              <select
                id="rc-bu"
                v-model="newCouId"
                :disabled="!unitsData"
                class="mt-1 w-full px-3 py-2 text-sm border border-calm-2 rounded-md bg-white focus:border-brand-harmony disabled:bg-calm/30"
                data-testid="rc-bu"
              >
                <option value="">Whole region</option>
                <option v-for="u in regionUnits" :key="u.id" :value="u.id">{{ u.label }}</option>
              </select>
              <UiAuxFetchError
                :error="unitsError"
                :label="`${BU_LABEL}s`"
                testid="rc-bu-error"
                @retry="refreshUnits"
              />
              <p class="text-[11px] text-carbon-3 mt-1">
                A {{ BU_LABEL }} card prices the people in that {{ BU_LABEL }} before the region's card.
              </p>
            </div>
            <div>
              <label for="rc-from" class="text-[12px] font-semibold text-carbon">Effective from</label>
              <input
                id="rc-from"
                v-model="newFrom"
                type="date"
                class="mt-1 w-full px-3 py-2 text-sm border border-calm-2 rounded-md focus:border-brand-harmony"
                data-testid="rc-from"
              >
            </div>
            <div>
              <label for="rc-to" class="text-[12px] font-semibold text-carbon">Effective to (optional; the day it stops, not included)</label>
              <input
                id="rc-to"
                ref="toInput"
                v-model="newTo"
                aria-describedby="rc-to-help"
                type="date"
                class="mt-1 w-full px-3 py-2 text-sm border border-calm-2 rounded-md focus:border-brand-harmony"
                data-testid="rc-to"
              >
              <p id="rc-to-help" class="text-[11px] text-carbon-3 mt-1">Leave blank for no end date.</p>
            </div>
            <div>
              <label for="rc-basis" class="text-[12px] font-semibold text-carbon">Price type</label>
              <select
                id="rc-basis"
                v-model="newBasis"
                class="mt-1 w-full px-3 py-2 text-sm border border-calm-2 rounded-md bg-white focus:border-brand-harmony"
                data-testid="rc-basis"
              >
                <option value="list">List price</option>
                <option value="negotiated">Negotiated price</option>
                <option value="invoice-derived">From invoices</option>
              </select>
            </div>
            <div>
              <label for="rc-note" class="text-[12px] font-semibold text-carbon">Provenance note (optional)</label>
              <input
                id="rc-note"
                v-model="newNote"
                type="text"
                maxlength="200"
                placeholder="e.g. FY27 negotiated pricing"
                class="mt-1 w-full px-3 py-2 text-sm border border-calm-2 rounded-md focus:border-brand-harmony"
                data-testid="rc-note"
              >
            </div>
          </div>

          <div class="mt-4">
            <div class="flex items-center justify-between mb-1">
              <span class="text-[12px] font-semibold text-carbon">Lines (per-unit pricing)</span>
              <UiButton
                kind="ghost"
                size="sm"
                :disabled="newLines.length >= RATE_CARD_MAX_LINES"
                data-testid="rc-line-add"
                @click="addLine"
              >
                + Add line
              </UiButton>
            </div>
            <div
              class="grid grid-cols-[1fr_110px_120px_1fr_60px] gap-2 text-[11px] font-bold uppercase tracking-[1.2px] text-carbon-3 px-1"
            >
              <span>Unit</span><span>Per qty</span><span>Cost (USD)</span><span>Model (optional)</span><span />
            </div>
            <div
              v-for="(line, i) in newLines"
              :key="i"
              class="grid grid-cols-[1fr_110px_120px_1fr_60px] gap-2 mt-1.5 items-center"
              :data-testid="`rc-line-${i}`"
            >
              <input
                v-model="line.unit"
                type="text"
                placeholder="input"
                class="px-2 py-1.5 text-sm border border-calm-2 rounded-md font-mono focus:border-brand-harmony"
                :data-testid="`rc-line-unit-${i}`"
                @input="linesTouched = true"
              >
              <input
                v-model="line.qty"
                type="text"
                inputmode="numeric"
                placeholder="1000000"
                class="px-2 py-1.5 text-sm border border-calm-2 rounded-md font-mono focus:border-brand-harmony"
                :data-testid="`rc-line-qty-${i}`"
                @input="linesTouched = true"
              >
              <input
                v-model="line.cost"
                type="text"
                inputmode="decimal"
                placeholder="3.00"
                class="px-2 py-1.5 text-sm border border-calm-2 rounded-md font-mono focus:border-brand-harmony"
                :data-testid="`rc-line-cost-${i}`"
                @input="linesTouched = true"
              >
              <input
                v-model="line.model"
                type="text"
                placeholder="any model"
                class="px-2 py-1.5 text-sm border border-calm-2 rounded-md font-mono focus:border-brand-harmony"
                :data-testid="`rc-line-model-${i}`"
                @input="linesTouched = true"
              >
              <UiButton
                kind="ghost"
                size="sm"
                :disabled="newLines.length <= 1"
                :data-testid="`rc-line-remove-${i}`"
                @click="removeLine(i)"
              >
                ✕
              </UiButton>
            </div>
            <p class="text-[11px] text-carbon-3 mt-2">
              Cost is per the stated quantity of units (e.g. $3.00 per 1,000,000 input tokens). Lines can't be
              edited after creation. A price change is a new card.
            </p>
          </div>

          <RateCardPreview v-if="draftValid" :preview="preview" :loading="previewLoading" :error="previewError" />

          <p v-if="createErrorMsg" class="text-xs text-rag-red mt-3" data-testid="rate-card-create-error" role="alert">
            {{ createErrorMsg }}
          </p>

          <div class="flex justify-end gap-2 mt-5">
            <UiButton kind="ghost" data-testid="rate-card-create-cancel" @click="showCreate = false">Cancel</UiButton>
            <UiButton kind="primary" :disabled="!canSubmit" data-testid="rc-submit" @click="createCard">
              {{ saving ? 'Creating…' : 'Create rate card' }}
            </UiButton>
          </div>
        </div>
      </div>
    </div>
  </div>
  <div v-else class="max-w-[1600px] mx-auto px-10 py-16 text-center" data-admin-page="/admin/rate-cards">
    <div class="text-lg font-bold text-carbon">Admin access required.</div>
  </div>
</template>
