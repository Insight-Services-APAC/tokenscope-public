<script setup lang="ts">
import { computed, nextTick, ref, watch } from 'vue'
import { consola } from 'consola'
import AdminResultToast from '../../components/admin/AdminResultToast.vue'
import AdminPageSkeleton from '../../components/admin/AdminPageSkeleton.vue'
import ConfirmActionDialog from '../../components/admin/ConfirmActionDialog.vue'
import { useResultToast } from '../../composables/useResultToast'
import { useAdminAccess } from '../../composables/useAdminAccess'
import { apiErrorDetail } from '../../composables/useApiError'
import { fmtInstant } from '../../composables/useFormat'
import { useViewerZone } from '../../composables/useViewerZone'
import {
  DEFAULT_RATE_LIMIT_PER_MINUTE,
  MAX_RATE_LIMIT_PER_MINUTE,
  type SystemClientRow,
} from '#shared/system-access/types'

definePageMeta({ layout: 'admin', middleware: 'admin' })

const { isPlatform } = useAdminAccess()

interface Pick {
  id: string
  code: string
  display_name: string
}
interface Created {
  id: string
  name: string
  token: string
  token_hint: string
}

const { data, error, refresh } = useLazyFetch<{ clients: SystemClientRow[] } | null>(
  '/api/v1/admin/system-clients',
  { key: 'admin-system-clients', server: false, default: () => null, immediate: isPlatform.value },
)
const {
  data: regionsData,
  error: regionsError,
  refresh: refreshRegions,
} = useLazyFetch<{ regions: Pick[] } | null>('/api/v1/admin/regions', {
  key: 'admin-system-access-regions',
  server: false,
  default: () => null,
  immediate: isPlatform.value,
})

const clients = computed(() => data.value?.clients ?? [])
const skeleton = computed(() => !error.value && data.value == null)

const { toast, flashToast, dismissToast } = useResultToast()

const { timeZone: viewerZone } = useViewerZone()
function formatInstant(iso: string | null): string {
  if (!iso) return 'Never'
  return fmtInstant(iso, viewerZone.value)
}
function scopeText(c: SystemClientRow): string {
  const list = c.scope_kind === 'regions' ? c.regions : c.projects
  const noun = c.scope_kind === 'regions' ? 'regions' : 'projects'
  if (list.length === 0) return `No ${noun}`
  return list.map((x) => x.code).join(', ')
}

const name = ref('')
const description = ref('')
const scopeKind = ref<'regions' | 'projects'>('regions')
const regionIds = ref<string[]>([])
const projectIds = ref<string[]>([])
const rateLimit = ref<number>(DEFAULT_RATE_LIMIT_PER_MINUTE)
const creating = ref(false)

const projectRegion = ref('')
const projectOptions = ref<Pick[]>([])
const projectsError = ref<unknown>(null)
const projectsLoading = ref(false)
const projectSearch = ref('')
const projectLabels = ref<Record<string, string>>({})
watch(
  () => regionsData.value,
  (r) => {
    if (!projectRegion.value && r?.regions[0]) projectRegion.value = r.regions[0].id
  },
  { immediate: true },
)
// why(invariant): a slower earlier response (an older search or the previous region) must not replace the current one, or an admin could tick a project from a list that is off screen.
let projectRequestSeq = 0
async function loadProjects() {
  if (scopeKind.value !== 'projects' || !projectRegion.value) return
  const seq = ++projectRequestSeq
  projectsLoading.value = true
  projectsError.value = null
  try {
    const res = await $fetch<{ projects: Pick[] }>(`/api/v1/admin/projects?region=${projectRegion.value}&limit=200${projectSearch.value.trim() ? `&q=${encodeURIComponent(projectSearch.value.trim())}` : ''}`)
    if (seq !== projectRequestSeq) return
    projectOptions.value = res.projects
    for (const p of res.projects) projectLabels.value[p.id] = p.code
  } catch (err) {
    if (seq !== projectRequestSeq) return
    projectsError.value = err
    consola.warn('system-access project list failed', err)
  } finally {
    if (seq === projectRequestSeq) projectsLoading.value = false
  }
}
watch([scopeKind, projectRegion], () => { void loadProjects() })
let searchTimer: ReturnType<typeof setTimeout> | null = null
watch(projectSearch, () => {
  projectRequestSeq++
  if (searchTimer) clearTimeout(searchTimer)
  searchTimer = setTimeout(() => { void loadProjects() }, 300)
})

