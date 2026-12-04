<script setup lang="ts">
import { computed, ref, watch } from 'vue'
import UiPageHead from '../components/ui/PageHead.vue'
import UiButton from '../components/ui/Button.vue'
import UiBadge from '../components/ui/Badge.vue'
import UiCard from '../components/ui/Card.vue'
import UiTabs from '../components/ui/Tabs.vue'
import UiEmptyState from '../components/ui/EmptyState.vue'
import UiFetchErrorBanner from '../components/ui/FetchErrorBanner.vue'
import AdminResultToast from '../components/admin/AdminResultToast.vue'
import AssignPeopleDialog, { type AssignSaved } from '../components/assignments/AssignPeopleDialog.vue'
import AssignmentDetail from '../components/assignments/AssignmentDetail.vue'
import { useResultToast } from '../composables/useResultToast'
import { useViewerZone } from '../composables/useViewerZone'
import { fmtInstant } from '../composables/useFormat'
import { peopleCount } from '#shared/usage/assignment-label'
import {
  assignmentFlags,
  assignmentPeriod,
  assignmentState,
  assignmentTools,
  assignmentWhoOf,
  countsTowards,
} from '../components/assignments/assignment-copy'
import type { AssignmentOptions, AssignmentView } from '#shared/schemas/usage-assignment'

