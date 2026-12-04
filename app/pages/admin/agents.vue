<script setup lang="ts">
import { computed, ref } from 'vue'
import { consola } from 'consola'
import AdminResultToast from '../../components/admin/AdminResultToast.vue'
import AdminDataTable from '../../components/admin/AdminDataTable.vue'
import AgentLinkDialog from '../../components/admin/AgentLinkDialog.vue'
import AgentAddDialog from '../../components/admin/AgentAddDialog.vue'
import ConfirmActionDialog from '../../components/admin/ConfirmActionDialog.vue'
import { useResultToast } from '../../composables/useResultToast'
import { useViewerZone } from '../../composables/useViewerZone'
import { apiErrorDetail } from '../../composables/useApiError'
import { fmtInstant, fmtUsd, fmtUtcDay } from '../../composables/useFormat'
import { AGENT_KIND_LABEL, type AgentListResponse } from '#shared/schemas/agent-cost'
import type { AgentListRow } from '#shared/agent-cost/types'
import { foundryAccountName } from '#shared/agent-cost/types'

definePageMeta({ layout: 'admin', middleware: 'admin' })

// why(invariant): with the agent run cost source off the page does not exist for this install, as the Microsoft page does with m365-copilot off; a load error would say something is broken when the feature is only not turned on.
// why(invariant): only an answer that says the source is off is "not found"; a capabilities call that failed says nothing, so the page loads and its own list call reports what is wrong.
const { data: caps, error: capsError } = await useFetch<{ features?: string[] } | null>('/api/v1/me/capabilities', {
  key: 'me-capabilities',
  default: () => null,
})
if (!capsError.value && caps.value?.features?.includes('agent-cost') !== true) {
  throw createError({ statusCode: 404, statusMessage: 'Page not found', fatal: true })
}

const { session } = useSession()
const isAdmin = computed(() => {
  const r = session.value?.role
  return r === 'admin' || r === 'platform-admin'
})
const { timeZone } = useViewerZone()
const { toast, flashToast, dismissToast } = useResultToast()

const { data, error, refresh } = useLazyFetch<AgentListResponse | null>('/api/v1/admin/agents', {
  key: 'admin-agents-list',
  server: false,
  default: () => null,
})
const skeleton = computed(() => !error.value && data.value == null)

const agents = computed(() => data.value?.agents ?? [])
const unlinked = computed(() => agents.value.filter((a) => !a.link))
const linked = computed(() => agents.value.filter((a) => a.link))
const sections = computed(() => [
  { id: 'unlinked', title: 'Agents with no project', rows: unlinked.value, none: 'Every agent has a project.' },
  { id: 'linked', title: 'Agents on projects', rows: linked.value, none: 'No agent is on a project yet.' },
])
const today = computed(() => data.value?.today ?? '')
const status = computed(() => data.value?.readStatus ?? null)
const readOk = computed(() => status.value?.lastOutcome === 'ok')
const lastRead = computed(() => (status.value?.lastRunAt ? fmtInstant(status.value.lastRunAt, timeZone.value) : null))

const columns = [
  { key: 'name', label: 'Agent' },
  { key: 'resource', label: 'Foundry resource' },
  { key: 'first', label: 'First seen' },
  { key: 'last', label: 'Last seen' },
  { key: 'cost', label: 'Cost so far' },
  { key: 'project', label: 'Project' },
  { key: 'actions', label: 'Actions' },
]

function asRow(row: Record<string, unknown>): AgentListRow {
  return row as unknown as AgentListRow
}
function kindLabel(a: AgentListRow): string {
  return AGENT_KIND_LABEL[a.kind] ?? a.kind
}

const linkTarget = ref<AgentListRow | null>(null)
const addOpen = ref(false)
const confirming = ref<{ kind: 'unlink' | 'remove'; agent: AgentListRow } | null>(null)
const busy = ref(false)

async function onSaved(message: string) {
  linkTarget.value = null
  addOpen.value = false
  flashToast('ok', message)
  await refresh()
}

