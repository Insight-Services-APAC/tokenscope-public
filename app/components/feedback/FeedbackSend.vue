<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, onMounted, ref, shallowRef } from 'vue'
import UiButton from '../ui/Button.vue'
import KitSwitch from '../kit/KitSwitch.vue'
import FeedbackPictureEditor from './FeedbackPictureEditor.vue'
import { emptyDraft, useFeedbackDraft } from '../../composables/useFeedback'
import { apiErrorDetail } from '../../composables/useApiError'
import { feedbackPageName, feedbackPagePath } from '../../utils/feedback-page'
import { blobBase64, canCapturePage, loadPictureFile, takePagePicture, PICTURE_UNREADABLE } from '../../utils/feedback-picture'
import {
  FEEDBACK_KINDS,
  FEEDBACK_KIND_LABELS,
  FEEDBACK_PER_DAY,
  FEEDBACK_TEXT_MAX,
  type FeedbackKind,
} from '#shared/schemas/feedback'

const props = defineProps<{ pictures: boolean; issues: boolean; leftToday: number }>()
const emit = defineEmits<{ sent: []; refused: []; conceal: [boolean]; close: [] }>()

const LIMIT_TEXT = `You have sent ${FEEDBACK_PER_DAY} pieces of feedback today, the most for one day. The count starts again at midnight UTC.`
const COUNT_FROM = FEEDBACK_TEXT_MAX - 200

const draft = useFeedbackDraft()
const route = useRoute()
const pageName = computed(() => feedbackPageName(route.path))
const kinds = FEEDBACK_KINDS.map((k) => ({ key: k, label: FEEDBACK_KIND_LABELS[k] }))
const kind = computed({ get: () => draft.value.kind as string, set: (k: string) => (draft.value.kind = k as FeedbackKind) })

const sending = ref(false)
const sent = ref(false)
const error = ref<string | null>(null)
const limitHit = ref(false)
const atLimit = computed(() => limitHit.value || props.leftToday <= 0)

const capture = canCapturePage()
const taking = ref(false)
const problem = ref<string | null>(null)
const editing = shallowRef<HTMLCanvasElement | null>(null)
const root = ref<HTMLElement | null>(null)

// why(invariant): the button that had the focus is gone or was hidden, and focus left on the page behind gets past the drawer's trap.
async function focusOn(selector: string) {
  await nextTick()
  root.value?.querySelector<HTMLElement>(selector)?.focus()
}
const PICTURE_CONTROL = '[data-testid="feedback-picture"] button, [data-testid="feedback-file"]'

async function take() {
  if (taking.value) return
  problem.value = null
  taking.value = true
  emit('conceal', true)
  try {
    const result = await takePagePicture()
    if (result.ok) editing.value = result.canvas
    else problem.value = result.problem
  } finally {
    taking.value = false
    emit('conceal', false)
    if (!editing.value) void focusOn(PICTURE_CONTROL)
  }
}

async function useFile(file: Blob) {
  problem.value = null
  try {
    editing.value = await loadPictureFile(file)
  } catch {
    problem.value = PICTURE_UNREADABLE
  }
}
function picked(ev: Event) {
  const input = ev.target as HTMLInputElement
  const file = input.files?.[0]
  input.value = ''
  if (file) void useFile(file)
}
function pasted(ev: ClipboardEvent) {
  if (!props.pictures || editing.value || sent.value) return
  const file = Array.from(ev.clipboardData?.files ?? []).find((f) => f.type.startsWith('image/'))
  if (!file) return
  ev.preventDefault()
  void useFile(file)
}
onMounted(() => document.addEventListener('paste', pasted))
onBeforeUnmount(() => {
  document.removeEventListener('paste', pasted)
  emit('conceal', false)
})

async function keep(blob: Blob) {
  draft.value.picture = { type: 'image/jpeg', base64: await blobBase64(blob) }
  editing.value = null
  void focusOn(PICTURE_CONTROL)
}
function discard() {
  editing.value = null
  void focusOn(PICTURE_CONTROL)
}