type View = 'all' | 'mine' | 'waiting'
type Which = 'open' | 'closed' | 'every'
interface ListPage {
  assignments: AssignmentView[]
  more: boolean
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const PAGE = 50
const STATUSES: Record<Which, string | null> = {
  open: null,
  closed: 'declined,lapsed',
  every: 'waiting,active,declined,lapsed',
}

const route = useRoute()
const { timeZone, isLocal } = useViewerZone()
const { toast, flashToast, dismissToast } = useResultToast()

function uuidOf(v: unknown): string | null {
  return typeof v === 'string' && UUID.test(v) ? v : null
}

const view = ref<View>('all')
const which = ref<Which>('open')
const listUrl = computed(() => {
  const params = new URLSearchParams({ view: view.value, limit: String(PAGE) })
  const status = view.value === 'waiting' ? null : STATUSES[which.value]
  if (status) params.set('status', status)
  return `/api/v1/assignments?${params.toString()}`
})
const { data: list, error: listError, pending: listPending, refresh: refreshList } = useFetch<ListPage>(listUrl, {
  key: 'assignments-list',
  default: () => ({ assignments: [], more: false }),
})
const { data: options, error: optionsError, refresh: refreshOptions } = useFetch<AssignmentOptions | null>('/api/v1/assignments/options', {
  key: 'assignments-options',
  default: () => null,
})
const { data: waitingPage, refresh: refreshWaiting } = useFetch<ListPage>('/api/v1/assignments?view=waiting&limit=50', {
  key: 'assignments-waiting',
  default: () => ({ assignments: [], more: false }),
})

const statusOf = (e: unknown) => (e as { statusCode?: number } | null)?.statusCode ?? null
const notHere = computed(() => statusOf(listError.value) === 404)
const optionsFailed = computed(() => optionsError.value != null && statusOf(optionsError.value) !== 404)

const older = ref<AssignmentView[]>([])
const olderMore = ref<boolean | null>(null)
const loadingMore = ref(false)
const moreError = ref<string | null>(null)
watch([listUrl, list], () => {
  older.value = []
  olderMore.value = null
  moreError.value = null
})
const rows = computed(() => [...(list.value?.assignments ?? []), ...older.value])
const hasMore = computed(() => olderMore.value ?? list.value?.more ?? false)
async function loadMore() {
  if (loadingMore.value) return
  loadingMore.value = true
  moreError.value = null
  const url = listUrl.value
  try {
    const next = await $fetch<ListPage>(`${url}&offset=${rows.value.length}`)
    if (url !== listUrl.value) return
    const seen = new Set(rows.value.map((r) => r.id))
    older.value = [...older.value, ...next.assignments.filter((r) => !seen.has(r.id))]
    olderMore.value = next.more
  } catch {
    moreError.value = 'The next page could not be loaded.'
  } finally {
    loadingMore.value = false
  }
}

const today = computed(() => options.value?.today ?? null)
const waitingCount = computed(() => waitingPage.value?.assignments.length ?? 0)
const tabs = computed(() => [
  { key: 'all', label: 'All' },
  { key: 'mine', label: 'Made by me' },
  { key: 'waiting', label: 'Waiting for me', ...(waitingCount.value > 0 ? { count: waitingCount.value } : {}) },
])

function stateOf(a: AssignmentView) {
  return assignmentState(
    a,
    today.value ?? a.fromDay,
    a.lapseAt ? `${fmtInstant(a.lapseAt, timeZone.value)}${isLocal.value ? '' : ' UTC'}` : null,
  )
}

const nothingInScope = computed(
  () =>
    !listPending.value &&
    !listError.value &&
    view.value === 'all' &&
    which.value === 'open' &&
    rows.value.length === 0 &&
    options.value !== null &&
    !options.value.canAssign,
)

const openId = computed(() => uuidOf(route.query.id))
const opened = ref<AssignmentView | null>(null)
const openedError = ref<string | null>(null)
let openSeq = 0
async function loadOpened() {
  const id = openId.value
  const seq = ++openSeq
  openedError.value = null
  if (!id) {
    opened.value = null
    return
  }
  if (opened.value?.id !== id) opened.value = null
  try {
    const a = await $fetch<AssignmentView>(`/api/v1/assignments/${encodeURIComponent(id)}`)
    if (seq === openSeq) opened.value = a
  } catch (e: unknown) {
    if (seq !== openSeq) return
    opened.value = null
    openedError.value =
      statusOf(e) === 404
        ? 'That assignment is not here. It may have been deleted or withdrawn, or it is outside what you can see.'
        : 'The assignment could not be loaded. Reload the page to try again.'
  }
}
watch(openId, loadOpened, { immediate: true })

function openOne(id: string) {
  return navigateTo({ path: '/assignments', query: { id } })
}
function closeOne() {
  return navigateTo({ path: '/assignments', query: {} })
}

const dialogOpen = ref(false)
const editing = ref<AssignmentView | null>(null)
const presetUnit = ref<string | null>(null)
const presetProject = ref<{ id: string; name: string } | null>(null)

function startNew() {
  editing.value = null
  presetUnit.value = null
  presetProject.value = null
  dialogOpen.value = true
}
function startEdit() {
  if (!opened.value) return
  editing.value = opened.value
  dialogOpen.value = true
}

const assignAsked = computed(() => route.query.assign === '1')
let assignHandled = false
watch(
  [assignAsked, options],
  async ([asked, opts]) => {
    if (!asked || !opts || assignHandled) return
    assignHandled = true
    if (!opts.canAssign) return
    editing.value = null
    presetUnit.value = uuidOf(route.query.unit)
    presetProject.value = null
    const projectId = uuidOf(route.query.project)
    if (projectId) {
      try {
        const r = await $fetch<{ projects: Array<{ id: string; name: string }> }>('/api/v1/assignments/projects', {
          query: { id: projectId },
        })
        const hit = r.projects.find((p) => p.id === projectId)
        if (hit) presetProject.value = { id: hit.id, name: hit.name }
      } catch {
        presetProject.value = null
        flashToast('err', 'The project could not be looked up, so it is not filled in. Pick it in the editor.')
      }
    }
    dialogOpen.value = true
  },
  { immediate: true },
)

async function reloadAll() {
  await Promise.all([refreshList(), refreshWaiting(), refreshOptions(), loadOpened()])
}

async function onSaved(result: AssignSaved) {
  dialogOpen.value = false
  const wasEdit = editing.value !== null
  editing.value = null
  flashToast(
    'ok',
    result.changeId
      ? 'The change is waiting to be accepted. Until then the assignment counts as it was accepted.'
      : result.status === 'waiting'
        ? 'Saved. It is waiting to be accepted; nothing counts until then.'
        : wasEdit
          ? 'Saved. Figures that include it say "updating" until the usage is counted again.'
          : 'Assigned. Figures that include it say "updating" until the usage is counted.',
  )
  await navigateTo({ path: '/assignments', query: { id: result.changeId ?? result.id } })
  await reloadAll()
}

async function onChanged(result: { message: string; gone: boolean }) {
  flashToast('ok', result.message)
  if (result.gone) await closeOne()
  await reloadAll()
}
</script>

<template>
  <div class="max-w-[1400px] mx-auto px-10 py-8 pb-20" data-testid="assignments-page">
    <UiEmptyState
      v-if="notHere"
      headline="Page not found"
      sub="There is nothing at this address."
      data-testid="assignments-not-here"
    />
    <template v-else>
      <UiPageHead
        eyebrow="Organisation"
        title="Assignments"
        sub="People put on a project's budget: their usage counts towards it unless they say otherwise."
      >
        <template v-if="options?.canAssign" #actions>
          <UiButton kind="primary" data-testid="assignments-new" @click="startNew">Put people on a budget</UiButton>
        </template>
      </UiPageHead>

