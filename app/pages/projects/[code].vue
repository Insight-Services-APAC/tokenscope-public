<script setup lang="ts">
import { dateTimeFormat } from '#shared/format/date-time-format'
import { monthLongWords } from '#shared/format/month-words'
import { computed, ref, watchEffect } from 'vue'
import ReportSkeleton from '../../components/reporting/ReportSkeleton.vue'
import DateRangeControl from '../../components/reporting/DateRangeControl.vue'
import ExportCsvButton from '../../components/reporting/ExportCsvButton.vue'
import PrintButton from '../../components/reporting/PrintButton.vue'
import ReportPrintHeader from '../../components/reporting/ReportPrintHeader.vue'
import { providePrintFacts } from '../../components/reporting/print-facts'
import LaneToggle from '../../components/reporting/LaneToggle.vue'
import ProjectChargebackView from '../../components/projects/ChargebackView.vue'
import ManagePanel from '../../components/projects/ManagePanel.vue'
import BudgetRequestCard from '../../components/projects/BudgetRequestCard.vue'
import ProjectCloseOut from '../../components/projects/ProjectCloseOut.vue'
import MoreMenu from '../../components/projects/MoreMenu.vue'
import ProjectActionDrawer from '../../components/projects/ActionDrawer.vue'
import ProjectHeader from '../../components/projects/page/ProjectHeader.vue'
import ProjectMemberBody from '../../components/projects/page/ProjectMemberBody.vue'
import ProjectReportsBody from '../../components/projects/page/ProjectReportsBody.vue'
import { outlookState as standingOfOutlook } from '../../components/projects/page/model'
import { useProjectPage } from '../../composables/useProjectPage'
import { useProjectDrawers } from '../../composables/useProjectDrawers'
import { useEndedMonthView } from '../../composables/useEndedMonthView'
import { PROJECT_LENS_COPY, type SpendLens } from '#shared/usage/lens'
import { peopleCount } from '#shared/usage/assignment-label'

const PROJECT_LENS_CAPTIONS: Record<SpendLens, string> = {
  usage: PROJECT_LENS_COPY.usage.caption,
  chargeback: PROJECT_LENS_COPY.chargeback.caption,
}

const { session, ensure } = useSession()
await ensure()

const page = useProjectPage()
const {
  code, rs, windowQuery, outlookQuery, payload, error, pending, data, cbData, refreshProject,
  refreshBudgetRequests, myBudgetRequests, pendingBudgetRequests, budgetRequestsState, retryBudgetRequests,
  outlook, outlookState, refreshOutlook, hasAgents, agentSection, agentsError, refreshAgents, belowSeen,
  canManage, canRequestBudget, setup, refreshSetup, waitingForManager, requestButtonLabel,
  notFound, drillGrants, reportsDepthEligible, reportsPayload, reportsPending, reportsData, reportsCb,
  workItems, workItemsError, workItemsQuery, workItemsBase, refreshWorkItems, echoedLane, shownLane,
  serverClock, todayIso, reportsFrame, reportsBackRoute,
} = page
await page.loaded

const dashboardEl = ref<HTMLElement | null>(null)
const { manageOpen, manageTab, requestOpen, moreRef, openManage, closeManage } = useProjectDrawers({ canManage, canRequestBudget, waitingForManager, dashboardEl })
const { showMonth, closeOutWindow, closeOutFailed, closeOutRef, forgetCloseOut, usableBounds, monthViewShown, monthViewWaitLine, toggleMonthView } = useEndedMonthView(payload, rs)

const memberBody = ref<InstanceType<typeof ProjectMemberBody> | null>(null)
const reportsBody = ref<InstanceType<typeof ProjectReportsBody> | null>(null)
async function onManaged() {
  // why(invariant): a budget change moves the monthly budget line in the agents section too, so it is read again whenever agents are linked.
  forgetCloseOut()
  await Promise.all([refreshProject?.(), refreshBudgetRequests?.(), refreshOutlook?.(), hasAgents.value ? refreshAgents() : undefined, closeOutRef.value?.refresh(), memberBody.value?.refresh(), reportsBody.value?.refresh(), canManage.value ? refreshSetup?.() : undefined])
}

