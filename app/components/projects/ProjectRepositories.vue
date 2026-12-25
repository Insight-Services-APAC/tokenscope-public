<script setup lang="ts">
import { computed, ref } from 'vue'
import type { RepoBinding, RepoBindingList } from '#shared/projects/repo-binding'
import { apiErrorDetail, isConfirmedRejection } from '../../composables/useApiError'
import { formatMonthWords } from '#shared/format/month-words'

// why(invariant): the card is only mounted for the project's managers and admins, who are the people the routes let bind; the server checks again on every call.
const props = defineProps<{ projectId: string }>()
const emit = defineEmits<{ changed: [] }>()

const base = computed(() => `/api/v1/projects/${props.projectId}/repositories`)
// why(perf): the card sits on a Manage tab nobody has opened when the page renders, and as a child of the loaded page its server fetch would wait for the project read before the first byte, so it loads in the browser only.
const { data, refresh, status, error: loadError } = useFetch<RepoBindingList>(() => base.value, {
  default: () => ({ repositories: [] }),
  lazy: true,
  server: false,
})
const repositories = computed<RepoBinding[]>(() => data.value?.repositories ?? [])

const input = ref('')
const error = ref<string | null>(null)
const busy = ref<string | null>(null)
const adding = ref(false)

// why(invariant): a bound-on day is a UTC day bucket and is formatted in UTC, never in the viewer's zone.
const fmtDay = (iso: string) =>
  formatMonthWords('en-GB', { day: 'numeric', month: 'short', year: 'numeric', timeZone: 'UTC' }, new Date(iso))

function failed(err: unknown, rejected: string, what: string): string {
  if (isConfirmedRejection(err)) return apiErrorDetail(err, rejected)
  void refresh()
  return `We could not tell whether ${what}. This list is being reloaded: check it before trying again.`
}

// why(invariant): a repository bound from Home has no name until someone binds it by name, so the list says so instead of showing a blank.
const nameOf = (b: RepoBinding): string => b.repository ?? 'A repository bound from Home (name not set yet)'

async function add() {
  const repository = input.value.trim()
  if (!repository || adding.value) return
  adding.value = true
  error.value = null
  try {
    await $fetch<unknown>(base.value, { method: 'POST', body: { repository } })
    input.value = ''
    await refresh()
    emit('changed')
  } catch (err) {
    error.value = failed(err, 'Could not add this repository.', 'the repository was added')
  } finally {
    adding.value = false
  }
}

async function remove(b: RepoBinding) {
  busy.value = b.id
  error.value = null
  try {
    await $fetch<unknown>(`${base.value}/${b.id}`, { method: 'DELETE' })
    await refresh()
    emit('changed')
  } catch (err) {
    error.value = failed(err, 'Could not remove this repository.', 'the repository was removed')
  } finally {
    busy.value = null
  }
}
</script>

<template>
  <div data-testid="manage-repositories-body">
    <h3 class="text-sm font-bold text-carbon mb-1">Repositories</h3>
    <p class="text-[11px] text-carbon-3 mb-3 leading-relaxed" data-testid="manage-repositories-note">
      A repository belongs to one project at a time. A binding feeds Copilot by repository on the project page, and while the organisation's
      auto-classification is on it places the project members' new work from the repository here. A change applies to new work only. Any member
      can bind a repository nobody has bound, once a session of theirs has reported it; only a manager or an admin can remove one.
    </p>
    <div v-if="loadError" class="flex items-center gap-2" data-testid="manage-repositories-load-error">
      <p class="text-[12px] text-brand-heart" role="alert">Could not load the repositories, so any that are bound are not shown.</p>
      <UiButton kind="secondary" size="sm" data-testid="manage-repositories-retry" @click="refresh()">Retry</UiButton>
    </div>
    <p v-else-if="(status === 'idle' || status === 'pending') && !repositories.length" class="text-[12px] text-carbon-3" data-testid="manage-repositories-loading">Loading repositories…</p>
    <p v-else-if="!repositories.length" class="text-[12px] text-carbon-3" data-testid="manage-repositories-empty">
      No repositories are bound to this project yet.
    </p>
    <ul v-else class="space-y-1">
      <li
        v-for="b in repositories"
        :key="b.id"
        class="flex items-center justify-between gap-3 px-3 py-1.5 rounded-md border border-calm-2"
        :data-testid="`manage-repository-${b.id}`"
      >
        <span class="text-sm text-carbon min-w-0 truncate">
          <strong>{{ nameOf(b) }}</strong>, bound {{ fmtDay(b.bound_at) }}<template v-if="b.bound_by_name"> by {{ b.bound_by_name }}</template>
        </span>
        <UiButton
          kind="ghost"
          size="sm"
          :disabled="busy === b.id"
          :aria-label="`Remove ${nameOf(b)}`"
          :data-testid="`manage-repository-remove-${b.id}`"
          @click="remove(b)"
        >
          Remove
        </UiButton>
      </li>
    </ul>
    <form class="mt-3 flex items-end gap-2 flex-wrap" @submit.prevent="add">
      <label class="text-[11px] text-carbon-3 grow">
        Add repository
        <input
          v-model="input"
          type="text"
          autocomplete="off"
          placeholder="owner/name or the repository's git URL"
          class="block w-full px-2 py-1.5 text-sm border border-calm-2 rounded-md"
          data-testid="manage-repository-input"
          @input="error = null"
        >
      </label>
      <UiButton kind="primary" size="sm" type="submit" :disabled="adding || !input.trim()" data-testid="manage-repository-add">Add</UiButton>
    </form>
    <p v-if="error" class="text-[12px] text-brand-heart mt-2" role="alert" data-testid="manage-repository-error">{{ error }}</p>
  </div>
</template>
