<script setup lang="ts">
import { computed, ref, watch } from 'vue'
import UiButton from '../ui/Button.vue'
import { apiErrorDetail } from '../../composables/useApiError'
import { useModalA11y } from '../../composables/useModalA11y'
import { BU_LABEL } from '#shared/reports/vocabulary'

interface RegionOption {
  id: string
  display_name: string
}

interface MoveResult {
  teammate_id: string
  status: 'moved' | 'noop' | 'failed'
  reason?: string
}

const props = defineProps<{
  open: boolean
  teammateIds: string[]
  regions: RegionOption[]
  labelFor: (teammateId: string) => string
}>()
const emit = defineEmits<{
  close: []
  moved: [summary: { moved: number; noop: number; regionName: string; movedIds: string[] }]
  partial: [
    summary: { moved: number; noop: number; failed: number; regionName: string; movedIds: string[]; failedIds: string[] },
  ]
}>()

const targetId = ref('')
const saving = ref(false)
const error = ref<string | null>(null)
const failures = ref<MoveResult[]>([])

const targetName = computed(
  () => props.regions.find((r) => r.id === targetId.value)?.display_name ?? 'that region',
)

watch(
  () => props.open,
  (isOpen) => {
    if (!isOpen) return
    targetId.value = ''
    error.value = null
    failures.value = []
  },
  { immediate: true },
)

const dialogEl = ref<HTMLElement | null>(null)
const targetEl = ref<HTMLSelectElement | null>(null)
useModalA11y({
  isOpen: () => props.open,
  dialogEl,
  firstField: targetEl,
  onClose: () => emit('close'),
})

async function submit() {
  if (!targetId.value || !props.teammateIds.length) return
  saving.value = true
  error.value = null
  failures.value = []
  try {
    const res = await $fetch<{
      moved: number
      noop: number
      failed: number
      results: MoveResult[]
    }>('/api/v1/admin/users/bulk-region', {
      method: 'POST',
      body: { teammate_ids: props.teammateIds, region_id: targetId.value },
    })
    const noop = res.noop ?? 0
    const movedIds = res.results.filter((r) => r.status === 'moved').map((r) => r.teammate_id)
    if (res.failed > 0) {
      failures.value = res.results.filter((r) => r.status === 'failed')
      error.value = `${res.moved} moved${noop ? `, ${noop} already there` : ''}, ${res.failed} refused. The moves below did not happen; everything else did.`
      emit('partial', {
        moved: res.moved,
        noop,
        failed: res.failed,
        regionName: targetName.value,
        movedIds,
        failedIds: failures.value.map((f) => f.teammate_id),
      })
      return
    }
    emit('moved', { moved: res.moved, noop, regionName: targetName.value, movedIds })
  } catch (e: unknown) {
    error.value = apiErrorDetail(e, 'Region move failed')
  } finally {
    saving.value = false
  }
}
</script>

<template>
  <div
    v-if="open"
    class="fixed inset-0 z-50 flex items-center justify-center bg-carbon/40 p-4"
    data-testid="bulk-region-overlay"
    @click.self="emit('close')"
  >
    <div
      ref="dialogEl"
      class="w-full max-w-lg bg-white rounded-xl shadow-xl max-h-[85vh] overflow-y-auto"
      role="dialog"
      aria-modal="true"
      aria-labelledby="bulk-region-title"
      data-testid="bulk-region-dialog"
    >
      <div class="px-6 py-4 border-b border-calm-2 flex items-start justify-between gap-4">
        <div>
          <p class="text-xs font-bold uppercase tracking-[1.4px] text-brand-harmony">Move to region</p>
          <h2 id="bulk-region-title" class="text-lg font-bold text-carbon mt-0.5">
            {{ teammateIds.length }} {{ teammateIds.length === 1 ? 'teammate' : 'teammates' }}
          </h2>
        </div>
        <UiButton kind="ghost" size="sm" data-testid="bulk-region-close" @click="emit('close')">Close</UiButton>
      </div>

      <div class="px-6 py-4">
        <label for="bulk-region-target" class="text-[12px] font-semibold text-carbon">Region</label>
        <select
          id="bulk-region-target"
          ref="targetEl"
          v-model="targetId"
          class="mt-1 w-full px-3 py-2 text-sm border border-calm-2 rounded-md bg-white focus:border-brand-harmony"
          data-testid="bulk-region-target"
        >
          <option value="">Choose a region...</option>
          <option v-for="r in regions" :key="r.id" :value="r.id">{{ r.display_name }}</option>
        </select>

        <p class="mt-3 text-[12px] text-carbon" data-testid="bulk-region-explainer">
          Each person is signed out and signs in again into {{ targetName }}, unplaced there until you
          place them in a {{ BU_LABEL }}. Their devices move with them. People already in {{ targetName }}
          are left as they are. The audit trail records each move under your name.
        </p>

        <p v-if="error" class="text-xs text-rag-red mt-3" data-testid="bulk-region-error" role="alert">{{ error }}</p>
        <ul
          v-if="failures.length"
          class="mt-2 border border-calm-2 rounded-md divide-y divide-calm-2 max-h-52 overflow-y-auto"
          data-testid="bulk-region-failures"
        >
          <li v-for="f in failures" :key="f.teammate_id" class="px-3 py-2">
            <div class="text-sm text-carbon truncate">{{ labelFor(f.teammate_id) }}</div>
            <div class="text-[11px] text-carbon-3">{{ f.reason }}</div>
          </li>
        </ul>

        <div class="flex justify-end gap-2 mt-5">
          <UiButton kind="ghost" data-testid="bulk-region-cancel" @click="emit('close')">Cancel</UiButton>
          <UiButton
            kind="primary"
            :disabled="saving || !targetId || !teammateIds.length"
            data-testid="bulk-region-submit"
            @click="submit"
          >
            {{ saving ? 'Moving...' : `Move ${teammateIds.length}` }}
          </UiButton>
        </div>
      </div>
    </div>
  </div>
</template>