const projectName = computed(() => payload.value?.project.display_name ?? payload.value?.project.code ?? '')
const agents = computed(() => (hasAgents.value && !agentsError.value ? (agentSection.value ?? null) : null))
const ready = computed(() => (outlookState.value === 'ready' ? outlook.value : null))
const standing = computed(() => (ready.value && data.value && monthViewShown.value ? standingOfOutlook(ready.value) : null))
const rising = computed(() => !!data.value?.velocity.is_flagged && monthViewShown.value && !ready.value?.frame.closed_month)
const printFacts = providePrintFacts()
watchEffect(() => {
  const rp = reportsPayload.value
  if (!payload.value && rp) {
    const rscope = `Project ${rp.project.code}${rp.project.display_name ? `, ${rp.project.display_name}` : ''}`
    const rcb = reportsCb.value
    const rd = reportsData.value
    printFacts.value = rcb
      ? {
          scope: rscope,
          from: rcb.window.from,
          to: rcb.window.to,
          lens: 'chargeback',
          settling: [{ vendor: rcb.chargeback.settling.vendor, state: rcb.chargeback.settling.state }],
        }
      : rd
        ? {
            scope: rscope,
            from: rd.window.from,
            to: rd.window.to,
            lens: 'usage',
            settling: rd.meta.providerStates.map((ps) => ({ vendor: ps.vendor, state: ps.state })),
          }
        : null
    return
  }
  const p = payload.value
  if (!p) {
    printFacts.value = null
    return
  }
  const scope = `Project ${p.project.code}${p.project.display_name ? `, ${p.project.display_name}` : ''}`
  if (!monthViewShown.value) {
    // why(invariant): the printed close-out carries the project's own dates and no other range (issue 986).
    const w = closeOutWindow.value
    printFacts.value = w ? { scope, from: w.from, to: w.to, lens: 'usage', settling: [] } : null
    return
  }
  if (cbData.value) {
    const cb = cbData.value
    printFacts.value = {
      scope,
      from: cb.window.from,
      to: cb.window.to,
      lens: 'chargeback',
      settling: [{ vendor: cb.chargeback.settling.vendor, state: cb.chargeback.settling.state }],
    }
  } else if (data.value) {
    const d = data.value
    printFacts.value = {
      scope,
      from: d.window.from,
      to: d.window.to,
      lens: 'usage',
      settling: d.providerStates.map((ps) => ({ vendor: ps.vendor, state: ps.state })),
    }
  } else {
    printFacts.value = null
  }
})
function monthWordOf(month: string): string {
  return dateTimeFormat('en-US', { month: 'long', year: 'numeric', timeZone: 'UTC' }).format(
    new Date(Date.parse(`${month}-01T00:00:00Z`)),
  )
}
const windowWord = computed(() => {
  const w = payload.value?.window
  if (!w) return ''
  return w.is_month ? monthWordOf(w.month!) : `${w.from} → ${w.to}`
})
type PageWindow = { from: string; to: string; is_month: boolean; month: string | null }
// why(invariant): a month still filling is named to today's date; a whole month and a range are named by their own days.
function periodWords(w: PageWindow): string {
  const today = todayIso.value
  if (!w.is_month || !w.month) return `${fmtUtcDay(w.from)} to ${fmtUtcDay(w.to, { year: true })}`
  if (today && w.month === today.slice(0, 7)) return `${monthLongWords(w.month)}, to ${fmtUtcDay(today)}`
  return monthLongWords(w.month, true)
}
const projectSub = computed(() => {
  const p = payload.value?.project
  if (!p) return ''
  const end = p.ended ? 'ended' : p.last_day ? `ends ${fmtUtcDay(p.last_day, { year: true })}` : null
  return [p.code, p.type, p.wbs_code ? `WBS ${p.wbs_code}` : null, end].filter(Boolean).join(' · ')
})

const allFigures = computed(() => data.value ?? reportsData.value)
const requestsOnPage = computed(() => !!data.value && monthViewShown.value && (outlook.value?.requests?.items.length ?? 0) > 0)
// why(invariant): the people are counted over the page's own period; where the headline counts other days (a project's whole life, or a chosen range beside the current month), the list names its period and states its own total.
const ownFrame = computed(() => {
  const f = outlook.value?.frame
  return !!f && !f.closed_month && (f.kind === 'project' || !!f.range_note)
})
// why(invariant): with no headline to carry the period's total and what it leaves out (it is loading, or failed), the list states both.
const listTotals = computed(() => ownFrame.value || outlookState.value !== 'ready')
const windowParams = computed(() => {
  const w = allFigures.value?.window
  if (!w) return outlookQuery.value
  return w.is_month ? { month: w.month ?? undefined, from: undefined, to: undefined } : { month: undefined, from: w.from, to: w.to }
})
const peopleTitle = (n: number): string => {
  const w = allFigures.value?.window
  return `Who and what${n > 0 ? `: ${peopleCount(n)}` : ''}${ownFrame.value && w ? `, ${periodWords(w)}` : ''}`
}