      <AdminResultToast :toast="toast" testid="assignments-toast" @dismiss="dismissToast" />

      <p v-if="optionsFailed" class="mb-4 text-sm text-rag-red" role="alert" data-testid="assignments-options-error">
        Part of this screen could not be loaded, so opening an assignment and "Put people on a budget" are not
        offered yet.
        <UiButton kind="ghost" size="sm" class="ml-2" data-testid="assignments-options-retry" @click="refreshOptions()">Try again</UiButton>
      </p>

      <p v-if="openedError" class="mb-4 text-sm text-rag-red" role="alert" data-testid="assignment-open-error">
        {{ openedError }}
        <UiButton kind="ghost" size="sm" class="ml-2" data-testid="assignment-open-dismiss" @click="closeOne">Back to the list</UiButton>
      </p>
      <AssignmentDetail
        v-if="opened && today"
        :key="opened.id"
        :a="opened"
        :today="today"
        @close="closeOne"
        @edit="startEdit"
        @changed="onChanged"
      />

      <UiEmptyState
        v-if="nothingInScope"
        headline="No assignments for you to look after"
        sub="An assignment puts people on a project's budget for a period, so their usage counts towards it without each of them tagging it. Managers and admins make them for their own people, and the manager of the project accepts. If one covers you, it is on your My usage page, where you can change or leave it."
        data-testid="assignments-nothing-in-scope"
      />
      <template v-else>
        <div class="flex items-end justify-between gap-4 flex-wrap mb-3">
          <UiTabs :tabs="tabs" :model-value="view" data-testid="assignments-views" @update:model-value="(v: string) => (view = v as View)" />
          <div v-if="view !== 'waiting'" class="flex items-center gap-2">
            <label for="assignments-which" class="text-[12px] text-carbon-2">Show</label>
            <select
              id="assignments-which"
              v-model="which"
              class="px-2 py-1.5 text-sm border border-calm-2 rounded-md bg-white focus:border-brand-harmony"
              data-testid="assignments-which"
            >
              <option value="open">Waiting and accepted</option>
              <option value="closed">Declined and lapsed</option>
              <option value="every">All of them</option>
            </select>
          </div>
        </div>

