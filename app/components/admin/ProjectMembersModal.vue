<script setup lang="ts">
import { ref, watch } from 'vue'
import UiButton from '../ui/Button.vue'
import { apiErrorDetail } from '../../composables/useApiError'

interface ProjectRef {
  id: string
  code: string
  display_name: string
}
interface Member {
  teammate_id: string
  email: string
  display_name: string | null
  role: 'manager' | 'member'
  home_cou_id: string | null
  home_cou_name: string | null
  is_cross_cou: boolean
}
interface DirectoryHit {
  oid: string
  email: string
  display_name: string | null
  already_member: boolean
  existing_region_code: string | null
  teammate_via_other_identity?: boolean
}

const props = defineProps<{ project: ProjectRef | null }>()
const emit = defineEmits<{ close: []; changed: [] }>()

const members = ref<Member[]>([])
const loading = ref(false)
const error = ref<string | null>(null)
const busyId = ref<string | null>(null)

const query = ref('')
const results = ref<DirectoryHit[]>([])
const searching = ref(false)

async function loadMembers() {
  if (!props.project) return
  loading.value = true
  error.value = null
  try {
    const r = await $fetch<{ members: Member[] }>(`/api/v1/admin/projects/${props.project.id}/assignments`)
    members.value = r.members
  } catch (e: unknown) {
    error.value = errText(e, 'Failed to load members')
  } finally {
    loading.value = false
  }
}

async function search() {
  const q = query.value.trim()
  if (!q) {
    results.value = []
    return
  }
  searching.value = true
  try {
    const r = await $fetch<{ results: DirectoryHit[] }>(
      `/api/v1/admin/directory/search?q=${encodeURIComponent(q)}&limit=10`,
    )
    const have = new Set(members.value.map((m) => m.email.toLowerCase()))
    results.value = (r.results ?? []).filter((h) => !have.has((h.email ?? '').toLowerCase()))
  } catch (e: unknown) {
    error.value = errText(e, 'Search failed')
  } finally {
    searching.value = false
  }
}

async function add(hit: DirectoryHit) {
  if (!props.project) return
  busyId.value = hit.oid
  error.value = null
  try {
    await $fetch(`/api/v1/admin/projects/${props.project.id}/assignments`, {
      method: 'POST',
      body: { oid: hit.oid },
    })
    query.value = ''
    results.value = []
    await loadMembers()
    emit('changed')
  } catch (e: unknown) {
    error.value = errText(e, 'Failed to add member')
  } finally {
    busyId.value = null
  }
}

async function setRole(m: Member, role: 'manager' | 'member') {
  if (!props.project) return
  busyId.value = m.teammate_id
  error.value = null
  try {
    await $fetch(`/api/v1/admin/projects/${props.project.id}/assignments/${m.teammate_id}`, {
      method: 'PATCH',
      body: { role },
    })
    await loadMembers()
    emit('changed')
  } catch (e: unknown) {
    error.value = errText(e, 'Failed to change role')
  } finally {
    busyId.value = null
  }
}

async function remove(m: Member) {
  if (!props.project) return
  busyId.value = m.teammate_id
  error.value = null
  try {
    await $fetch(`/api/v1/admin/projects/${props.project.id}/assignments/${m.teammate_id}`, { method: 'DELETE' })
    await loadMembers()
    emit('changed')
  } catch (e: unknown) {
    error.value = errText(e, 'Failed to remove member')
  } finally {
    busyId.value = null
  }
}

function errText(e: unknown, fallback: string): string {
  return apiErrorDetail(e, fallback)
}

watch(
  () => props.project?.id,
  (id) => {
    query.value = ''
    results.value = []
    members.value = []
    error.value = null
    if (id) loadMembers()
  },
  { immediate: true },
)
</script>

