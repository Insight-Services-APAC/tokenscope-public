<script setup lang="ts">
import { computed, ref } from 'vue'
import UiButton from '../ui/Button.vue'
import type { RepoGroup, RepoGroupBindResult } from '#shared/projects/repo-group'
import type { MyProjectOption } from '../../composables/useMyProjects'
import { apiErrorDetail } from '../../composables/useApiError'
import { clientMeta, fmtSessionSpan } from '../../composables/useFormat'
import { worklistAmount } from '../usage/tool-amount'
import { useViewerZone } from '../../composables/useViewerZone'
import type { WorklistSession } from '#shared/schemas/worklist'

// why(invariant): a group is told apart by its fingerprint, never a name: the server holds no name for an unbound repository, so the group says "one repo" and lists its sessions (time, tool, device, cost) for the person to recognise it.
const props = withDefaults(
  defineProps<{
    groups: RepoGroup[]
    projects: MyProjectOption[]
    sessions?: WorklistSession[]
  }>(),
  { sessions: () => [] },
)
const SHOWN = 4
const { timeZone, isLocal } = useViewerZone()
const byId = computed(() => new Map(props.sessions.map((s) => [s.session_id, s])))
const sessionsOf = (g: RepoGroup) =>
  g.session_ids
    .map((id) => byId.value.get(id))
    .filter((s): s is WorklistSession => !!s)
    .sort((a, b) => Date.parse(b.session_first) - Date.parse(a.session_first))
const sessionLine = (s: WorklistSession) =>
  [
    fmtSessionSpan(s.session_first, s.session_last, timeZone.value, { utcLabel: !isLocal.value }),
    clientMeta(s.tool).name,
    s.device_name,
    worklistAmount(s.cost_usd, undefined, s.price_incomplete === true),
  ]
    .filter(Boolean)
    .join(' · ')
const emit = defineEmits<{ changed: [] }>()

const chosen = ref<Record<string, string>>({})
const busy = ref<string | null>(null)
const error = ref<Record<string, string>>({})
const done = ref<Record<string, string>>({})

const memberIds = computed(() => new Set(props.projects.map((p) => p.id)))

// why(invariant): a binding places only members' work, so the suggested project is preselected only when the person is on it; otherwise the group says who holds the repository and the person picks one of their own.
const projectFor = (g: RepoGroup): string => {
  const picked = chosen.value[g.repo_fingerprint]
  if (picked) return picked
  const s = g.suggested_project
  return s && memberIds.value.has(s.id) ? s.id : ''
}
const boundElsewhere = (g: RepoGroup) =>
  g.suggested_project !== null && !memberIds.value.has(g.suggested_project.id)

async function bind(g: RepoGroup) {
  const project_id = projectFor(g)
  if (!project_id || busy.value) return
  busy.value = g.repo_fingerprint
  error.value = { ...error.value, [g.repo_fingerprint]: '' }
  try {
    const out = await $fetch<RepoGroupBindResult>('/api/v1/me/repo-groups/bind', {
      method: 'POST',
      body: { repo_fingerprint: g.repo_fingerprint, project_id, session_ids: g.session_ids },
    })
    done.value = {
      ...done.value,
      [g.repo_fingerprint]: `${out.placed_sessions} ${out.placed_sessions === 1 ? 'session' : 'sessions'} placed on ${out.project_code}. New work from this repository now goes there for everyone on it.`,
    }
    emit('changed')
  } catch (err) {
    error.value = {
      ...error.value,
      [g.repo_fingerprint]: apiErrorDetail(err, 'Could not bind this repository.'),
    }
  } finally {
    busy.value = null
  }
}
</script>

<template>
  <section
    v-if="groups.length"
    class="mb-3 space-y-2"
    aria-label="Repositories with no project"
    data-testid="repo-groups"
  >
    <div
      v-for="g in groups"
      :key="g.repo_fingerprint"
      class="rounded-lg border border-calm-2 bg-calm-1 px-4 py-3"
      :data-testid="`repo-group-${g.repo_fingerprint.slice(0, 8)}`"
    >
      <p class="text-sm font-semibold text-carbon" data-testid="repo-group-title">
        {{ g.sessions }} {{ g.sessions === 1 ? 'session' : 'sessions' }} from one repo with no
        project
      </p>
      <ul class="mt-1 text-xs text-carbon-2" data-testid="repo-group-sessions">
        <li v-for="s in sessionsOf(g).slice(0, SHOWN)" :key="s.session_id">{{ sessionLine(s) }}</li>
        <li v-if="sessionsOf(g).length > SHOWN">and {{ sessionsOf(g).length - SHOWN }} more</li>
      </ul>
      <template v-if="done[g.repo_fingerprint]">
        <p class="text-xs text-carbon-2 mt-1" role="status" data-testid="repo-group-done">
          {{ done[g.repo_fingerprint] }}
        </p>
      </template>
      <template v-else-if="boundElsewhere(g)">
        <p class="text-xs text-carbon-2 mt-1" data-testid="repo-group-bound-elsewhere">
          This repository is bound to {{ g.suggested_project!.code }} ({{
            g.suggested_project!.name
          }}), and you are not a member of it. Ask a manager of {{ g.suggested_project!.code }} to
          add you, or tag the sessions yourself.
        </p>
      </template>
      <template v-else>
        <p class="text-xs text-carbon-2 mt-1">
          Choose a project once. These sessions go there, and new work from this repository goes
          there for everyone on the project.
        </p>
        <div class="mt-2 flex flex-wrap items-end gap-2">
          <label class="text-[11px] text-carbon-3">
            Project
            <select
              class="block mt-0.5 px-2 py-1.5 text-sm border border-calm-2 rounded-md bg-white"
              :value="projectFor(g)"
              :data-testid="`repo-group-project-${g.repo_fingerprint.slice(0, 8)}`"
              @change="
                chosen = {
                  ...chosen,
                  [g.repo_fingerprint]: ($event.target as HTMLSelectElement).value,
                }
              "
            >
              <option value="" disabled>Choose a project</option>
              <option v-for="p in projects" :key="p.id" :value="p.id">
                {{ p.display_name }} ({{ p.code }})
              </option>
            </select>
          </label>
          <UiButton
            kind="primary"
            size="sm"
            :disabled="!projectFor(g) || busy !== null"
            :data-testid="`repo-group-bind-${g.repo_fingerprint.slice(0, 8)}`"
            @click="bind(g)"
          >
            Use this project
          </UiButton>
        </div>
      </template>
      <p
        v-if="error[g.repo_fingerprint]"
        class="text-xs text-rag-red mt-2"
        role="alert"
        data-testid="repo-group-error"
      >
        {{ error[g.repo_fingerprint] }}
      </p>
    </div>
  </section>
</template>