const askWindow = computed(() => ({ month: rs.month.value ?? undefined, from: rs.from.value ?? undefined, to: rs.to.value ?? undefined }))
const exportFilename = computed(() => {
  const w = payload.value?.window
  const stamp = w?.is_month ? w.month : w ? `${w.from}_${w.to}` : (todayIso.value?.slice(0, 7) ?? 'window')
  const lens = echoedLane.value === 'chargeback' ? '-chargeback' : ''
  return `tokenscope-project-${code.value}-team${lens}-${stamp}.csv`
})
const reportsWindowWord = computed(() => {
  const w = reportsPayload.value?.window
  if (!w) return ''
  return w.is_month && w.month ? monthWordOf(w.month) : `${w.from} → ${w.to}`
})

const reportsPeopleTitle = computed(() => (reportsData.value ? peopleTitle(reportsData.value.contribution.named.length + reportsData.value.contribution.remainder.members) : ''))
const memberPeopleTitle = computed(() => (data.value ? peopleTitle(data.value.team.member_count) : ''))
const reportsPeriodWords = computed(() => (reportsPayload.value ? periodWords(reportsPayload.value.window) : ''))
</script>

<template>
  <div v-if="session" ref="dashboardEl" tabindex="-1" class="px-[max(3vw,16px,calc((100vw_-_1760px)/2))] py-6 pb-20 outline-none" data-testid="project-dashboard">
    <template v-if="payload">
      <ProjectHeader
        :name="projectName"
        :period="monthViewShown ? periodWords(payload.window) : null"
        :sub="projectSub"
        :role="payload.viewer.role === 'manager' ? 'manager' : 'member'"
        :access="payload.viewer.access"
        :manager-name="payload.viewer.manager_name ?? null"
        :standing="standing"
        :rising="rising"
        :lens="monthViewShown && echoedLane === 'chargeback' ? 'Chargeback view' : null"
      >
        <UiButton v-if="canManage && !payload.project.ended" kind="primary" size="sm" aria-haspopup="dialog" data-testid="project-change-budget" @click="openManage('budget')">Change the budget</UiButton>
        <UiButton v-if="canRequestBudget" kind="primary" size="sm" aria-haspopup="dialog" data-testid="project-request-budget" @click="requestOpen = true">{{ requestButtonLabel }}</UiButton>
        <UiButton v-if="canManage" kind="secondary" size="sm" class="border-rule!" aria-haspopup="dialog" data-testid="project-manage-open" @click="openManage()">Manage</UiButton>
        <MoreMenu label="Download" testid="project-download">
          <PrintButton />
          <ExportCsvButton
            v-if="data && monthViewShown && data.viewer.access === 'member'"
            :endpoint="`/api/v1/me/projects/${encodeURIComponent(code)}/team/export`"
            :params="windowQuery"
            :filename="exportFilename"
          />
        </MoreMenu>
        <MoreMenu ref="moreRef">
          <template v-if="monthViewShown">
            <DateRangeControl :bounds="usableBounds" />
            <LaneToggle v-model="shownLane" :captions="PROJECT_LENS_CAPTIONS" />
          </template>
          <p class="basis-full m-0 text-xs text-carbon-2">
            <NuxtLink to="/help#not-the-providers-number" class="underline" data-testid="help-link-not-providers">Why is my number not the provider's?</NuxtLink>
            <NuxtLink to="/help#utc-days" class="ml-3 underline" data-testid="help-link-utc">Days are UTC</NuxtLink>
          </p>
        </MoreMenu>
      </ProjectHeader>
      <ReportPrintHeader :facts="printFacts" :as-of="serverClock?.now ?? null" />

      <div class="space-y-4" data-close-out-scope>
        <p v-if="canManage && waitingForManager > 0 && !requestsOnPage" class="text-sm text-carbon" data-testid="project-requests-waiting">
          {{ waitingForManager }} budget request{{ waitingForManager === 1 ? '' : 's' }} waiting.
          <button type="button" class="font-semibold text-brand-harmony underline" @click="openManage('requests')">Review</button>
        </p>
        <ProjectCloseOut v-if="payload.project.ended" ref="closeOutRef" :code="code" @window="closeOutWindow = $event" @failed="closeOutFailed = $event" />
        <div v-if="payload.project.ended" class="print:hidden" data-testid="ended-month-toggle-row">
          <UiButton kind="secondary" size="sm" :aria-expanded="showMonth ? 'true' : 'false'" aria-controls="ended-month-view" data-testid="ended-month-toggle" @click="toggleMonthView">
            {{ showMonth ? 'Hide the month view' : 'Show a month' }}
          </UiButton>
        </div>
        <p v-if="showMonth && !monthViewShown" class="text-sm text-carbon-3" role="status" data-testid="ended-month-loading">{{ monthViewWaitLine }}</p>
        <div v-if="monthViewShown" id="ended-month-view" class="space-y-4" data-testid="project-month-view">
          <ProjectChargebackView v-if="cbData" :block="cbData.chargeback" :window="cbData.window" :window-word="windowWord">
            <template #actions>
              <ExportCsvButton
                v-if="cbData.viewer.access === 'member'"
                :endpoint="`/api/v1/me/projects/${encodeURIComponent(code)}/team/export`"
                :params="windowQuery"
                :filename="exportFilename"
              />
            </template>
          </ProjectChargebackView>
          <ProjectMemberBody
            v-if="data"
            ref="memberBody"
            :data="data"
            :outlook="outlook"
            :state="outlookState"
            :me="session.teammateId ?? null"
            :base="workItemsBase"
            :can-manage="canManage"
            :can-ask="canRequestBudget"
            :ask-label="requestButtonLabel"
            :setup="setup ?? null"
            :agents="agents"
            :work-items="workItems ?? null"
            :work-items-failed="!!workItemsError"
            :work-items-query="workItemsQuery"
            :window-params="windowParams"
            :ask-window="askWindow"
            :period-word="windowWord"
            :people-title="memberPeopleTitle"
            :list-totals="listTotals"
            @changed="onManaged"
            @manage="openManage"
            @ask="requestOpen = true"
            @retry="refreshOutlook?.()"
            @retry-work="refreshWorkItems()"
            @below="belowSeen = true"
          />
        </div>
      </div>

      <ProjectActionDrawer v-if="canRequestBudget" :open="requestOpen" title="Ask for budget" :eyebrow="projectName" testid="project-request-drawer" @close="requestOpen = false">
        <BudgetRequestCard
          :project-id="payload.project.id"
          :ended="payload.project.ended"
          :mine="myBudgetRequests"
          :requests-state="budgetRequestsState"
          :prefill="outlook?.budget_request_prefill ?? null"
          @changed="onManaged"
          @retry="retryBudgetRequests"
        />
      </ProjectActionDrawer>
      <ProjectActionDrawer v-if="canManage" :open="manageOpen" title="Manage this project" :eyebrow="projectName" testid="project-manage-drawer" @close="closeManage">
        <ManagePanel
          v-model:tab="manageTab"
          :project-id="payload.project.id"
          :project-code="payload.project.code"
          :end-date="payload.project.end_date"
          :ended="payload.project.ended"
          :project-type="payload.project.type"
          :pursuit-outcome="payload.project.pursuit_outcome ?? null"
          :budget-allocation-id="payload.viewer.budget_allocation_id"
          :budget-topup-allocation-id="payload.viewer.budget_topup_allocation_id ?? null"
          :today-utc="todayIso"
          :pending-requests="pendingBudgetRequests"
          :requests-state="budgetRequestsState"
          @changed="onManaged"
          @retry="retryBudgetRequests"
        />
      </ProjectActionDrawer>
    </template>

    <ProjectReportsBody
      v-else-if="reportsPayload"
      ref="reportsBody"
      v-model:lane="shownLane"
      :payload="reportsPayload"
      :data="reportsData"
      :cb="reportsCb"
      :outlook="outlook"
      :state="outlookState"
      :base="workItemsBase"
      :grants="drillGrants"
      :frame="reportsFrame"
      :back-route="reportsBackRoute"
      :agents="agents"
      :work-items="workItems"
      :work-items-failed="!!workItemsError"
      :work-items-query="workItemsQuery"
      :window-params="windowParams"
      :people-title="reportsPeopleTitle"
      :list-totals="listTotals"
      :period-words="reportsPeriodWords"
      :window-word="reportsWindowWord"
      :print-facts="printFacts"
      :as-of="serverClock?.now ?? null"
      @retry="refreshOutlook?.()"
      @retry-work="refreshWorkItems()"
      @changed="onManaged"
      @below="belowSeen = true"
    />

    <ReportSkeleton v-else-if="reportsDepthEligible && reportsPending" :kpis="2" :rows="6" />

    <UiEmptyState v-else-if="notFound" headline="Project not found" sub="No project with this code among your current memberships." />
    <UiEmptyState v-else-if="error" headline="Couldn't load this project" sub="Something went wrong fetching the dashboard. Refresh to try again." data-testid="project-dashboard-error" />
    <ReportSkeleton v-else-if="pending" :kpis="4" :rows="6" />
  </div>
</template>