        <UiFetchErrorBanner v-if="listError" :error="listError" label="the assignments" @retry="refreshList()" />
        <UiCard v-else flush data-testid="assignments-list">
          <p v-if="listPending && !rows.length" class="px-5 py-6 text-sm text-carbon-2">Loading…</p>
          <p v-else-if="!rows.length" class="px-5 py-6 text-sm text-carbon-2" data-testid="assignments-empty">
            <template v-if="view === 'waiting'">Nothing is waiting for you to accept.</template>
            <template v-else-if="view === 'mine'">You have made none{{ which === 'open' ? ' that are waiting or accepted' : '' }}.</template>
            <template v-else-if="which === 'open'">None yet. "Put people on a budget" makes the first.</template>
            <template v-else>None.</template>
          </p>
          <table v-else class="w-full text-sm">
            <caption class="sr-only">Assignments within your authority</caption>
            <thead>
              <tr class="text-left text-[11px] uppercase tracking-[1px] text-carbon-3 border-b border-calm-2">
                <th scope="col" class="px-5 py-2.5 font-bold">Who</th>
                <th scope="col" class="px-3 py-2.5 font-bold">Counts towards</th>
                <th scope="col" class="px-3 py-2.5 font-bold">Days (UTC)</th>
                <th scope="col" class="px-3 py-2.5 font-bold">Tools</th>
                <th scope="col" class="px-3 py-2.5 font-bold">State</th>
                <th scope="col" class="px-5 py-2.5"><span class="sr-only">Open</span></th>
              </tr>
            </thead>
            <tbody>
              <tr
                v-for="a in rows"
                :key="a.id"
                class="border-b border-calm-2 last:border-b-0 align-top"
                :class="{ 'bg-brand-harmony-sheer/40': a.id === openId }"
                :data-testid="`assignment-row-${a.id}`"
              >
                <td class="px-5 py-3">
                  <div class="text-carbon font-bold">{{ assignmentWhoOf(a) }}</div>
                  <div class="text-[12px] text-carbon-3">
                    {{ peopleCount(a.coveredCount) }} · by {{ a.createdBy.name }}
                    <template v-if="a.replacesId"> · a change to an assignment</template>
                  </div>
                </td>
                <td class="px-3 py-3 text-carbon">{{ countsTowards(a.shares) }}</td>
                <td class="px-3 py-3 text-carbon whitespace-nowrap">{{ assignmentPeriod(a.fromDay, a.toDay) }}</td>
                <td class="px-3 py-3 text-carbon-2">{{ assignmentTools(a.tools) }}</td>
                <td class="px-3 py-3" :data-state="stateOf(a).key">
                  <UiBadge :kind="stateOf(a).kind">{{ stateOf(a).label }}</UiBadge>
                  <ul v-if="assignmentFlags(a).length" class="mt-1 space-y-0.5">
                    <li v-for="f in assignmentFlags(a)" :key="f.key" class="text-[12px] text-carbon-2" :data-flag="f.key">
                      {{ f.key === 'updating' ? 'Updating' : f.key === 'change' ? 'A change is waiting' : f.key === 'assigner-gone' ? 'Its assigner has left' : 'To confirm' }}
                    </li>
                  </ul>
                </td>
                <td class="px-5 py-3 text-right">
                  <UiButton kind="ghost" size="sm" :data-testid="`assignment-open-${a.id}`" @click="openOne(a.id)">
                    {{ a.can.decide ? 'Decide' : 'Open' }}
                  </UiButton>
                </td>
              </tr>
            </tbody>
          </table>
          <div v-if="hasMore || moreError" class="px-5 py-3 border-t border-calm-2 flex items-center gap-3">
            <UiButton v-if="hasMore" kind="secondary" size="sm" :disabled="loadingMore" data-testid="assignments-more" @click="loadMore">
              {{ loadingMore ? 'Loading…' : 'Show more' }}
            </UiButton>
            <span v-if="moreError" class="text-[12px] text-rag-red" role="alert">{{ moreError }}</span>
          </div>
        </UiCard>
      </template>

      <AssignPeopleDialog
        :open="dialogOpen"
        :options="options"
        :editing="editing"
        :preset-unit-id="presetUnit"
        :preset-project="presetProject"
        @close="dialogOpen = false"
        @saved="onSaved"
      />
    </template>
  </div>
</template>
