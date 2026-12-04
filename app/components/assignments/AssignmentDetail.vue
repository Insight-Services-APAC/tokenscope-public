<script setup lang="ts">
import { computed, onMounted, ref, watch } from 'vue'
import UiBadge from '../ui/Badge.vue'
import UiButton from '../ui/Button.vue'
import UiCard from '../ui/Card.vue'
import ConfirmActionDialog from '../admin/ConfirmActionDialog.vue'
import { useViewerZone } from '../../composables/useViewerZone'
import { mutationErrorDetail } from '../../composables/useApiError'
import { fmtInstant, fmtUtcDay } from '../../composables/useFormat'
import { peopleCount } from '#shared/usage/assignment-label'
import {
  assignmentFlags,
  assignmentPeriod,
  assignmentState,
  assignmentTools,
  assignmentWhoOf,
  countsTowards,
  estimateText,
} from './assignment-copy'
import type { AssignmentPreview, AssignmentView } from '#shared/schemas/usage-assignment'

const props = defineProps<{ a: AssignmentView; today: string }>()
const emit = defineEmits<{
  close: []
  edit: []
  changed: [result: { message: string; gone: boolean }]
}>()

type Action = 'accept' | 'decline' | 'confirm' | 'end' | 'delete'

const { timeZone, isLocal } = useViewerZone()
const zoneMark = computed(() => (isLocal.value ? '' : ' UTC'))
const base = computed(() => `/api/v1/assignments/${encodeURIComponent(props.a.id)}`)

const state = computed(() =>
  assignmentState(props.a, props.today, props.a.lapseAt ? `${fmtInstant(props.a.lapseAt, timeZone.value)}${zoneMark.value}` : null),
)
const flags = computed(() => assignmentFlags(props.a))
const isChange = computed(() => props.a.replacesId !== null)
const counting = computed(() => props.a.status === 'active')
const open = computed(() => props.a.status === 'active' || props.a.status === 'waiting')

const estimate = ref<AssignmentPreview | null>(null)
const estimateError = ref<string | null>(null)
const estimating = ref(false)
let estimateSeq = 0
const ESTIMATE_FAILED = 'The estimate could not be worked out.'
async function loadEstimate() {
  const seq = ++estimateSeq
  estimate.value = null
  estimateError.value = null
  if (!open.value) return
  estimating.value = true
  try {
    const p = await $fetch<AssignmentPreview>(`${base.value}/preview`, { method: 'POST' })
    if (seq === estimateSeq) estimate.value = p
  } catch (e: unknown) {
    if (seq === estimateSeq) estimateError.value = mutationErrorDetail(e, ESTIMATE_FAILED, ESTIMATE_FAILED)
  } finally {
    if (seq === estimateSeq) estimating.value = false
  }
}
onMounted(loadEstimate)
watch(() => [props.a.id, props.a.version] as const, loadEstimate)

const estimateWords = computed(() => {
  const p = estimate.value
  if (!p) return null
  return estimateText(p, {
    names: new Map(props.a.shares.map((s) => [s.projectId, s.projectName] as const)),
    fromDay: props.a.fromDay,
    toDay: props.a.toDay,
    today: props.today,
    asOfText: `${fmtInstant(p.asOf, timeZone.value)}${zoneMark.value}`,
    stored: counting.value ? 'counting' : 'waiting',
  })
})

const action = ref<Action | null>(null)
const note = ref('')
const endDay = ref('')
const busy = ref(false)
const actionError = ref<string | null>(null)

function ask(which: Action) {
  action.value = which
  note.value = ''
  endDay.value = props.today
  actionError.value = null
}

const notStarted = computed(() => props.a.fromDay > props.today)
const deleteWord = computed(() => (isChange.value || props.a.status === 'waiting' ? 'Withdraw' : 'Delete'))
const dialog = computed(() => {
  switch (action.value) {
    case 'accept':
      return { title: isChange.value ? 'Accept this change?' : 'Accept this assignment?', confirm: 'Accept' }
    case 'decline':
      return { title: isChange.value ? 'Decline this change?' : 'Decline this assignment?', confirm: 'Decline' }
    case 'confirm':
      return { title: 'Is this assignment still right?', confirm: 'Yes, keep it' }
    case 'end':
      return notStarted.value
        ? { title: 'Withdraw this assignment?', confirm: 'Withdraw it' }
        : { title: 'End this assignment?', confirm: 'End it' }
    case 'delete':
      return {
        title: isChange.value ? 'Withdraw this change?' : `${deleteWord.value} this assignment?`,
        confirm: `${deleteWord.value} it`,
      }
    default:
      return { title: '', confirm: '' }
  }
})