async function confirmAction() {
  const c = confirming.value
  if (!c || busy.value) return
  busy.value = true
  try {
    if (c.kind === 'unlink') {
      await $fetch(`/api/v1/admin/agents/${c.agent.id}/unlink`, { method: 'POST', body: {} })
      flashToast('ok', `${c.agent.name} now has no project from today. Its earlier cost stays where it was.`)
    } else {
      await $fetch(`/api/v1/admin/agents/${c.agent.id}`, { method: 'DELETE' })
      flashToast('ok', `Removed ${c.agent.name}.`)
    }
    confirming.value = null
    await refresh()
  } catch (err) {
    confirming.value = null
    flashToast('err', apiErrorDetail(err, 'The change was refused.'))
    consola.warn('agent change failed', err)
  } finally {
    busy.value = false
  }
}
</script>

<template>
  <div v-if="isAdmin" class="max-w-[1600px] mx-auto px-10 py-8 pb-20" data-testid="admin-agents" data-admin-page="/admin/agents">
    <UiPageHead
      eyebrow="Organisation"
      title="Agents"
      sub="The agents found in the cloud cost data, and the project each one's run cost belongs to."
    >
      <template #actions>
        <UiButton kind="primary" size="sm" data-testid="agent-add-open" @click="addOpen = true">Add an agent by hand</UiButton>
      </template>
    </UiPageHead>

    <AdminResultToast :toast="toast" testid="admin-agents-toast" @dismiss="dismissToast" />

    <UiCard class="mb-5" data-testid="agents-read-status">
      <p v-if="lastRead" class="text-sm text-carbon-2">
        The cost export was last read {{ lastRead }}.
        <span v-if="status?.deliveredThrough">Delivered through {{ fmtUtcDay(status.deliveredThrough, { year: true }) }}.</span>
      </p>
      <p v-else-if="!skeleton && !error" class="text-sm text-carbon-2">The cost export has not been read yet.</p>
      <p
        v-if="status && !readOk && status.lastOutcome"
        class="text-sm text-rag-red mt-1"
        role="status"
        data-testid="agents-read-problem"
      >
        The last read did not finish: {{ status.lastDetail ?? status.lastOutcome }}
      </p>
    </UiCard>

    <UiFetchErrorBanner v-if="error" :error="error" label="agents" @retry="refresh" />
    <AdminDataTable
      v-else-if="skeleton || agents.length === 0"
      :rows="[]"
      :columns="columns"
      :loading="skeleton"
      empty-headline="No agents yet"
      :empty-sub="lastRead
        ? 'The export has been read and holds no agent cost yet. Agents appear once Foundry tags a charge with an agent name. You can add Copilot Studio and Microsoft 365 agents by hand.'
        : 'Agents appear after TokenScope reads the cost export. You can add Copilot Studio and Microsoft 365 agents by hand.'"
    />
    <template v-else>
      <section
        v-for="s in sections"
        :key="s.id"
        class="mb-8"
        :data-testid="`agents-${s.id}`"
      >
        <h2 class="text-lg font-bold text-carbon mb-1">{{ s.title }} ({{ s.rows.length }})</h2>
        <p v-if="s.id === 'unlinked'" class="text-sm text-carbon-2 mb-3">
          Their cost is on no project and is never spread across projects.
        </p>
        <AdminDataTable :rows="s.rows as unknown as Record<string, unknown>[]" :columns="columns" :empty-headline="s.none" empty-sub="">
          <template #row="{ row }">
            <tr :data-testid="`agent-row-${asRow(row).id}`" class="hover:bg-brand-harmony-sheer/30">
              <td class="px-5 py-3 text-sm">
                <span class="text-carbon font-medium break-words">{{ asRow(row).name }}</span>
                <UiBadge v-if="asRow(row).kind !== 'foundry'" kind="outline" class="ml-1.5 align-middle">{{ kindLabel(asRow(row)) }}</UiBadge>
              </td>
              <td class="px-5 py-3 text-sm text-carbon-2 break-all" :title="asRow(row).foundryResource ?? undefined">{{ foundryAccountName(asRow(row).foundryResource) ?? 'None' }}</td>
              <td class="px-5 py-3 text-sm text-carbon-2 whitespace-nowrap">{{ fmtUtcDay(asRow(row).firstSeen, { year: true }) }}</td>
              <td class="px-5 py-3 text-sm text-carbon-2 whitespace-nowrap">{{ fmtUtcDay(asRow(row).lastSeen, { year: true }) }}</td>
              <td class="px-5 py-3 text-sm whitespace-nowrap" :data-testid="`agent-cost-${asRow(row).id}`">
                <span v-if="asRow(row).kind !== 'foundry'" class="text-carbon-3">No per-agent figure</span>
                <span v-else-if="asRow(row).costToDateUsd === null" class="text-carbon-3">None read yet</span>
                <span v-else class="text-carbon">{{ fmtUsd(asRow(row).costToDateUsd) }}</span>
              </td>
              <td class="px-5 py-3 text-sm" :data-testid="`agent-project-${asRow(row).id}`">
                <template v-if="asRow(row).link">
                  <span class="text-carbon">{{ asRow(row).link!.projectName }}</span>
                  <span class="text-[11px] text-carbon-3"> · {{ asRow(row).link!.projectCode }} · from {{ fmtUtcDay(asRow(row).link!.fromDay, { year: true }) }}</span>
                </template>
                <span v-else class="text-carbon-3">No project</span>
              </td>
              <td class="px-5 py-3 text-sm whitespace-nowrap">
                <div class="flex items-center justify-end gap-2">
                  <UiButton kind="ghost" size="sm" :data-testid="`agent-link-${asRow(row).id}`" @click="linkTarget = asRow(row)">
                    {{ asRow(row).link ? 'Move' : 'Link to a project' }}
                  </UiButton>
                  <UiButton
                    v-if="asRow(row).link"
                    kind="ghost"
                    size="sm"
                    :data-testid="`agent-unlink-${asRow(row).id}`"
                    @click="confirming = { kind: 'unlink', agent: asRow(row) }"
                  >
                    Unlink
                  </UiButton>
                  <UiButton
                    v-if="asRow(row).kind !== 'foundry'"
                    kind="ghost"
                    size="sm"
                    :data-testid="`agent-remove-${asRow(row).id}`"
                    @click="confirming = { kind: 'remove', agent: asRow(row) }"
                  >
                    Remove
                  </UiButton>
                </div>
              </td>
            </tr>
          </template>
        </AdminDataTable>
      </section>
      <p v-if="data && data.total > agents.length" class="text-sm text-carbon-2" data-testid="agents-truncated">
        Showing the first {{ agents.length }} of {{ data.total }} agents.
      </p>
    </template>

    <AgentLinkDialog :open="!!linkTarget" :agent="linkTarget" :today="today" @close="linkTarget = null" @saved="onSaved" />
    <AgentAddDialog :open="addOpen" @close="addOpen = false" @saved="onSaved" />
    <ConfirmActionDialog
      :open="!!confirming"
      :eyebrow="confirming?.kind === 'remove' ? 'Confirm removal' : 'Confirm unlink'"
      :title="confirming ? (confirming.kind === 'remove' ? `Remove ${confirming.agent.name}?` : `Take ${confirming.agent.name} off its project?`) : ''"
      :confirm-label="confirming?.kind === 'remove' ? 'Remove agent' : 'Unlink'"
      testid="agent-confirm"
      @cancel="confirming = null"
      @confirm="confirmAction"
    >
      <p v-if="confirming?.kind === 'remove'">
        The agent is removed from the list. This works only for an agent that has never been on a project; otherwise end its link instead.
      </p>
      <p v-else>
        From today the agent's cost is on no project and shows under agents with no project. Cost before today stays where it was.
      </p>
    </ConfirmActionDialog>
  </div>
  <div v-else class="max-w-[1600px] mx-auto px-10 py-16 text-center" data-admin-page="/admin/agents">
    <div class="text-lg font-bold text-carbon">Admin access required.</div>
  </div>
</template>
