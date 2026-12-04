<script setup lang="ts">
import AdminResultToast from './AdminResultToast.vue'
import ConfirmActionDialog from './ConfirmActionDialog.vue'
import { focusIfLost } from '../../utils/focus-fallback'
import { useResultToast } from '../../composables/useResultToast'
import { nextTick, ref } from 'vue'
import UiCard from '../ui/Card.vue'
import UiEyebrow from '../ui/Eyebrow.vue'
import UiButton from '../ui/Button.vue'
import { apiErrorDetail } from '../../composables/useApiError'

export interface DirectoryExclusionRow {
  id: string
  pattern: string
  note: string | null
  created_at: string
}

defineProps<{
  rows: DirectoryExclusionRow[]
  orgWide: boolean
}>()

const emit = defineEmits<{ changed: [] }>()

const draftPattern = ref('')
const draftNote = ref('')
const busy = ref(false)
const { toast, flashToast: flash, dismissToast } = useResultToast()

async function add() {
  const pattern = draftPattern.value.trim()
  if (!pattern) return
  busy.value = true
  toast.value = null
  try {
    const res = await $fetch<{ pattern: string; matched_existing_count: number }>(
      '/api/v1/admin/directory-exclusions',
      { method: 'POST', body: { pattern, note: draftNote.value.trim() || undefined } },
    )
    draftPattern.value = ''
    draftNote.value = ''
    const warn =
      res.matched_existing_count > 0
        ? `. Heads up: it matches ${res.matched_existing_count} existing ${res.matched_existing_count === 1 ? 'teammate, who is' : 'teammates, who are'} now left out of the lists you pick people from. An administrator of the whole company can retire accounts that are no longer needed with the privileged account clean-up.`
        : ''
    flash('ok', `Added "${res.pattern}"${warn}`)
    emit('changed')
  } catch (e) {
    flash('err', apiErrorDetail(e, 'Could not add pattern.'))
  } finally {
    busy.value = false
  }
}

const pendingRemove = ref<DirectoryExclusionRow | null>(null)

function askRemove(row: DirectoryExclusionRow) {
  pendingRemove.value = row
}

async function confirmRemove() {
  const row = pendingRemove.value
  pendingRemove.value = null
  if (!row) return
  await remove(row)
  await nextTick()
  focusIfLost('[data-testid="exclusion-pattern-input"]')
}

async function remove(row: DirectoryExclusionRow) {
  busy.value = true
  toast.value = null
  try {
    await $fetch(`/api/v1/admin/directory-exclusions/${row.id}`, { method: 'DELETE' })
    flash('ok', `Removed "${row.pattern}"`)
    emit('changed')
  } catch (e) {
    flash('err', apiErrorDetail(e, 'Could not remove pattern.'))
  } finally {
    busy.value = false
  }
}
</script>

<template>
  <UiCard accent="harmony" data-testid="settings-directory-exclusions">
    <UiEyebrow>Directory</UiEyebrow>
    <h2 class="text-lg font-bold text-carbon mt-1 mb-1">Who to leave out</h2>
    <p class="text-xs text-carbon-3 mb-4 leading-relaxed">
      An account whose sign-in name matches one of these patterns is left out of the lists you pick people
      from, so it cannot be made an owner or a member. Use this to keep privileged or service accounts,
      such as an administrator's separate sign-in, from becoming teammates. A star (*) matches any text.
      A fresh install has no patterns, so nobody is left out. For Microsoft Entra, we recommend leaving
      out your privileged domain, for example
      <span class="font-mono">*@yourtenant.onmicrosoft.com</span>.
    </p>

    <AdminResultToast :toast="toast" testid="settings-exclusions-toast" @dismiss="dismissToast" />

    <ul v-if="rows.length" class="mb-4 border border-calm-2 rounded-md divide-y divide-calm-2" data-testid="exclusions-list">
      <li v-for="row in rows" :key="row.id" class="flex items-center gap-3 px-3 py-2">
        <div class="min-w-0 flex-1">
          <div class="text-sm font-mono text-carbon truncate">{{ row.pattern }}</div>
          <div v-if="row.note" class="text-[11px] text-carbon-3 truncate">{{ row.note }}</div>
        </div>
        <UiButton
          v-if="orgWide"
          kind="ghost"
          size="sm"
          :disabled="busy"
          :data-testid="`exclusion-remove-${row.id}`"
          @click="askRemove(row)"
        >
          Remove
        </UiButton>
      </li>
    </ul>
    <p v-else class="text-[12px] text-carbon-3 mb-4">No patterns yet. Every account in the directory, apart from guests, can be picked.</p>

    <div v-if="orgWide" class="flex flex-col gap-2 sm:flex-row sm:items-end">
      <div class="flex-1">
        <label for="exclusion-pattern" class="text-[12px] font-semibold text-carbon block mb-1">Sign-in name pattern</label>
        <input
          id="exclusion-pattern"
          v-model="draftPattern"
          type="text"
          placeholder="*@yourtenant.onmicrosoft.com"
          class="w-full px-3 py-2 text-sm border border-calm-2 rounded-md bg-white font-mono"
          data-testid="exclusion-pattern-input"
          @keyup.enter="add"
        >
      </div>
      <div class="flex-1">
        <label for="exclusion-note" class="text-[12px] font-semibold text-carbon block mb-1">Note (optional)</label>
        <input
          id="exclusion-note"
          v-model="draftNote"
          type="text"
          placeholder="Privileged administrator accounts"
          class="w-full px-3 py-2 text-sm border border-calm-2 rounded-md bg-white"
          data-testid="exclusion-note-input"
          @keyup.enter="add"
        >
      </div>
      <UiButton kind="primary" size="sm" :disabled="busy || !draftPattern.trim()" data-testid="exclusion-add" @click="add">
        Add
      </UiButton>
    </div>

    <ConfirmActionDialog
      :open="!!pendingRemove"
      eyebrow="Confirm removal"
      :title="pendingRemove ? `Remove the exclusion ${pendingRemove.pattern}?` : ''"
      confirm-label="Remove exclusion"
      testid="exclusion-remove"
      @cancel="pendingRemove = null"
      @confirm="confirmRemove"
    >
      <p>
        Accounts whose sign-in name matches it can be picked again and made owners or members,
        unless another pattern also matches them. You can add the pattern back at any time.
      </p>
    </ConfirmActionDialog>
  </UiCard>
</template>