const UNKNOWN = 'That did not finish, so it may or may not have been done. Reload the list and check before trying again.'

async function run() {
  const which = action.value
  if (!which || busy.value) return
  busy.value = true
  actionError.value = null
  try {
    if (which === 'accept' || which === 'decline') {
      await $fetch(`${base.value}/decision`, {
        method: 'POST',
        body: { decision: which, version: props.a.version, note: note.value.trim() || null },
      })
      emit('changed', {
        message: which === 'accept' ? 'Accepted. It counts once every project it names has accepted.' : 'Declined. Nothing counts through it.',
        gone: false,
      })
    } else if (which === 'confirm') {
      await $fetch(`${base.value}/confirm`, { method: 'POST' })
      emit('changed', { message: 'Confirmed. You are asked again in 90 days.', gone: false })
    } else if (which === 'end') {
      const earlier = !notStarted.value && props.a.can.delete && endDay.value && endDay.value < props.today
      const r = await $fetch<{ status: string; toDay: string | null }>(`${base.value}/end`, {
        method: 'POST',
        body: earlier ? { toDay: endDay.value } : {},
      })
      emit('changed', {
        message:
          r.status === 'deleted'
            ? 'Withdrawn. It had not started, so nothing had counted.'
            : `Ended. Its last day is ${fmtUtcDay(r.toDay, { year: true })}; what counted up to then stays counted.`,
        gone: r.status === 'deleted',
      })
    } else {
      await $fetch(base.value, { method: 'DELETE' })
      emit('changed', {
        message: isChange.value
          ? 'The change was withdrawn. The assignment stays as it was accepted.'
          : props.a.status === 'waiting'
            ? 'Withdrawn. Nothing had counted through it.'
            : 'Deleted. The usage it counted goes back to where it was before, except days on a project that has ended and days too old to change. Figures say "updating" until that is done.',
        gone: true,
      })
    }
    action.value = null
  } catch (e: unknown) {
    actionError.value = mutationErrorDetail(e, 'That was refused.', UNKNOWN)
  } finally {
    busy.value = false
  }
}
</script>