async function send() {
  const text = draft.value.text.trim()
  if (!text || sending.value || atLimit.value) return
  const was = { ...draft.value }
  sending.value = true
  error.value = null
  try {
    await $fetch('/api/v1/me/feedback', {
      method: 'POST',
      body: {
        kind: draft.value.kind,
        text,
        page_path: feedbackPagePath(route.path),
        page_name: pageName.value,
        ...(props.pictures && draft.value.picture ? { picture: draft.value.picture } : {}),
      },
    })
    // why(invariant): the drawer may be closed, opened and typed in again before this answer; only the draft that was sent goes.
    const now = draft.value
    if (now.text === was.text && now.kind === was.kind && now.picture === was.picture) draft.value = emptyDraft()
    sent.value = true
    void focusOn('[data-testid="feedback-sent"] button')
    emit('sent')
  } catch (e) {
    const status = (e as { statusCode?: number; status?: number })?.statusCode ?? (e as { status?: number })?.status
    if (status === 429) limitHit.value = true
    else {
      error.value = apiErrorDetail(e, 'Your feedback could not be sent.')
      if (status === 403) emit('refused')
    }
  } finally {
    sending.value = false
  }
}
</script>

<template>
  <div ref="root">
    <div v-if="sent" role="status" data-testid="feedback-sent">
      <p class="text-base font-bold text-carbon">Sent. The answer comes to your Inbox.</p>
      <p class="mt-1 text-sm text-carbon-2">You find it under My feedback too.</p>
      <UiButton class="mt-4" @click="emit('close')">Close</UiButton>
    </div>

    <FeedbackPictureEditor v-else-if="editing" :source="editing" :issues="issues" @use="keep" @discard="discard" />

    <form v-else class="space-y-4" data-testid="feedback-form" @submit.prevent="send">
      <KitSwitch v-model="kind" :options="kinds" label="Kind of feedback" />

      <div>
        <label for="feedback-text" class="block text-sm font-semibold text-carbon">What happened, or what would help?</label>
        <textarea
          id="feedback-text"
          v-model="draft.text"
          rows="6"
          required
          :maxlength="FEEDBACK_TEXT_MAX"
          class="mt-1 w-full rounded-lg border border-rule bg-white px-3 py-2 text-sm text-carbon focus-visible:outline-2 focus-visible:outline-brand-harmony"
          data-testid="feedback-text"
        />
        <p v-if="draft.text.length >= COUNT_FROM" class="text-right text-[13px] text-carbon-3" data-testid="feedback-count">
          {{ draft.text.length }} of {{ FEEDBACK_TEXT_MAX }}
        </p>
      </div>

      <div v-if="pictures" data-testid="feedback-picture">
        <p class="text-sm font-semibold text-carbon">Picture <span class="font-normal text-carbon-3">(optional)</span></p>
        <div v-if="draft.picture" class="mt-1 flex flex-wrap items-end gap-3">
          <img :src="`data:${draft.picture.type};base64,${draft.picture.base64}`" alt="The picture to send" class="max-h-40 max-w-full rounded-lg border border-rule">
          <UiButton size="sm" data-testid="feedback-picture-remove" @click="draft.picture = null">Leave the picture out</UiButton>
        </div>
        <div v-else class="mt-1 flex flex-wrap items-center gap-2">
          <UiButton v-if="capture" size="sm" :disabled="taking" data-testid="feedback-take" @click="take">Take a picture of this page</UiButton>
          <label class="inline-flex cursor-pointer items-center rounded-lg border border-calm bg-white px-3 py-1.5 text-xs font-bold text-carbon hover:border-brand-harmony hover:text-brand-harmony focus-within:outline-2 focus-within:outline-brand-harmony">
            Choose a picture
            <input type="file" accept="image/*" class="sr-only" data-testid="feedback-file" @change="picked">
          </label>
        </div>
        <p v-if="problem" role="alert" class="mt-1 text-sm text-brand-hunger" data-testid="feedback-picture-problem">{{ problem }}</p>
      </div>

      <p class="text-[13px] text-carbon-2" data-testid="feedback-what-is-sent">
        Goes to your TokenScope admins{{ issues ? ' and the people who build it,' : '' }} with your name and role, this page ({{ pageName }}), the app version and your browser.
      </p>

      <p v-if="atLimit" role="status" class="text-sm text-carbon" data-testid="feedback-limit">{{ LIMIT_TEXT }}</p>
      <p v-if="error" role="alert" class="text-sm text-rag-red" data-testid="feedback-error">{{ error }}</p>

      <div class="flex justify-end gap-2">
        <UiButton kind="ghost" @click="emit('close')">Cancel</UiButton>
        <UiButton kind="primary" type="submit" :disabled="sending || atLimit || !draft.text.trim()" data-testid="feedback-send">
          {{ sending ? 'Sending' : error ? 'Try again' : 'Send' }}
        </UiButton>
      </div>
    </form>
  </div>
</template>