<template>
  <div
    v-if="project"
    class="fixed inset-0 z-50 flex items-center justify-center bg-carbon/40 p-4"
    data-testid="project-members-modal"
    @click.self="emit('close')"
  >
    <div class="w-full max-w-lg bg-white rounded-xl shadow-xl max-h-[85vh] overflow-y-auto">
      <div class="px-6 py-4 border-b border-calm-2 flex items-start justify-between gap-4">
        <div>
          <p class="text-xs font-bold uppercase tracking-[1.4px] text-brand-harmony">Manage members</p>
          <h2 class="text-lg font-bold text-carbon mt-0.5">{{ project.display_name }}</h2>
          <code class="text-[11px] bg-calm/40 px-1 rounded">{{ project.code }}</code>
        </div>
        <UiButton kind="ghost" size="sm" data-testid="members-close" @click="emit('close')">Close</UiButton>
      </div>

      <div class="px-6 py-4">
        <p v-if="error" class="text-xs text-rag-red mb-3" data-testid="members-error">{{ error }}</p>

        <label class="text-[12px] font-semibold text-carbon">Add a member</label>
        <input
          v-model="query"
          type="search"
          placeholder="Search anyone in the directory by name or email…"
          class="mt-1 w-full px-3 py-2 text-sm border border-calm-2 rounded-md focus:border-brand-harmony"
          data-testid="members-search"
          @input="search"
        >
        <p class="text-[11px] text-carbon-3 mt-1">
          Search the whole Entra directory — add anyone, even if they've never used TokenScope yet.
          Their spend reconciles onto this project once they onboard.
        </p>
        <ul v-if="results.length" class="mt-2 border border-calm-2 rounded-md divide-y divide-calm-2">
          <li v-for="h in results" :key="h.oid" class="flex items-center gap-3 px-3 py-2">
            <div class="min-w-0 flex-1">
              <div class="text-sm text-carbon truncate">{{ h.display_name ?? h.email }}</div>
              <div class="text-[11px] text-carbon-3 truncate">{{ h.email }}</div>
            </div>
            <span
              v-if="h.already_member"
              class="text-[10px] px-1.5 py-0.5 rounded bg-calm/60 text-carbon-2"
              :title="h.existing_region_code ? `Existing teammate (${h.existing_region_code})` : 'Existing teammate'"
            >Existing teammate</span>
            <span
              v-else-if="h.teammate_via_other_identity"
              class="text-[10px] px-1.5 py-0.5 rounded bg-calm/60 text-carbon-2"
              title="Already a teammate via their other Entra identity — adding resolves to the same person"
            >Teammate — other identity</span>
            <span
              v-else
              class="text-[10px] px-1.5 py-0.5 rounded bg-brand-harmony/15 text-brand-harmony"
              title="Not in TokenScope yet — will be added from the directory"
            >New — from directory</span>
            <UiButton kind="primary" size="sm" :disabled="busyId === h.oid" :data-testid="`members-add-${h.oid}`" @click="add(h)">
              Add
            </UiButton>
          </li>
        </ul>
        <p v-else-if="query.trim() && !searching" class="text-[12px] text-carbon-3 mt-2">No matching people in the directory.</p>

        <div class="mt-5">
          <p class="text-[12px] font-semibold text-carbon">Current members ({{ members.length }})</p>
          <p v-if="loading" class="text-[12px] text-carbon-3 mt-2">Loading…</p>
          <ul v-else-if="members.length" class="mt-2 divide-y divide-calm-2" data-testid="members-list">
            <li v-for="m in members" :key="m.teammate_id" class="flex items-center gap-3 py-2">
              <div class="min-w-0 flex-1">
                <div class="flex items-center gap-1.5">
                  <span class="text-sm text-carbon truncate">{{ m.display_name ?? m.email }}</span>
                  <span
                    v-if="m.role === 'manager'"
                    class="text-[10px] font-bold uppercase tracking-wide px-1.5 py-0.5 rounded bg-brand-harmony/15 text-brand-harmony"
                    :data-testid="`members-pm-${m.teammate_id}`"
                  >PM</span>
                  <span
                    v-if="m.is_cross_cou && m.home_cou_name"
                    class="text-[10px] px-1.5 py-0.5 rounded bg-calm/60 text-carbon-2"
                    :title="`Home Business Unit: ${m.home_cou_name} (cross-CC member)`"
                  >{{ m.home_cou_name }}</span>
                </div>
                <div class="text-[11px] text-carbon-3 truncate">{{ m.email }}</div>
              </div>
              <UiButton
                kind="ghost"
                size="sm"
                :disabled="busyId === m.teammate_id"
                :data-testid="`members-role-${m.teammate_id}`"
                @click="setRole(m, m.role === 'manager' ? 'member' : 'manager')"
              >
                {{ m.role === 'manager' ? 'Demote to member' : 'Make PM' }}
              </UiButton>
              <UiButton
                kind="ghost"
                size="sm"
                :disabled="busyId === m.teammate_id"
                :data-testid="`members-remove-${m.teammate_id}`"
                @click="remove(m)"
              >
                Remove
              </UiButton>
            </li>
          </ul>
          <p v-else class="text-[12px] text-carbon-3 mt-2">No members yet — search above to add one.</p>
        </div>
      </div>
    </div>
  </div>
</template>
