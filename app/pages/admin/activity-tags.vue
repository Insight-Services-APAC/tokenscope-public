<script setup lang="ts">

import AdminResultToast from '../../components/admin/AdminResultToast.vue'
import { useResultToast } from '../../composables/useResultToast'
import { computed, ref, watch } from 'vue'
import { consola } from 'consola'
import AdminDataTable from '../../components/admin/AdminDataTable.vue'
import { activityTagLabel, regionName } from '#shared/admin/names'
definePageMeta({ layout: 'admin', middleware: 'admin' })

interface TagRow extends Record<string, unknown> {
  id: string
  region_id: string | null
  label: string
  is_standard: boolean
  sort_order: number
  is_active: boolean
  part: 'build' | 'support' | null
  scope: 'global' | 'region'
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
const { data: capabilities } = useLazyFetch<{ features?: string[] } | null>('/api/v1/me/capabilities', {
  key: 'me-capabilities',
  server: false,
  default: () => null,
})
const showPart = computed(() => capabilities.value?.features?.includes('agent-cost') === true)
const PART_OPTIONS = [
  { value: '', label: 'Not given' },
  { value: 'build', label: 'Building and changing' },
  { value: 'support', label: 'Supporting and running' },
] as const

const {
  data: regionsData,
  error: regionsError,
  refresh: refreshRegions,
} = useLazyFetch<{ regions: { id: string; code: string; display_name: string }[] } | null>(
  '/api/v1/admin/regions',
  { server: false, default: () => null },
)
const viewRegionId = ref('')
watch(regionId, (r) => { if (!viewRegionId.value && r) viewRegionId.value = r }, { immediate: true })

const scopeRegion = computed(() =>
  isOrgWide.value ? (viewRegionId.value || regionId.value) : regionId.value,
)
const listUrl = computed(() =>
  scopeRegion.value ? `/api/v1/admin/activity-types?region_id=${scopeRegion.value}` : '',
)

const { data, error, refresh } = useLazyFetch<{ region_id: string; activity_types: TagRow[] } | null>(
  () => listUrl.value,
  {
    key: 'admin-activity-tags-list',
    server: false,
    default: () => null,
    immediate: !!regionId.value,
    watch: [listUrl],
  },
)
const skeleton = computed(() => !error.value && data.value == null)

function canEdit(row: TagRow): boolean {
  return isOrgWide.value || row.scope === 'region'
}

const { toast, flashToast, dismissToast } = useResultToast()

const scopeRegionName = computed(() => {
  const r = regionsData.value?.regions.find((x) => x.id === scopeRegion.value)
  return r ? regionName(r) : 'this region'
})

const newLabel = ref('')
const newSort = ref<number | null>(null)
const adding = ref(false)
async function addTag() {
  const label = newLabel.value.trim()
  if (!label || !scopeRegion.value) return
  adding.value = true
  try {
    await $fetch('/api/v1/admin/activity-types', {
      method: 'POST',
      body: {
        region_id: scopeRegion.value,
        label,
        ...(newSort.value !== null && newSort.value !== undefined ? { sort_order: newSort.value } : {}),
      },
    })
    newLabel.value = ''
    newSort.value = null
    flashToast('ok', `Added activity tag '${activityTagLabel(label)}' to ${scopeRegionName.value} as a non-standard tag.`)
    await refresh()
  } catch (err) {
    flashToast('err', apiErrorDetail(err, 'Add refused.'))
    consola.warn('activity-tag add failed', err)
  } finally {
    adding.value = false
  }
}

const editingId = ref<string | null>(null)
const editLabel = ref('')
function startEdit(row: TagRow) {
  editingId.value = row.id
  editLabel.value = row.label
}
function cancelEdit() {
  editingId.value = null
  editLabel.value = ''
}
const mutating = ref<Set<string>>(new Set())
function markBusy(id: string, busy: boolean) {
  const next = new Set(mutating.value)
  if (busy) next.add(id)
  else next.delete(id)
  mutating.value = next
}
async function saveEdit(row: TagRow) {
  const label = editLabel.value.trim()
  if (!label || label === row.label) {
    cancelEdit()
    return
  }
  markBusy(row.id, true)
  try {
    await $fetch(`/api/v1/admin/activity-types/${row.id}`, { method: 'PATCH', body: { label } })
    flashToast('ok', `Renamed to '${label}'.`)
    cancelEdit()
    await refresh()
  } catch (err) {
    flashToast('err', apiErrorDetail(err, 'Rename refused.'))
    consola.warn('activity-tag rename failed', err)
  } finally {
    markBusy(row.id, false)
  }
}

async function toggleActive(row: TagRow) {
  const next = !row.is_active
  markBusy(row.id, true)
  try {
    await $fetch(`/api/v1/admin/activity-types/${row.id}`, { method: 'PATCH', body: { is_active: next } })
    flashToast('ok', next ? `Reactivated '${row.label}'.` : `Deactivated '${row.label}' — hidden from the picker.`)
    await refresh()
  } catch (err) {
    flashToast('err', apiErrorDetail(err, 'Toggle refused.'))
    consola.warn('activity-tag toggle failed', err)
  } finally {
    markBusy(row.id, false)
  }
}

async function setPart(row: TagRow, value: string) {
  const part = value === '' ? null : value
  if (part === row.part) return
  markBusy(row.id, true)
  try {
    await $fetch(`/api/v1/admin/activity-types/${row.id}`, { method: 'PATCH', body: { part } })
    flashToast('ok', `Saved the part of an agent's life for '${row.label}'.`)
    await refresh()
  } catch (err) {
    flashToast('err', apiErrorDetail(err, 'Save refused.'))
    consola.warn('activity-tag part failed', err)
    await refresh()
  } finally {
    markBusy(row.id, false)
  }
}

async function setSort(row: TagRow, value: string) {
  const sort = Number(value)
  if (!Number.isInteger(sort) || sort < 0 || sort === row.sort_order) return
  markBusy(row.id, true)
  try {
    await $fetch(`/api/v1/admin/activity-types/${row.id}`, { method: 'PATCH', body: { sort_order: sort } })
    flashToast('ok', `Reordered '${row.label}'.`)
    await refresh()
  } catch (err) {
    flashToast('err', apiErrorDetail(err, 'Reorder refused.'))
    consola.warn('activity-tag reorder failed', err)
  } finally {
    markBusy(row.id, false)
  }
}

const GUIDANCE_MAX = 4000
const guidanceUrl = computed(() =>
  scopeRegion.value ? `/api/v1/admin/activity-types/guidance?region_id=${scopeRegion.value}` : '',
)
const { data: guidanceData, error: guidanceError, refresh: refreshGuidance } = useLazyFetch<{ region_id: string; body: string } | null>(
  () => guidanceUrl.value,
  {
    key: 'admin-tagging-guidance',
    server: false,
    default: () => null,
    immediate: !!regionId.value,
    watch: [guidanceUrl],
  },
)
const guidanceText = ref('')
const guidanceSaved = ref('')
const guidanceStatus = ref<'idle' | 'saving' | 'saved' | 'error'>('idle')
const guidanceMessage = ref('')
// why(invariant): the text on screen belongs to one region, the one the server returned it for; a save is bound to that region, and switching region discards the text and any save still in flight.
const guidanceRegion = ref('')
watch(scopeRegion, () => {
  guidanceRegion.value = ''
  guidanceText.value = ''
  guidanceSaved.value = ''
  guidanceStatus.value = 'idle'
  guidanceMessage.value = ''
})
watch(guidanceData, (d) => {
  if (!d || d.region_id !== scopeRegion.value) return
  guidanceRegion.value = d.region_id
  guidanceText.value = d.body ?? ''
  guidanceSaved.value = d.body ?? ''
  guidanceStatus.value = 'idle'
  guidanceMessage.value = ''
}, { immediate: true })
const guidanceReady = computed(() => guidanceRegion.value !== '' && guidanceRegion.value === scopeRegion.value)
const guidanceDirty = computed(() => guidanceText.value !== guidanceSaved.value)
const guidanceOver = computed(() => guidanceText.value.length > GUIDANCE_MAX)
async function saveGuidance() {
  const target = guidanceRegion.value
  if (!guidanceReady.value || guidanceOver.value || guidanceStatus.value === 'saving') return
  guidanceStatus.value = 'saving'
  guidanceMessage.value = ''
  try {
    const out = await $fetch<{ body: string }>('/api/v1/admin/activity-types/guidance', {
      method: 'PUT',
      body: { region_id: target, body: guidanceText.value },
    })
    if (guidanceRegion.value !== target) return
    guidanceText.value = out.body
    guidanceSaved.value = out.body
    guidanceStatus.value = 'saved'
    guidanceMessage.value = out.body === '' ? 'Tagging guidance cleared.' : 'Tagging guidance saved.'
  } catch (err) {
    if (guidanceRegion.value !== target) return
    guidanceStatus.value = 'error'
    guidanceMessage.value = apiErrorDetail(err, 'Save refused.')
    consola.warn('tagging guidance save failed', err)
  }
}

const showSort = computed(() => (data.value?.activity_types ?? []).some((t) => Number(t.sort_order) > 0))
const showStandard = computed(() => (data.value?.activity_types ?? []).some((t) => t.is_standard))
const columns = computed(() => [
  { key: 'label', label: 'Label' },
  { key: 'scope', label: 'Scope' },
  ...(showStandard.value ? [{ key: 'is_standard', label: 'Standard' }] : []),
  { key: 'is_active', label: 'Active' },
  ...(showSort.value ? [{ key: 'sort_order', label: 'Sort' }] : []),
  ...(showPart.value ? [{ key: 'part', label: "Part of an agent's life" }] : []),
  { key: 'actions', label: 'Actions' },
])

function asRow(row: Record<string, unknown>): TagRow {
  return row as unknown as TagRow
}
</script>

<template>
  <div v-if="isAdmin" class="max-w-[1600px] mx-auto px-10 py-8 pb-20" data-testid="admin-activity-tags" data-admin-page="/admin/activity-tags">
    <UiPageHead
      eyebrow="Organisation"
      title="Activity tags"
      sub="The activity vocabulary the picker suggests. Add your region's own tags, rename, reorder, or deactivate to hide one."
    >
      <template v-if="isOrgWide" #actions>
        <div>
          <select
            v-model="viewRegionId"
            :disabled="!regionsData"
            class="px-3 py-2 text-sm border border-calm-2 rounded-md bg-white disabled:bg-calm/40 disabled:cursor-not-allowed"
            data-testid="admin-activity-tags-region-view"
            :title="regionsError ? 'The region list could not be loaded.' : 'Browse activity tags in another region'"
          >
            <option v-for="r in regionsData?.regions" :key="r.id" :value="r.id">{{ regionName(r) }}</option>
          </select>
          <UiAuxFetchError
            :error="regionsError"
            label="regions"
            testid="admin-activity-tags-regions-error"
            @retry="refreshRegions"
          />
        </div>
      </template>
    </UiPageHead>

