<script setup lang="ts">
import { computed, ref, watch } from 'vue'
import UiButton from '../ui/Button.vue'
import UiCard from '../ui/Card.vue'
import UiFetchErrorBanner from '../ui/FetchErrorBanner.vue'
import KitSwitch from '../kit/KitSwitch.vue'
import AdminPageSkeleton from '../admin/AdminPageSkeleton.vue'
import FeedbackMessages from './FeedbackMessages.vue'
import FeedbackIssueDialog from './FeedbackIssueDialog.vue'
import { apiErrorDetail } from '../../composables/useApiError'
import { useViewerZone } from '../../composables/useViewerZone'
import { fmtInstant } from '../../composables/useFormat'
import { roleLabel } from '#shared/auth/roles'
import {
  FEEDBACK_KIND_LABELS,
  FEEDBACK_STATES,
  FEEDBACK_STATE_LABELS,
  FEEDBACK_TEXT_MAX,
  type AdminFeedbackDetail,
  type FeedbackState,
} from '#shared/schemas/feedback'

const props = defineProps<{ id: string }>()
const emit = defineEmits<{ changed: [] }>()
const { timeZone } = useViewerZone()

const detail = ref<AdminFeedbackDetail | null>(null)
const loadError = ref<unknown>(null)
const picture = ref<string | null>(null)
const answer = ref('')
const state = ref<string>('new')
const address = ref('')
const busy = ref(false)
const saveError = ref<string | null>(null)
const issueError = ref<string | null>(null)
const pictureError = ref<string | null>(null)
const dialog = ref(false)

const url = () => `/api/v1/admin/feedback/${encodeURIComponent(props.id)}`
const states = FEEDBACK_STATES.map((s) => ({ key: s, label: FEEDBACK_STATE_LABELS[s] }))
const changedState = computed(() => detail.value !== null && state.value !== detail.value.state)

function adopt(d: AdminFeedbackDetail) {
  detail.value = d
  state.value = d.state
}

async function load() {
  const asked = props.id
  loadError.value = null
  try {
    const d = await $fetch<AdminFeedbackDetail>(url())
    if (asked === props.id) adopt(d)
  } catch (e) {
    if (asked === props.id) loadError.value = e
  }
}

// why(security): another item never shows the last one's picture or half-written answer; the bytes are held only while open.
watch(
  () => props.id,
  () => {
    detail.value = null
    picture.value = null
    answer.value = ''
    address.value = ''
    saveError.value = null
    issueError.value = null
    pictureError.value = null
    dialog.value = false
    void load()
  },
  { immediate: true },
)

async function showPicture() {
  const asked = props.id
  pictureError.value = null
  try {
    const blob = await $fetch<Blob>(`${url()}/picture`, { method: 'POST', responseType: 'blob' })
    // why(security): a data: address, because the content security policy allows no blob: pictures.
    const data = await new Promise<string>((resolve, reject) => {
      const reader = new FileReader()
      reader.onload = () => resolve(String(reader.result))
      reader.onerror = () => reject(reader.error)
      reader.readAsDataURL(blob)
    })
    if (asked === props.id) picture.value = data
  } catch (e) {
    if (asked === props.id) pictureError.value = apiErrorDetail(e, 'The picture could not be shown.')
  }
}

async function save() {
  const text = answer.value.trim()
  if (busy.value || (!text && !changedState.value)) return
  const asked = props.id
  const typed = answer.value
  const picked = state.value
  busy.value = true
  saveError.value = null
  try {
    const d = await $fetch<AdminFeedbackDetail>(url(), {
      method: 'PATCH',
      body: { ...(text ? { text } : {}), ...(changedState.value ? { state: state.value as FeedbackState } : {}) },
    })
    emit('changed')
    // why(invariant): another item may be open by now, or this one changed since; a late result clears only what it saved.
    if (asked !== props.id) return
    if (answer.value === typed) answer.value = ''
    detail.value = d
    if (state.value === picked) state.value = d.state
  } catch (e) {
    if (asked === props.id) saveError.value = apiErrorDetail(e, 'This could not be saved.')
  } finally {
    busy.value = false
  }
}

async function saveAddress(value: string | null) {
  if (busy.value) return
  const asked = props.id
  busy.value = true
  issueError.value = null
  try {
    const d = await $fetch<AdminFeedbackDetail>(`${url()}/issue`, { method: 'PUT', body: { url: value } })
    emit('changed')
    if (asked !== props.id) return
    address.value = ''
    detail.value = d
  } catch (e) {
    if (asked === props.id) issueError.value = apiErrorDetail(e, 'The address could not be saved.')
  } finally {
    busy.value = false
  }
}
</script>

