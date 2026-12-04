<script setup lang="ts">
import { computed, ref, watch } from 'vue'
import UiButton from '../ui/Button.vue'
import { useModalA11y } from '../../composables/useModalA11y'
import { ROLE_CAPABILITIES, SELECTABLE_ROLES, roleLabel, roleWithArticle, type Role } from '#shared/auth/roles'
import { BU_LABEL } from '#shared/reports/vocabulary'

export interface PanelTeammate {
  id: string
  email: string
  displayName: string | null
  role: Role
  regionId: string
  regionName: string
  orgUnitId: string
  orgUnitName: string
}

export interface PanelChanges {
  role?: Role
  orgUnitId?: string
  regionId?: string
}

interface Option {
  id: string
  display_name: string
}

const props = defineProps<{
  open: boolean
  row: PanelTeammate | null
  isSelf: boolean
  orgUnits: Option[]
  orgUnitsFailed: boolean
  regions: Option[] | null
  regionsFailed: boolean
  canMoveRegion: boolean
  saving: boolean
  signingOut: boolean
  error: string | null
}>()
const emit = defineEmits<{
  close: []
  save: [changes: PanelChanges]
  'sign-out': []
}>()

const roleDraft = ref<Role>('developer')
const unitDraft = ref('')
const regionDraft = ref('')

watch(
  () => [props.open, props.row] as const,
  ([isOpen, row]) => {
    if (!isOpen || !row) return
    roleDraft.value = row.role
    unitDraft.value = row.orgUnitId
    regionDraft.value = row.regionId
  },
  { immediate: true },
)

const rowUnitId = computed(() => props.row?.orgUnitId ?? '')
const who = computed(() => props.row?.displayName?.trim() || props.row?.email || '')

const roleOptions = computed<Role[]>(() => {
  const current = props.row?.role
  return current && !SELECTABLE_ROLES.includes(current) ? [...SELECTABLE_ROLES, current] : [...SELECTABLE_ROLES]
})

const regionChanging = computed(() => !!props.row && regionDraft.value !== props.row.regionId)
const roleChanging = computed(() => !!props.row && roleDraft.value !== props.row.role)
const unitChanging = computed(() => !!props.row && !regionChanging.value && unitDraft.value !== props.row.orgUnitId)

const unitName = computed(() => props.orgUnits.find((u) => u.id === unitDraft.value)?.display_name ?? '')
const regionName = computed(() => props.regions?.find((r) => r.id === regionDraft.value)?.display_name ?? '')

const canSave = computed(
  () =>
    !props.saving &&
    (roleChanging.value || regionChanging.value || (unitChanging.value && !!unitName.value)),
)

function save() {
  if (!canSave.value) return
  emit('save', {
    ...(roleChanging.value ? { role: roleDraft.value } : {}),
    ...(unitChanging.value ? { orgUnitId: unitDraft.value } : {}),
    ...(regionChanging.value ? { regionId: regionDraft.value } : {}),
  })
}

const dialogEl = ref<HTMLElement | null>(null)
const firstEl = ref<HTMLElement | null>(null)
useModalA11y({
  isOpen: () => props.open,
  dialogEl,
  firstField: firstEl,
  onClose: () => emit('close'),
})
</script>