    <AdminResultToast :toast="toast" testid="admin-activity-tags-toast" @dismiss="dismissToast" />

    <p v-if="showPart" class="text-sm text-carbon-2 mb-4" data-testid="activity-tag-part-hint">
      An agent's project shows its cost in parts. Say which part each kind of work belongs to; a kind with no part shows as "kind of work not given".
    </p>

    <UiCard class="mb-5">
      <form class="flex flex-wrap items-end gap-3" data-testid="activity-tag-add-form" @submit.prevent="addTag">
        <div>
          <label class="block text-[11px] font-bold uppercase tracking-[1.2px] text-carbon-3 mb-1.5">New tag label</label>
          <input
            v-model="newLabel"
            type="text"
            maxlength="64"
            placeholder="e.g. spike"
            class="px-3 py-2 text-sm border border-calm-2 rounded-md focus:border-brand-harmony min-w-[220px]"
            data-testid="activity-tag-new-label"
          >
        </div>
        <div>
          <label class="block text-[11px] font-bold uppercase tracking-[1.2px] text-carbon-3 mb-1.5">Sort</label>
          <input
            v-model.number="newSort"
            type="number"
            min="0"
            placeholder="0"
            class="px-3 py-2 text-sm border border-calm-2 rounded-md focus:border-brand-harmony w-24"
            data-testid="activity-tag-new-sort"
          >
        </div>
        <UiButton
          kind="primary"
          size="sm"
          type="submit"
          :disabled="adding || !newLabel.trim()"
          data-testid="activity-tag-add"
        >
          {{ adding ? 'Adding…' : '+ Add region tag' }}
        </UiButton>
      </form>
    </UiCard>