const scopeChosen = computed(() =>
  scopeKind.value === 'regions' ? regionIds.value.length > 0 : projectIds.value.length > 0,
)
const rateValid = computed(
  () => Number.isInteger(rateLimit.value) && rateLimit.value >= 1 && rateLimit.value <= MAX_RATE_LIMIT_PER_MINUTE,
)
const canCreate = computed(() => name.value.trim().length > 0 && scopeChosen.value && rateValid.value && !creating.value)

// why(security): the token is held in memory only, so it is gone on reload or once dismissed.
const created = ref<Created | null>(null)
const tokenPanel = ref<HTMLElement | null>(null)
const tokenCopied = ref(false)
const feedUrl = computed(() => `${typeof window === 'undefined' ? '' : window.location.origin}/api/v1/feed/project-costs`)
const curlExample = computed(
  () => `curl -H "Authorization: Bearer ${created.value?.token ?? '<token>'}" "${feedUrl.value}?from=YYYY-MM-DD&to=YYYY-MM-DD"`,
)

async function createIdentity() {
  if (!canCreate.value) return
  creating.value = true
  try {
    const desc = description.value.trim()
    const res = await $fetch<Created>('/api/v1/admin/system-clients', {
      method: 'POST',
      body: {
        name: name.value.trim(),
        ...(desc ? { description: desc } : {}),
        scope_kind: scopeKind.value,
        region_ids: scopeKind.value === 'regions' ? regionIds.value : [],
        project_ids: scopeKind.value === 'projects' ? projectIds.value : [],
        rate_limit_per_minute: rateLimit.value,
      },
    })
    created.value = res
    tokenCopied.value = false
    name.value = ''
    description.value = ''
    regionIds.value = []
    projectIds.value = []
    rateLimit.value = DEFAULT_RATE_LIMIT_PER_MINUTE
    flashToast('ok', `Created '${res.name}'. Copy its token now.`)
    await refresh()
    await nextTick()
    tokenPanel.value?.focus()
  } catch (err) {
    flashToast('err', apiErrorDetail(err, 'Create refused.'))
    consola.warn('system identity create failed', err)
  } finally {
    creating.value = false
  }
}

async function copyToken() {
  if (!created.value) return
  try {
    await navigator.clipboard.writeText(created.value.token)
    tokenCopied.value = true
  } catch {
    tokenCopied.value = false
    flashToast('err', 'Copy failed. Select the token and copy it by hand.')
  }
}
function dismissToken() {
  created.value = null
  tokenCopied.value = false
}

const pendingRevoke = ref<SystemClientRow | null>(null)
const revoking = ref(false)
async function confirmRevoke() {
  const target = pendingRevoke.value
  if (!target || revoking.value) return
  revoking.value = true
  try {
    await $fetch(`/api/v1/admin/system-clients/${target.id}/revoke`, { method: 'POST' })
    flashToast('ok', `Revoked '${target.name}'. Its token no longer works.`)
    pendingRevoke.value = null
    await refresh()
  } catch (err) {
    flashToast('err', apiErrorDetail(err, 'Revoke refused.'))
    consola.warn('system identity revoke failed', err)
    pendingRevoke.value = null
  } finally {
    revoking.value = false
  }
}

const inputClass = 'px-3 py-2 text-sm border border-calm-2 rounded-md focus:border-brand-harmony'
const labelClass = 'block text-[11px] font-bold uppercase tracking-[1.2px] text-carbon-3 mb-1.5'
</script>