<template>
  <UiCard data-testid="feedback-detail">
    <UiFetchErrorBanner v-if="loadError" :error="loadError" label="this feedback" @retry="load" />
    <AdminPageSkeleton v-else-if="!detail" :rows="5" :toolbar="false" />
    <div v-else class="space-y-4">
      <div>
        <h2 class="break-words text-lg font-bold text-carbon">{{ detail.name }}</h2>
        <p class="mt-1 text-[13px] text-carbon-3">
          {{ detail.sender }}, {{ roleLabel(detail.sender_role) }} · {{ FEEDBACK_KIND_LABELS[detail.kind] }} · {{ fmtInstant(detail.created_at, timeZone) }}
        </p>
        <p class="break-words text-[13px] text-carbon-3">{{ detail.page_path }} · version {{ detail.app_version }} · {{ detail.browser }}</p>
      </div>

      <p class="whitespace-pre-wrap break-words text-sm text-carbon" data-testid="feedback-detail-text">{{ detail.text }}</p>

      <div v-if="detail.has_picture">
        <img v-if="picture" :src="picture" alt="The picture sent with this feedback" class="max-w-full rounded-lg border border-rule">
        <template v-else>
          <UiButton size="sm" data-testid="feedback-show-picture" @click="showPicture">Show the picture</UiButton>
          <p class="mt-1 text-[13px] text-carbon-3">Showing it is recorded in the audit log.</p>
        </template>
        <p v-if="pictureError" role="alert" class="mt-1 text-sm text-rag-red">{{ pictureError }}</p>
      </div>

      <FeedbackMessages :messages="detail.messages" />

      <form class="space-y-3" @submit.prevent="save">
        <div>
          <label for="feedback-answer" class="block text-sm font-semibold text-carbon">Answer</label>
          <textarea
            id="feedback-answer"
            v-model="answer"
            rows="4"
            :maxlength="FEEDBACK_TEXT_MAX"
            class="mt-1 w-full rounded-lg border border-rule bg-white px-3 py-2 text-sm"
            data-testid="feedback-answer"
          />
        </div>
        <div>
          <p class="mb-1 text-sm font-semibold text-carbon">State</p>
          <KitSwitch v-model="state" :options="states" label="State" />
        </div>
        <p v-if="saveError" role="alert" class="text-sm text-rag-red">{{ saveError }}</p>
        <div class="flex flex-wrap justify-end gap-2">
          <UiButton v-if="detail.issue_draft" data-testid="feedback-make-issue" @click="dialog = true">Make a GitHub issue</UiButton>
          <UiButton kind="primary" type="submit" :disabled="busy || (!answer.trim() && !changedState)" data-testid="feedback-save">Save and send</UiButton>
        </div>
      </form>

      <div v-if="detail.issue_url" class="flex flex-wrap items-center gap-3 text-sm" data-testid="feedback-issue-link">
        <a :href="detail.issue_url" target="_blank" rel="noopener noreferrer" class="break-all font-semibold text-brand-harmony underline">{{ detail.issue_url }}</a>
        <UiButton v-if="detail.issue_by_hand" kind="ghost" size="sm" :disabled="busy" data-testid="feedback-address-remove" @click="saveAddress(null)">Remove address</UiButton>
      </div>
      <form v-else-if="detail.issue_draft" class="flex flex-wrap items-end gap-2" @submit.prevent="saveAddress(address.trim())">
        <div class="min-w-0 flex-1">
          <label for="feedback-address" class="block text-sm font-semibold text-carbon">Address of the issue</label>
          <input
            id="feedback-address"
            v-model="address"
            type="url"
            required
            placeholder="Paste it when it is made"
            class="mt-1 w-full rounded-md border border-calm-2 px-3 py-2 text-sm"
            data-testid="feedback-address"
          >
        </div>
        <UiButton type="submit" :disabled="busy || !address.trim()" data-testid="feedback-address-save">Save</UiButton>
      </form>
      <p v-if="detail.issue_note" class="text-sm text-carbon-2" data-testid="feedback-issue-note">{{ detail.issue_note }}</p>
      <p v-if="issueError" role="alert" class="text-sm text-rag-red">{{ issueError }}</p>

      <FeedbackIssueDialog v-if="dialog && detail.issue_draft" :draft="detail.issue_draft" @close="dialog = false" />
    </div>
  </UiCard>
</template>