    <UiCard class="mb-5" data-testid="tagging-guidance">
      <form @submit.prevent="saveGuidance">
        <label for="tagging-guidance-text" class="block text-sm font-bold text-carbon mb-1">Tagging guidance</label>
        <p id="tagging-guidance-hint" class="text-sm text-carbon-2 mb-2">
          Shown to people in their AI tool next to the activity types of {{ scopeRegionName }}. Plain text, no formatting.
        </p>
        <UiFetchErrorBanner v-if="guidanceError" :error="guidanceError" label="tagging guidance" @retry="refreshGuidance" />
        <textarea
          id="tagging-guidance-text"
          v-model="guidanceText"
          rows="6"
          aria-describedby="tagging-guidance-hint tagging-guidance-count"
          :aria-invalid="guidanceOver ? 'true' : 'false'"
          :disabled="guidanceStatus === 'saving' || !guidanceReady"
          class="w-full px-3 py-2 text-sm border border-calm-2 rounded-md focus:border-brand-harmony"
          data-testid="tagging-guidance-text"
          @input="guidanceStatus = 'idle'"
        />
        <div class="flex flex-wrap items-center gap-3 mt-2">
          <UiButton
            kind="primary"
            size="sm"
            type="submit"
            :disabled="guidanceStatus === 'saving' || !guidanceReady || !guidanceDirty || guidanceOver"
            data-testid="tagging-guidance-save"
          >
            {{ guidanceStatus === 'saving' ? 'Saving…' : 'Save guidance' }}
          </UiButton>
          <span
            id="tagging-guidance-count"
            class="text-xs"
            :class="guidanceOver ? 'text-red-700 font-bold' : 'text-carbon-3'"
            data-testid="tagging-guidance-count"
          >
            {{ guidanceText.length }} / {{ GUIDANCE_MAX }} characters
          </span>
          <span
            role="status"
            class="text-sm"
            :class="guidanceStatus === 'error' ? 'text-red-700' : 'text-carbon-2'"
            data-testid="tagging-guidance-status"
          >{{ guidanceMessage }}</span>
        </div>
      </form>
    </UiCard>