<template>
  <div v-if="isPlatform" class="max-w-[1600px] mx-auto px-10 py-8 pb-20" data-testid="admin-system-access" data-admin-page="/admin/system-access">
    <UiPageHead
      eyebrow="Operations"
      title="System access"
      sub="Systems that read project costs from TokenScope, and what each can see."
    />

    <AdminResultToast :toast="toast" testid="admin-system-access-toast" @dismiss="dismissToast" />

    <div aria-live="polite">
      <section
        v-if="created"
        ref="tokenPanel"
        tabindex="-1"
        class="mb-5 p-5 rounded-lg border border-brand-harmony bg-brand-harmony-sheer"
        aria-labelledby="system-access-token-title"
        data-testid="system-access-token-panel"
      >
        <h2 id="system-access-token-title" class="text-base font-bold text-carbon">
          Token for '{{ created.name }}'
        </h2>
        <p class="text-sm text-carbon-2 mt-1">
          Copy it now. It cannot be shown again: TokenScope keeps only a hash of it. If it is lost, revoke this identity and create a new one.
        </p>
        <div class="mt-3 flex flex-wrap items-center gap-2">
          <code
            class="px-3 py-2 text-sm font-mono bg-white border border-calm-2 rounded-md break-all select-all"
            data-testid="system-access-token"
          >{{ created.token }}</code>
          <UiButton kind="primary" size="sm" data-testid="system-access-copy" @click="copyToken">
            {{ tokenCopied ? 'Copied' : 'Copy token' }}
          </UiButton>
        </div>
        <p class="text-sm text-carbon-2 mt-4">The system reads from this address, sending the token as a bearer credential:</p>
        <p class="mt-1 text-sm font-mono break-all" data-testid="system-access-feed-url">{{ feedUrl }}</p>
        <pre
          class="mt-2 overflow-x-auto rounded-md bg-carbon text-white text-[12px] leading-relaxed font-mono px-3 py-2.5 whitespace-pre-wrap break-all"
          data-testid="system-access-curl"
        ><code>{{ curlExample }}</code></pre>
        <div class="mt-4">
          <UiButton kind="ghost" size="sm" data-testid="system-access-token-done" @click="dismissToken">
            I have copied it, hide the token
          </UiButton>
        </div>
      </section>
    </div>

    <UiCard class="mb-5">
      <form data-testid="system-access-form" @submit.prevent="createIdentity">
        <h2 class="text-base font-bold text-carbon mb-3">New system identity</h2>
        <div class="flex flex-wrap items-end gap-4">
          <div>
            <label for="sa-name" :class="labelClass">Name</label>
            <input
              id="sa-name"
              v-model="name"
              type="text"
              maxlength="80"
              placeholder="e.g. Timesheet system"
              :class="[inputClass, 'min-w-[240px]']"
              data-testid="system-access-name"
            >
          </div>
          <div class="grow max-w-[480px]">
            <label for="sa-description" :class="labelClass">Description (optional)</label>
            <input
              id="sa-description"
              v-model="description"
              type="text"
              maxlength="300"
              placeholder="What it is used for"
              :class="[inputClass, 'w-full']"
              data-testid="system-access-description"
            >
          </div>
          <div>
            <label for="sa-rate" :class="labelClass">Calls per minute</label>
            <input
              id="sa-rate"
              v-model.number="rateLimit"
              type="number"
              min="1"
              :max="MAX_RATE_LIMIT_PER_MINUTE"
              :class="[inputClass, 'w-28']"
              data-testid="system-access-rate"
            >
          </div>
        </div>

        <fieldset class="mt-4">
          <legend :class="labelClass">What it can see</legend>
          <div class="flex flex-wrap gap-5 text-sm">
            <label class="inline-flex items-center gap-2">
              <input v-model="scopeKind" type="radio" name="sa-scope-kind" value="regions" data-testid="system-access-kind-regions">
              Every project in chosen regions
            </label>
            <label class="inline-flex items-center gap-2">
              <input v-model="scopeKind" type="radio" name="sa-scope-kind" value="projects" data-testid="system-access-kind-projects">
              Only chosen projects
            </label>
          </div>
        </fieldset>

        <div v-if="scopeKind === 'regions'" class="mt-3">
          <UiAuxFetchError :error="regionsError" label="regions" testid="system-access-regions-error" @retry="refreshRegions" />
          <fieldset v-if="regionsData">
            <legend :class="labelClass">Regions</legend>
            <div class="flex flex-wrap gap-x-5 gap-y-2 text-sm" data-testid="system-access-region-options">
              <label v-for="r in regionsData.regions" :key="r.id" class="inline-flex items-center gap-2">
                <input v-model="regionIds" type="checkbox" :value="r.id" :data-testid="`system-access-region-${r.code}`">
                {{ r.display_name }} ({{ r.code }})
              </label>
            </div>
          </fieldset>
        </div>
        <div v-else class="mt-3">
          <div>
            <label for="sa-project-region" :class="labelClass">List projects in</label>
            <select
              id="sa-project-region"
              v-model="projectRegion"
              :class="[inputClass, 'bg-white']"
              data-testid="system-access-project-region"
            >
              <option v-for="r in regionsData?.regions" :key="r.id" :value="r.id">{{ r.display_name }}</option>
            </select>
          </div>
          <div class="mt-3">
            <label for="sa-project-search" :class="labelClass">Search projects by code or name</label>
            <input
              id="sa-project-search"
              v-model="projectSearch"
              type="search"
              maxlength="100"
              :class="[inputClass, 'min-w-[240px]']"
              data-testid="system-access-project-search"
            >
          </div>
          <UiAuxFetchError :error="projectsError" label="projects" testid="system-access-projects-error" @retry="loadProjects" />
          <p v-if="projectsLoading" class="text-sm text-carbon-3 mt-2">Loading projects…</p>
          <fieldset v-else-if="projectOptions.length > 0" class="mt-3">
            <legend :class="labelClass">Projects</legend>
            <div class="flex flex-wrap gap-x-5 gap-y-2 text-sm max-h-48 overflow-y-auto" data-testid="system-access-project-options">
              <label v-for="p in projectOptions" :key="p.id" class="inline-flex items-center gap-2">
                <input v-model="projectIds" type="checkbox" :value="p.id" :data-testid="`system-access-project-${p.code}`">
                {{ p.display_name }} ({{ p.code }})
              </label>
            </div>
          </fieldset>
          <p v-else-if="!projectsError" class="text-sm text-carbon-3 mt-2">
            {{ projectSearch.trim() ? 'No project in this region matches that search.' : 'No projects in this region.' }}
          </p>
          <p v-if="projectIds.length > 0" class="text-sm text-carbon-2 mt-2" data-testid="system-access-project-count">
            {{ projectIds.length }} chosen: {{ projectIds.map((id) => projectLabels[id] ?? id).join(', ') }}
          </p>
        </div>

        <div class="mt-4 flex items-center gap-3">
          <UiButton kind="primary" size="sm" type="submit" :disabled="!canCreate" data-testid="system-access-create">
            {{ creating ? 'Creating…' : 'Create identity' }}
          </UiButton>
          <span v-if="!rateValid" class="text-[12px] text-rag-red" role="alert">
            Calls per minute must be a whole number from 1 to {{ MAX_RATE_LIMIT_PER_MINUTE }}.
          </span>
        </div>
      </form>
    </UiCard>

    <UiFetchErrorBanner v-if="error" :error="error" label="system identities" @retry="refresh" />
    <AdminPageSkeleton v-else-if="skeleton" :rows="4" :toolbar="false" />
    <UiCard v-else-if="clients.length === 0" data-testid="system-access-empty">
      <UiEmptyState
        headline="No system identities yet"
        sub="Create one above to let a timesheet or project system read project costs. Each gets its own token and sees only what you choose."
      />
    </UiCard>
    <UiCard v-else>
      <div class="overflow-x-auto">
        <table class="w-full text-sm" data-testid="system-access-table">
          <caption class="sr-only">System identities</caption>
          <thead>
            <tr class="text-left text-[11px] font-bold uppercase tracking-[1.2px] text-carbon-3">
              <th scope="col" class="px-4 py-2">Name</th>
              <th scope="col" class="px-4 py-2">Can see</th>
              <th scope="col" class="px-4 py-2">Token</th>
              <th scope="col" class="px-4 py-2">Calls per minute</th>
              <th scope="col" class="px-4 py-2">Created</th>
              <th scope="col" class="px-4 py-2">Last used</th>
              <th scope="col" class="px-4 py-2">Status</th>
              <th scope="col" class="px-4 py-2"><span class="sr-only">Actions</span></th>
            </tr>
          </thead>
          <tbody>
            <tr
              v-for="c in clients"
              :key="c.id"
              class="border-t border-calm-2 align-top"
              :class="{ 'opacity-60': c.revoked_at }"
              :data-testid="`system-access-row-${c.id}`"
            >
              <td class="px-4 py-3">
                <div class="font-medium text-carbon">{{ c.name }}</div>
                <div v-if="c.description" class="text-[12px] text-carbon-3">{{ c.description }}</div>
              </td>
              <td class="px-4 py-3">
                <div class="text-[12px] text-carbon-3">{{ c.scope_kind === 'regions' ? 'Regions' : 'Projects' }}</div>
                <div class="font-mono text-[12px] break-words">{{ scopeText(c) }}</div>
              </td>
              <td class="px-4 py-3 font-mono text-[12px]">ends in {{ c.token_hint }}</td>
              <td class="px-4 py-3">{{ c.rate_limit_per_minute }}</td>
              <td class="px-4 py-3 whitespace-nowrap">
                {{ formatInstant(c.created_at) }}
                <div v-if="c.created_by_name" class="text-[12px] text-carbon-3">by {{ c.created_by_name }}</div>
              </td>
              <td class="px-4 py-3 whitespace-nowrap">{{ formatInstant(c.last_used_at) }}</td>
              <td class="px-4 py-3">
                <UiBadge v-if="c.revoked_at" kind="neutral">Revoked</UiBadge>
                <UiBadge v-else kind="rag-green">Active</UiBadge>
              </td>
              <td class="px-4 py-3 text-right whitespace-nowrap">
                <UiButton
                  v-if="!c.revoked_at"
                  kind="ghost"
                  size="sm"
                  :data-testid="`system-access-revoke-${c.id}`"
                  @click="pendingRevoke = c"
                >
                  Revoke
                </UiButton>
              </td>
            </tr>
          </tbody>
        </table>
      </div>
    </UiCard>

    <ConfirmActionDialog
      :open="!!pendingRevoke"
      eyebrow="Confirm revoke"
      :title="pendingRevoke ? `Revoke '${pendingRevoke.name}'?` : ''"
      confirm-label="Revoke access"
      testid="system-access-revoke"
      @cancel="pendingRevoke = null"
      @confirm="confirmRevoke"
    >
      <p>The system using this token stops being able to read project costs straight away.</p>
      <p class="text-carbon-2">This cannot be undone. To restore access, create a new identity. The audit trail records the revoke under your name.</p>
    </ConfirmActionDialog>
  </div>
  <div v-else class="max-w-[1600px] mx-auto px-10 py-16 text-center" data-admin-page="/admin/system-access">
    <div class="text-lg font-bold text-carbon">Access required.</div>
    <p class="text-sm text-carbon-2 mt-2">System identities are managed by the top-level administrator role only.</p>
  </div>
</template>
