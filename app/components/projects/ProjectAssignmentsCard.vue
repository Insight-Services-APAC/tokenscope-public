<script setup lang="ts">
import { computed } from 'vue'
import UiBadge from '../ui/Badge.vue'
import UiButton from '../ui/Button.vue'
import UiCard from '../ui/Card.vue'
import UiEyebrow from '../ui/Eyebrow.vue'
import UiAuxFetchError from '../ui/AuxFetchError.vue'
import { assignmentWho, peopleCount } from '#shared/usage/assignment-label'
import { assignmentPeriod, assignmentTools } from '../assignments/assignment-copy'

interface Line {
  id: string
  status: string
  changeOf: string | null
  pct: number
  units: string[]
  namedCount: number
  coveredCount: number
  fromDay: string
  toDay: string | null
  tools: string[] | null
}
interface Resp {
  lines: Line[]
  more?: boolean
  canAssign: boolean
  runsProject: boolean
  projectEnded: boolean
}

const props = defineProps<{ projectId: string }>()

const url = computed(() => `/api/v1/projects/${encodeURIComponent(props.projectId)}/assignments`)
const { data, error, refresh } = useLazyFetch<Resp>(url, { server: false, key: `project-assignments:${props.projectId}` })

const code = computed(() => (error.value as { statusCode?: number } | null)?.statusCode ?? null)
const failed = computed(() => error.value != null && code.value !== 404 && code.value !== 403)
const lines = computed(() => data.value?.lines ?? [])
const mayAssign = computed(() => data.value?.canAssign === true && data.value.projectEnded !== true)
const mayOpen = computed(() => data.value?.runsProject === true || data.value?.canAssign === true)
const show = computed(() => failed.value || (data.value != null && (lines.value.length > 0 || mayAssign.value)))

function stateOf(l: Line): { label: string; note: string } | null {
  if (l.changeOf !== null) return { label: 'Change waiting', note: 'A change to an assignment, not accepted yet. Until then it counts as it was accepted.' }
  if (l.status === 'waiting') return { label: 'Waiting', note: "Not accepted yet by this project's manager. Nothing counts until then." }
  return null
}
</script>

<template>
  <UiCard v-if="show" data-testid="project-assignments">
    <div class="flex items-center justify-between gap-3 flex-wrap mb-1">
      <UiEyebrow>Assignments</UiEyebrow>
      <UiButton
        v-if="mayAssign"
        kind="secondary"
        size="sm"
        :to="`/assignments?assign=1&project=${encodeURIComponent(projectId)}`"
        data-testid="project-assign-people"
      >
        Assign people
      </UiButton>
    </div>
    <p class="text-[12px] text-carbon-2 mb-3">
      People put on this project's budget. Their usage counts here unless they say otherwise.
      It gives nobody access to the project, and nobody is named here.
    </p>
    <UiAuxFetchError
      v-if="failed"
      :error="error"
      label="the project's assignments"
      testid="project-assignments-error"
      @retry="refresh()"
    />
    <p v-else-if="!lines.length" class="text-sm text-carbon-3 italic" data-testid="project-assignments-none">
      Nobody is assigned to this project yet.
    </p>
    <ul v-else class="divide-y divide-calm-2">
      <li
        v-for="l in lines"
        :key="l.id"
        class="py-2 flex items-start justify-between gap-3 flex-wrap"
        data-testid="project-assignment-line"
        :data-status="l.changeOf !== null ? 'change-waiting' : l.status"
      >
        <div class="min-w-0">
          <p class="text-sm text-carbon">
            <span class="font-bold">{{ assignmentWho(l.units, l.namedCount) }}</span>
            · {{ peopleCount(l.coveredCount) }}<template v-if="l.pct < 100"> · {{ l.pct }}% of their usage</template>
            <UiBadge v-if="stateOf(l)" kind="rag-amber" class="ml-1.5 align-middle">{{ stateOf(l)!.label }}</UiBadge>
          </p>
          <p class="text-[12px] text-carbon-3">
            {{ assignmentPeriod(l.fromDay, l.toDay) }} · {{ assignmentTools(l.tools) }}
            <template v-if="stateOf(l)"> · {{ stateOf(l)!.note }}</template>
          </p>
        </div>
        <NuxtLink
          v-if="mayOpen"
          :to="`/assignments?id=${encodeURIComponent(l.id)}`"
          class="text-[12px] underline text-brand-harmony whitespace-nowrap"
          :data-testid="`project-assignment-open-${l.id}`"
        >
          {{ l.status === 'waiting' && data?.runsProject ? 'Decide' : 'Open' }}
        </NuxtLink>
      </li>
    </ul>
    <p v-if="!failed && data?.more" class="mt-2 text-[12px] text-carbon-2" data-testid="project-assignments-more">
      Only the first {{ lines.length.toLocaleString('en-US') }} are listed here.
      <NuxtLink v-if="mayOpen" to="/assignments" class="underline text-brand-harmony">Assignments has them all.</NuxtLink>
    </p>
  </UiCard>
</template>
