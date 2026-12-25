<script setup lang="ts">
import { nextTick, onMounted, ref } from 'vue'
import UiButton from '../ui/Button.vue'
import UiBadge from '../ui/Badge.vue'
import FeedbackMessages from './FeedbackMessages.vue'
import { useViewerZone } from '../../composables/useViewerZone'
import { fmtInstant } from '../../composables/useFormat'
import { apiErrorDetail } from '../../composables/useApiError'
import { FEEDBACK_KIND_LABELS, FEEDBACK_STATE_LABELS, FEEDBACK_TEXT_MAX, type MyFeedback } from '#shared/schemas/feedback'

const props = defineProps<{ items: MyFeedback[]; canSend: boolean; focus: string | null }>()
const emit = defineEmits<{ changed: [] }>()
const { timeZone } = useViewerZone()

const open = ref<string | null>(props.items.find((i) => i.id === props.focus)?.id ?? props.items[0]?.id ?? null)
const writing = ref<string | null>(null)
const confirming = ref<string | null>(null)
const reply = ref('')
const busy = ref(false)
const error = ref<string | null>(null)
const root = ref<HTMLElement | null>(null)

onMounted(async () => {
  if (!props.focus) return
  await nextTick()
  const el = root.value?.querySelector<HTMLElement>(`[data-item="${CSS.escape(props.focus)}"] button`)
  el?.scrollIntoView?.({ block: 'nearest' })
  el?.focus()
})

function toggle(id: string) {
  open.value = open.value === id ? null : id
  writing.value = null
  confirming.value = null
  reply.value = ''
  error.value = null
}

async function write(id: string) {
  writing.value = id
  confirming.value = null
  await nextTick()
  root.value?.querySelector('textarea')?.focus()
}

async function ask(id: string) {
  confirming.value = id
  writing.value = null
  await nextTick()
  root.value?.querySelector<HTMLElement>('[data-testid="feedback-keep"]')?.focus()
}

// why(invariant): the pressed button goes with its form or item, and focus must stay inside the drawer.
const focusRoot = () => root.value?.focus()

async function send(id: string) {
  const text = reply.value.trim()
  if (!text || busy.value) return
  const typed = reply.value
  busy.value = true
  error.value = null
  try {
    await $fetch(`/api/v1/me/feedback/${encodeURIComponent(id)}/messages`, { method: 'POST', body: { text } })
    // why(invariant): another item may be open by now, or the text changed since; only the message that was sent is cleared.
    if (writing.value === id && reply.value === typed) {
      reply.value = ''
      writing.value = null
      focusRoot()
    }
    emit('changed')
  } catch (e) {
    if (open.value === id) error.value = apiErrorDetail(e, 'Your message could not be sent.')
  } finally {
    busy.value = false
  }
}

async function remove(id: string) {
  busy.value = true
  error.value = null
  try {
    await $fetch(`/api/v1/me/feedback/${encodeURIComponent(id)}`, { method: 'DELETE' })
    if (confirming.value === id) {
      confirming.value = null
      focusRoot()
    }
    emit('changed')
  } catch (e) {
    if (open.value === id) error.value = apiErrorDetail(e, 'This feedback could not be deleted.')
  } finally {
    busy.value = false
  }
}
</script>

<template>
  <div ref="root" tabindex="-1" data-testid="feedback-mine">
    <div v-if="!items.length" class="py-8 text-center" data-testid="feedback-none">
      <p class="text-base font-bold text-carbon">Nothing sent yet</p>
      <p class="mt-1 text-sm text-carbon-2">You haven't sent any feedback. What you send, and the answers, show here.</p>
    </div>

    <ul v-else class="space-y-3">
      <li v-for="f in items" :key="f.id" class="rounded-xl border border-rule" :data-item="f.id">
        <button
          type="button"
          class="flex w-full items-start justify-between gap-3 rounded-xl px-3 py-2.5 text-left hover:bg-brand-harmony-sheer focus-visible:outline-2 focus-visible:outline-brand-harmony"
          :aria-expanded="open === f.id"
          @click="toggle(f.id)"
        >
          <span class="min-w-0">
            <span class="block break-words text-sm font-bold text-carbon">{{ f.name }}</span>
            <span class="block text-[13px] text-carbon-3">
              {{ FEEDBACK_KIND_LABELS[f.kind] }} · {{ fmtInstant(f.created_at, timeZone) }} · {{ f.page_name }}<template v-if="f.has_picture"> · with a picture</template>
            </span>
          </span>
          <UiBadge>{{ FEEDBACK_STATE_LABELS[f.state] }}</UiBadge>
        </button>

        <div v-if="open === f.id" class="space-y-3 px-3 pb-3">
          <p v-if="f.text.trim() !== f.name" class="whitespace-pre-wrap break-words text-sm text-carbon" data-testid="feedback-full-text">{{ f.text }}</p>
          <FeedbackMessages :messages="f.messages" />
          <p v-if="f.has_issue" class="text-[13px] text-carbon-2">There is an issue for this in GitHub.</p>

          <form v-if="writing === f.id" @submit.prevent="send(f.id)">
            <label :for="`feedback-reply-${f.id}`" class="block text-sm font-semibold text-carbon">Write back</label>
            <textarea
              :id="`feedback-reply-${f.id}`"
              v-model="reply"
              rows="3"
              required
              :maxlength="FEEDBACK_TEXT_MAX"
              class="mt-1 w-full rounded-lg border border-rule bg-white px-3 py-2 text-sm text-carbon focus-visible:outline-2 focus-visible:outline-brand-harmony"
            />
            <div class="mt-2 flex justify-end gap-2">
              <UiButton kind="ghost" size="sm" @click="writing = null">Cancel</UiButton>
              <UiButton kind="primary" size="sm" type="submit" :disabled="busy || !reply.trim()" data-testid="feedback-reply-send">
                {{ error ? 'Try again' : 'Send' }}
              </UiButton>
            </div>
          </form>

          <div v-if="confirming === f.id" role="group" aria-label="Delete this feedback?" class="rounded-lg border border-brand-hunger/40 bg-brand-hunger-sheer p-3">
            <p class="text-sm font-bold text-carbon">Delete this feedback?</p>
            <p class="mt-1 text-sm text-carbon">The text, the answers and the picture go for you and for the admins. An issue already made in GitHub stays there.</p>
            <div class="mt-2 flex justify-end gap-2">
              <UiButton size="sm" data-testid="feedback-keep" @click="confirming = null">Keep it</UiButton>
              <UiButton kind="primary" size="sm" :disabled="busy" data-testid="feedback-delete-confirm" @click="remove(f.id)">Delete</UiButton>
            </div>
          </div>
          <div v-else-if="writing !== f.id" class="flex gap-2">
            <UiButton v-if="canSend" size="sm" data-testid="feedback-write-back" @click="write(f.id)">Write back</UiButton>
            <UiButton kind="ghost" size="sm" data-testid="feedback-delete" @click="ask(f.id)">Delete</UiButton>
          </div>
          <p v-if="error" role="alert" class="text-sm text-rag-red">{{ error }}</p>
        </div>
      </li>
    </ul>

    <p class="mt-4 text-[13px] text-carbon-3">A picture goes 90 days after it was sent. Feedback that is Fixed or Not planned goes 90 days after that. The rest stays.</p>
  </div>
</template>