<template>
  <UiCard class="mb-6" data-testid="assignment-detail" :data-assignment="a.id">
    <div class="flex items-start justify-between gap-4 flex-wrap">
      <div class="min-w-0">
        <p class="text-[11px] font-bold uppercase tracking-[1.4px] text-brand-harmony">
          {{ isChange ? 'A change to an assignment' : 'Assignment' }}
        </p>
        <h2 class="text-xl font-bold text-carbon mt-0.5" data-testid="assignment-detail-who">
          {{ assignmentWhoOf(a) }}
          <span class="text-carbon-3 font-normal text-base">· {{ peopleCount(a.coveredCount) }}</span>
        </h2>
        <p class="text-sm text-carbon-2 mt-1" data-testid="assignment-detail-towards">
          Counts towards <span class="font-bold text-carbon">{{ countsTowards(a.shares) }}</span>
        </p>
      </div>
      <UiButton kind="ghost" size="sm" data-testid="assignment-detail-close" @click="emit('close')">Close</UiButton>
    </div>

    <div class="mt-3 flex items-start gap-2 flex-wrap" data-testid="assignment-detail-state" :data-state="state.key">
      <UiBadge :kind="state.kind">{{ state.label }}</UiBadge>
      <p v-if="state.detail" class="text-sm text-carbon-2 flex-1 min-w-[16rem]">{{ state.detail }}</p>
    </div>
    <ul v-if="flags.length" class="mt-2 space-y-1">
      <li v-for="f in flags" :key="f.key" class="text-sm text-carbon-2" :data-testid="`assignment-flag-${f.key}`">
        {{ f.text }}
      </li>
    </ul>
    <p v-if="a.changeId" class="mt-1 text-sm">
      <NuxtLink :to="`/assignments?id=${encodeURIComponent(a.changeId)}`" class="underline text-brand-harmony" data-testid="assignment-open-change">
        Open the change that is waiting
      </NuxtLink>
    </p>
    <p v-if="a.replacesId" class="mt-1 text-sm">
      <NuxtLink :to="`/assignments?id=${encodeURIComponent(a.replacesId)}`" class="underline text-brand-harmony" data-testid="assignment-open-original">
        Open the assignment it would change
      </NuxtLink>
    </p>

    <dl class="mt-4 grid grid-cols-1 sm:grid-cols-2 gap-x-8 gap-y-2 text-sm">
      <div>
        <dt class="text-[12px] text-carbon-3">Days (UTC)</dt>
        <dd class="text-carbon" data-testid="assignment-detail-period">{{ assignmentPeriod(a.fromDay, a.toDay) }}</dd>
      </div>
      <div>
        <dt class="text-[12px] text-carbon-3">Tools</dt>
        <dd class="text-carbon">{{ assignmentTools(a.tools) }}</dd>
      </div>
      <div v-if="a.activity">
        <dt class="text-[12px] text-carbon-3">Kind of work</dt>
        <dd class="text-carbon">{{ a.activity }}</dd>
      </div>
      <div>
        <dt class="text-[12px] text-carbon-3">Made by</dt>
        <dd class="text-carbon">
          {{ a.createdBy.name }}, {{ fmtInstant(a.createdAt, timeZone) }}{{ zoneMark }}
        </dd>
      </div>
      <div v-if="a.people.length" class="sm:col-span-2">
        <dt class="text-[12px] text-carbon-3">Named people</dt>
        <dd class="text-carbon" data-testid="assignment-detail-people">
          {{ a.people.map((p) => p.name).join(', ') }}
          <template v-if="a.peopleCount > a.people.length"> and {{ a.peopleCount - a.people.length }} more</template>
        </dd>
      </div>
      <div v-if="a.note" class="sm:col-span-2">
        <dt class="text-[12px] text-carbon-3">Note</dt>
        <dd class="text-carbon whitespace-pre-line" data-testid="assignment-detail-note">{{ a.note }}</dd>
      </div>
    </dl>
    <p v-if="a.shares.length > 1" class="mt-2 text-[12px] text-carbon-2">
      <template v-for="(s, i) in a.shares" :key="s.projectId">
        {{ i > 0 ? ' · ' : '' }}{{ s.projectName }} {{ s.pct }}%: {{ s.projectEnded ? 'project ended' : s.accepted ? 'accepted' : 'not accepted yet' }}
      </template>
    </p>

    <section
      v-if="open"
      class="mt-4 rounded-lg bg-brand-harmony-sheer/50 px-4 py-3"
      aria-live="polite"
      data-testid="assignment-detail-estimate"
    >
      <p class="text-xs font-bold uppercase tracking-[1.2px] text-carbon-2">
        {{ counting ? 'What it counts' : 'What it would do' }}
      </p>
      <p v-if="estimating" class="text-[13px] text-carbon-2 mt-1">Working out the estimate…</p>
      <p v-else-if="estimateError" class="text-[13px] text-rag-red mt-1" data-testid="assignment-detail-estimate-error">
        {{ estimateError }}
        <UiButton kind="ghost" size="sm" class="ml-2" data-testid="assignment-detail-estimate-retry" @click="loadEstimate">Try again</UiButton>
      </p>
      <template v-else-if="estimateWords">
        <p class="text-[14px] text-carbon mt-1" data-testid="assignment-detail-estimate-headline">{{ estimateWords.headline }}</p>
        <ul v-if="estimateWords.lines.length" class="mt-1.5 space-y-1">
          <li
            v-for="l in estimateWords.lines"
            :key="l.key"
            class="text-[13px]"
            :class="l.warn ? 'text-carbon font-bold' : 'text-carbon-2'"
          >
            {{ l.text }}
          </li>
        </ul>
      </template>
    </section>

    <div class="mt-4 flex flex-wrap gap-2" data-testid="assignment-detail-actions">
      <template v-if="a.can.decide">
        <UiButton kind="primary" data-testid="assignment-accept" @click="ask('accept')">Accept</UiButton>
        <UiButton kind="secondary" data-testid="assignment-decline" @click="ask('decline')">Decline</UiButton>
      </template>
      <UiButton v-if="a.can.confirm && a.confirmDue" kind="primary" data-testid="assignment-confirm" @click="ask('confirm')">
        It is still right
      </UiButton>
      <UiButton v-if="a.can.edit" kind="secondary" data-testid="assignment-edit" @click="emit('edit')">Change</UiButton>
      <UiButton v-if="a.can.end" kind="secondary" data-testid="assignment-end" @click="ask('end')">
        {{ notStarted ? 'Withdraw' : 'End' }}
      </UiButton>
      <UiButton v-if="a.can.delete" kind="ghost" data-testid="assignment-delete" @click="ask('delete')">{{ deleteWord }}</UiButton>
    </div>

    <ConfirmActionDialog
      :open="action !== null"
      eyebrow="Assignments"
      :title="dialog.title"
      :confirm-label="busy ? 'Working…' : dialog.confirm"
      testid="assignment-action"
      @cancel="action = null"
      @confirm="run"
    >
      <template v-if="action === 'accept'">
        <p>
          Usage of {{ peopleCount(a.coveredCount) }} then counts towards your project {{ a.toDay ? 'for ' : '' }}{{ assignmentPeriod(a.fromDay, a.toDay) }},
          unless a person says otherwise. Your project's budget, alerts and forecast work on the whole figure.
        </p>
        <p v-if="a.shares.length > 1">In a split, nothing counts until every project has accepted.</p>
      </template>
      <p v-else-if="action === 'decline'">
        Nothing counts through it. {{ a.createdBy.name }} is told, with your note if you leave one.
      </p>
      <p v-else-if="action === 'confirm'">
        It has no end date, so it keeps counting. You are asked again in 90 days. If it is no longer right, end it instead.
      </p>
      <template v-else-if="action === 'end'">
        <p v-if="notStarted">It has not started, so nothing has counted. It is taken back whole.</p>
        <template v-else>
          <p>
            It stops after its last day. What counted up to then stays counted; later usage goes back to
            "not broken down yet" unless something else covers it.
          </p>
          <div v-if="a.can.delete">
            <label for="assignment-end-day" class="block text-[12px] text-carbon-2">Last day (UTC)</label>
            <input
              id="assignment-end-day"
              v-model="endDay"
              type="date"
              :min="a.fromDay"
              :max="today"
              class="px-3 py-1.5 text-sm border border-calm-2 rounded-md focus:border-brand-harmony"
              data-testid="assignment-end-day"
            >
            <p class="text-[12px] text-carbon-2 mt-1">
              Today, or an earlier day to take back days that already counted.
            </p>
          </div>
          <p v-else class="text-[12px] text-carbon-2">Its last day is today, {{ fmtUtcDay(today, { year: true }) }}.</p>
        </template>
      </template>
      <template v-else-if="action === 'delete'">
        <p v-if="isChange">The change is taken back. The assignment stays as it was accepted.</p>
        <p v-else-if="a.status === 'waiting'">It was never accepted, so nothing counted. The request is taken back.</p>
        <p v-else>
          Deleting undoes all of it, from its first day: the usage it counted goes back to where it was before.
          Days on a project that has ended stay there, and so do days too old to change. To keep what has
          counted so far, end it instead.
        </p>
      </template>
      <div v-if="action === 'accept' || action === 'decline'">
        <label for="assignment-decision-note" class="block text-[12px] text-carbon-2">Note (optional)</label>
        <textarea
          id="assignment-decision-note"
          v-model="note"
          maxlength="500"
          rows="2"
          class="mt-0.5 w-full px-3 py-1.5 text-sm border border-calm-2 rounded-md focus:border-brand-harmony"
          data-testid="assignment-decision-note"
        />
      </div>
      <p v-if="actionError" class="text-rag-red" role="alert" data-testid="assignment-action-error">{{ actionError }}</p>
    </ConfirmActionDialog>
  </UiCard>
</template>