<template>
  <div
    v-if="open && row"
    class="fixed inset-0 z-50 flex justify-end bg-carbon/40"
    data-testid="teammate-panel-overlay"
    @click.self="emit('close')"
  >
    <div
      ref="dialogEl"
      class="w-full max-w-md bg-white shadow-xl h-full overflow-y-auto"
      role="dialog"
      aria-modal="true"
      aria-labelledby="teammate-panel-title"
      data-testid="teammate-panel"
    >
      <div class="px-6 py-4 border-b border-calm-2 flex items-start justify-between gap-4">
        <div class="min-w-0">
          <p class="text-xs font-bold uppercase tracking-[1.4px] text-brand-harmony">Teammate</p>
          <h2 id="teammate-panel-title" class="text-lg font-bold text-carbon mt-0.5 truncate">{{ who }}</h2>
          <p v-if="row.displayName?.trim()" class="text-[12px] text-carbon-3 truncate">{{ row.email }}</p>
        </div>
        <UiButton kind="ghost" size="sm" data-testid="teammate-panel-close" @click="emit('close')">Close</UiButton>
      </div>

      <div class="px-6 py-4 space-y-4">
        <div>
          <label for="teammate-panel-role" class="text-[12px] font-semibold text-carbon">Role</label>
          <select
            id="teammate-panel-role"
            ref="firstEl"
            v-model="roleDraft"
            :disabled="isSelf"
            class="mt-1 w-full px-3 py-2 text-sm border border-calm-2 rounded-md bg-white disabled:bg-calm/40 disabled:cursor-not-allowed"
            data-testid="teammate-panel-role"
          >
            <option v-for="r in roleOptions" :key="r" :value="r">{{ roleLabel(r) }}</option>
          </select>
          <p v-if="isSelf" class="text-[11px] text-carbon-3 mt-1" data-testid="teammate-panel-self-note">
            You cannot change your own role. Have another Admin do it.
          </p>
        </div>

        <div>
          <label for="teammate-panel-unit" class="text-[12px] font-semibold text-carbon">{{ BU_LABEL }}</label>
          <select
            v-if="orgUnits.length"
            id="teammate-panel-unit"
            v-model="unitDraft"
            :disabled="regionChanging"
            class="mt-1 w-full px-3 py-2 text-sm border border-calm-2 rounded-md bg-white disabled:bg-calm/40 disabled:cursor-not-allowed"
            data-testid="teammate-panel-unit"
          >
            <option v-if="!orgUnits.some((u) => u.id === rowUnitId)" :value="rowUnitId">
              {{ row.orgUnitName }}
            </option>
            <option v-for="u in orgUnits" :key="u.id" :value="u.id">{{ u.display_name }}</option>
          </select>
          <p v-else class="mt-1 text-sm text-carbon-2" data-testid="teammate-panel-unit-static">
            {{ row.orgUnitName }}
            <span v-if="orgUnitsFailed" class="text-[11px] font-semibold text-brand-hunger">
              The {{ BU_LABEL }} list could not be loaded, so this teammate cannot be moved.
            </span>
          </p>
          <p v-if="regionChanging" class="text-[11px] text-carbon-3 mt-1">
            Choose a {{ BU_LABEL }} after the region move: they land unplaced in the new region.
          </p>
        </div>

        <div v-if="canMoveRegion">
          <label for="teammate-panel-region" class="text-[12px] font-semibold text-carbon">Region</label>
          <select
            v-if="regions && !regionsFailed"
            id="teammate-panel-region"
            v-model="regionDraft"
            class="mt-1 w-full px-3 py-2 text-sm border border-calm-2 rounded-md bg-white"
            data-testid="teammate-panel-region"
          >
            <option v-for="r in regions" :key="r.id" :value="r.id">{{ r.display_name }}</option>
          </select>
          <p v-else class="mt-1 text-[11px] font-semibold text-brand-hunger" data-testid="teammate-panel-region-unavailable">
            The region list could not be loaded, so this teammate cannot be re-homed.
          </p>
        </div>
        <div v-else>
          <p class="text-[12px] font-semibold text-carbon">Region</p>
          <p class="mt-1 text-sm text-carbon-2">{{ row.regionName }}</p>
        </div>

        <div
          v-if="roleChanging || unitChanging || regionChanging"
          class="rounded-md bg-brand-harmony-sheer/40 px-3 py-3 text-[12px] text-carbon space-y-2"
          data-testid="teammate-panel-effects"
        >
          <p class="font-semibold">What Save will do</p>
          <p v-if="roleChanging" data-testid="teammate-panel-effect-role">
            Makes {{ who }} {{ roleWithArticle(roleDraft) }} (today {{ roleWithArticle(row.role) }}).
            <template v-if="ROLE_CAPABILITIES[roleDraft]">{{ ROLE_CAPABILITIES[roleDraft] }}</template>
            They are signed out and sign in again with the new role.
          </p>
          <p v-if="unitChanging" data-testid="teammate-panel-effect-unit">
            Moves {{ who }} to {{ unitName }}. Reports by {{ BU_LABEL }} will show {{ who }}'s spend, past and future,
            under {{ unitName }}. Spend tagged to a project stays with that project's {{ BU_LABEL }}. Their devices move with them.
          </p>
          <p v-if="regionChanging" data-testid="teammate-panel-effect-region">
            Moves {{ who }} to {{ regionName }}. They are signed out and sign in again into {{ regionName }},
            unplaced there until you place them in a {{ BU_LABEL }}. Their devices move with them.
          </p>
          <p class="text-carbon-2">The audit trail records each change under your name.</p>
        </div>

        <p v-else class="text-[12px] text-carbon-3" data-testid="teammate-panel-effects-hint">
          Change the role, {{ BU_LABEL }} or region above and this panel says what Save will do before you press it.
        </p>

        <p v-if="error" class="text-xs text-rag-red" role="alert" data-testid="teammate-panel-error">{{ error }}</p>

        <div class="flex items-center justify-between gap-2 pt-2">
          <UiButton
            kind="ghost"
            size="sm"
            :disabled="signingOut"
            :title="isSelf
              ? 'Sign yourself out of all devices. Asks first.'
              : 'Sign out of all devices: ends this teammate\'s existing sessions.'"
            data-testid="teammate-panel-signout"
            @click="emit('sign-out')"
          >
            {{ signingOut ? 'Signing out...' : 'Sign out of all devices' }}
          </UiButton>
          <div class="flex gap-2">
            <UiButton kind="ghost" data-testid="teammate-panel-cancel" @click="emit('close')">Cancel</UiButton>
            <UiButton kind="primary" :disabled="!canSave" data-testid="teammate-panel-save" @click="save">
              {{ saving ? 'Saving...' : 'Save' }}
            </UiButton>
          </div>
        </div>
      </div>
    </div>
  </div>
</template>