    <UiFetchErrorBanner v-if="error" :error="error" label="activity tags" @retry="refresh" />
    <AdminDataTable
      v-else
      :rows="data?.activity_types ?? []"
      :columns="columns"
      :loading="skeleton"
      empty-headline="No activity tags"
      empty-sub="No global or region activity tags on file."
    >
      <template #row="{ row }">
        <tr
          :data-testid="`activity-tag-row-${asRow(row).id}`"
          class="hover:bg-brand-harmony-sheer/30"
          :class="{ 'opacity-60': !asRow(row).is_active }"
        >
          <td class="px-5 py-3 text-sm">
            <div v-if="editingId === asRow(row).id" class="flex items-center gap-2">
              <input
                v-model="editLabel"
                type="text"
                maxlength="64"
                class="px-2 py-1 text-sm border border-brand-harmony rounded-md"
                :data-testid="`activity-tag-edit-input-${asRow(row).id}`"
                @keyup.enter="saveEdit(asRow(row))"
                @keyup.esc="cancelEdit()"
              >
              <UiButton
                kind="primary"
                size="sm"
                :disabled="mutating.has(asRow(row).id)"
                :data-testid="`activity-tag-edit-save-${asRow(row).id}`"
                @click="saveEdit(asRow(row))"
              >
                Save
              </UiButton>
              <UiButton kind="ghost" size="sm" :data-testid="`activity-tag-edit-cancel-${asRow(row).id}`" @click="cancelEdit()">
                Cancel
              </UiButton>
            </div>
            <span v-else class="text-carbon font-medium">{{ activityTagLabel(asRow(row).label) }}</span>
          </td>
          <td class="px-5 py-3 text-sm">
            <UiBadge :kind="asRow(row).scope === 'global' ? 'vision' : 'harmony'">
              {{ asRow(row).scope === 'global' ? 'Global' : 'Region' }}
            </UiBadge>
          </td>
          <td v-if="showStandard" class="px-5 py-3 text-sm text-carbon-2">{{ asRow(row).is_standard ? 'Yes' : 'No' }}</td>
          <td class="px-5 py-3 text-sm">
            <UiBadge v-if="asRow(row).is_active" kind="rag-green">Active</UiBadge>
            <UiBadge v-else kind="neutral">Inactive</UiBadge>
          </td>
          <td v-if="showSort" class="px-5 py-3 text-sm">
            <input
              v-if="canEdit(asRow(row))"
              type="number"
              min="0"
              :value="asRow(row).sort_order"
              :disabled="mutating.has(asRow(row).id)"
              class="w-20 px-2 py-1 text-sm border border-calm-2 rounded-md focus:border-brand-harmony"
              :data-testid="`activity-tag-sort-${asRow(row).id}`"
              @change="setSort(asRow(row), ($event.target as HTMLInputElement).value)"
            >
            <span v-else class="text-carbon-3 font-mono">{{ asRow(row).sort_order }}</span>
          </td>
          <td v-if="showPart" class="px-5 py-3 text-sm">
            <select
              v-if="canEdit(asRow(row))"
              :value="asRow(row).part ?? ''"
              :disabled="mutating.has(asRow(row).id)"
              :aria-label="`Part of an agent's life for ${asRow(row).label}`"
              class="px-2 py-1 text-sm border border-calm-2 rounded-md bg-white focus:border-brand-harmony"
              :data-testid="`activity-tag-part-${asRow(row).id}`"
              @change="setPart(asRow(row), ($event.target as HTMLSelectElement).value)"
            >
              <option v-for="o in PART_OPTIONS" :key="o.value" :value="o.value">{{ o.label }}</option>
            </select>
            <span v-else class="text-carbon-2">
              {{ PART_OPTIONS.find((o) => o.value === (asRow(row).part ?? ''))?.label }}
            </span>
          </td>
          <td class="px-5 py-3 text-sm whitespace-nowrap">
            <div v-if="canEdit(asRow(row))" class="flex items-center justify-end gap-2">
              <UiButton
                v-if="editingId !== asRow(row).id"
                kind="ghost"
                size="sm"
                :disabled="mutating.has(asRow(row).id)"
                :data-testid="`activity-tag-rename-${asRow(row).id}`"
                @click="startEdit(asRow(row))"
              >
                Rename
              </UiButton>
              <UiButton
                kind="ghost"
                size="sm"
                :disabled="mutating.has(asRow(row).id)"
                :data-testid="`activity-tag-toggle-${asRow(row).id}`"
                :title="asRow(row).is_active ? 'Deactivate — hides this tag from the picker' : 'Reactivate'"
                @click="toggleActive(asRow(row))"
              >
                {{ mutating.has(asRow(row).id) ? '…' : (asRow(row).is_active ? 'Deactivate' : 'Reactivate') }}
              </UiButton>
            </div>
            <span
              v-else
              class="text-[11px] text-carbon-3 italic cursor-help"
              title="Global standard tags can only be managed by an Admin."
              :data-testid="`activity-tag-readonly-${asRow(row).id}`"
            >
              read-only
            </span>
          </td>
        </tr>
      </template>
    </AdminDataTable>
  </div>
  <div v-else class="max-w-[1600px] mx-auto px-10 py-16 text-center" data-admin-page="/admin/activity-tags">
    <div class="text-lg font-bold text-carbon">Admin access required.</div>
  </div>
</template>
