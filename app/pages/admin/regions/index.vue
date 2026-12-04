<script setup lang="ts">

import { computed, ref } from 'vue'
import { consola } from 'consola'
import AdminPageSkeleton from '../../../components/admin/AdminPageSkeleton.vue'
import { useModalA11y } from '../../../composables/useModalA11y'
import { regionName, regionPath } from '#shared/admin/names'
definePageMeta({ layout: 'admin', middleware: 'admin' })

interface RegionRow {
  id: string
  code: string
  display_name: string
}

const { session } = useSession()

const isAdmin = computed(() => {
  const r = session.value?.role
  return r === 'admin' || r === 'platform-admin'
})
const isPlatformAdmin = computed(() => session.value?.role === 'platform-admin')

const { data, error: fetchError, refresh } = useLazyFetch<{ regions: RegionRow[] } | null>(
  '/api/v1/admin/regions',
  {
    server: false,
    default: () => null,
    immediate: isAdmin.value,
  },
)
const regions = computed(() => data.value?.regions ?? [])
const skeleton = computed(() => !fetchError.value && data.value == null)

const open = ref(false)
const code = ref('')
const displayName = ref('')
const saving = ref(false)
const error = ref<string | null>(null)
const firstField = ref<HTMLInputElement | null>(null)
const dialogEl = ref<HTMLElement | null>(null)
const titleId = 'region-create-title'
function openDialog() {
  code.value = ''
  displayName.value = ''
  error.value = null
  open.value = true
}

function closeDialog() {
  open.value = false
}

useModalA11y({
  isOpen: () => open.value,
  dialogEl,
  firstField,
  onClose: closeDialog,
})

async function createRegion() {
  saving.value = true
  error.value = null
  try {
    await $fetch('/api/v1/admin/regions', {
      method: 'POST',
      body: { code: code.value.trim(), display_name: displayName.value.trim() },
    })
    await refresh()
    closeDialog()
  } catch (err) {
    error.value = apiErrorDetail(err, 'Region create refused.')
    consola.warn('region create failed', err)
  } finally {
    saving.value = false
  }
}
</script>

<template>
  <div v-if="isAdmin" class="max-w-[1600px] mx-auto px-10 py-8 pb-20" data-testid="admin-regions" data-admin-page="/admin/regions">
    <UiPageHead
      eyebrow="Organisation"
      title="Regions"
      sub="Each region owns its Business Unit tree, projects, and teammates."
    />

    <div class="mb-4 flex items-center justify-between gap-3">
      <p v-if="!isPlatformAdmin" class="text-xs text-carbon-3">
        Only an Admin can add regions.
      </p>
      <span v-else />
      <UiButton
        v-if="isPlatformAdmin"
        kind="primary"
        size="sm"
        data-testid="region-create-open"
        @click="openDialog"
      >
        + New region
      </UiButton>
    </div>

    <UiFetchErrorBanner v-if="fetchError" :error="fetchError" label="regions" @retry="refresh" />
    <AdminPageSkeleton v-else-if="skeleton" :rows="4" :toolbar="false" />
    <UiCard v-else flush data-testid="regions-list">
      <div v-if="regions.length === 0">
        <UiEmptyState
          headline="No regions yet"
          sub="No regions are on file."
        />
      </div>
      <div v-else class="overflow-x-auto">
        <table class="w-full text-sm">
          <thead>
            <tr class="bg-brand-harmony-sheer/40 border-b border-calm-2">
              <th scope="col" class="text-left text-[11px] font-bold uppercase tracking-[1.2px] text-carbon-3 px-5 py-3">
                Region
              </th>
              <th scope="col" class="px-5 py-3"><span class="sr-only">Actions</span></th>
            </tr>
          </thead>
          <tbody class="divide-y divide-calm-2">
            <tr
              v-for="r in regions"
              :key="r.id"
              :data-testid="`region-row-${r.code}`"
              class="hover:bg-brand-harmony-sheer/30"
            >
              <td class="px-5 py-3 text-sm text-carbon font-medium">{{ regionName(r) }}</td>
              <td class="px-5 py-3 text-right whitespace-nowrap">
                <NuxtLink
                  :to="regionPath(r)"
                  :data-testid="`region-manage-${r.code}`"
                  class="text-sm font-semibold text-brand-harmony hover:underline"
                >
                  Manage →
                </NuxtLink>
              </td>
            </tr>
          </tbody>
        </table>
      </div>
    </UiCard>

    <div
      v-if="open"
      class="fixed inset-0 z-50 flex items-center justify-center bg-carbon/40 p-4"
      data-testid="region-create-modal"
      @click.self="closeDialog"
    >
      <div
        ref="dialogEl"
        class="w-full max-w-md bg-white rounded-xl shadow-xl"
        role="dialog"
        aria-modal="true"
        :aria-labelledby="titleId"
      >
        <div class="px-6 py-4 border-b border-calm-2 flex items-start justify-between gap-4">
          <div>
            <p class="text-xs font-bold uppercase tracking-[1.4px] text-brand-harmony">
              New region
            </p>
            <h2 :id="titleId" class="text-lg font-bold text-carbon mt-0.5">
              Add a region
            </h2>
          </div>
          <UiButton kind="ghost" size="sm" data-testid="region-create-close" @click="closeDialog">Close</UiButton>
        </div>
        <div class="px-6 py-4">
          <label for="region-create-code" class="text-[12px] font-semibold text-carbon">Code</label>
          <input
            id="region-create-code"
            ref="firstField"
            v-model="code"
            placeholder="e.g. apac, emea"
            class="mt-1 mb-3 w-full px-3 py-2 text-sm border border-calm-2 rounded-md bg-white font-mono focus:border-brand-harmony"
            data-testid="region-create-code"
          >

          <label for="region-create-name" class="text-[12px] font-semibold text-carbon">Display name</label>
          <input
            id="region-create-name"
            v-model="displayName"
            placeholder="e.g. Asia-Pacific"
            class="mt-1 w-full px-3 py-2 text-sm border border-calm-2 rounded-md bg-white focus:border-brand-harmony"
            data-testid="region-create-name"
            @keyup.enter="createRegion"
          >

          <p v-if="error" class="text-xs text-rag-red mt-3" data-testid="region-create-error" role="alert">{{ error }}</p>

          <div class="flex justify-end gap-2 mt-5">
            <UiButton kind="ghost" data-testid="region-create-cancel" @click="closeDialog">Cancel</UiButton>
            <UiButton kind="primary" :disabled="saving" data-testid="region-create-submit" @click="createRegion">
              {{ saving ? 'Saving…' : 'Create region' }}
            </UiButton>
          </div>
        </div>
      </div>
    </div>
  </div>
  <div v-else class="max-w-[1600px] mx-auto px-10 py-16 text-center" data-admin-page="/admin/regions">
    <div class="text-lg font-bold text-carbon">Admin access required.</div>
  </div>
</template>
