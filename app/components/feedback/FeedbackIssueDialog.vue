<script setup lang="ts">
import { computed, ref } from 'vue'
import ConfirmActionDialog from '../admin/ConfirmActionDialog.vue'
import { issueHandover } from '../../utils/feedback-issue'

const props = defineProps<{ draft: { repository: string; title: string; body: string } }>()
const emit = defineEmits<{ close: [] }>()

const title = ref(props.draft.title)
const body = ref(props.draft.body)
const error = ref<string | null>(null)
const handover = computed(() => issueHandover(props.draft.repository, title.value, body.value))

async function go() {
  error.value = null
  const { url, copy } = handover.value
  const show = () => window.open(url, '_blank', 'noopener,noreferrer')
  if (copy === null) {
    show()
    emit('close')
    return
  }
  try {
    // why(invariant): both start inside the click: the copy needs this page's focus and the new tab needs the click.
    const copied = navigator.clipboard.writeText(copy)
    await copied
    show()
    emit('close')
  } catch {
    error.value = 'The text could not be copied. Select it and copy it yourself, then open GitHub.'
  }
}
</script>

<template>
  <ConfirmActionDialog
    open
    eyebrow="Feedback"
    title="Make a GitHub issue"
    :confirm-label="handover.copy === null ? 'Open in GitHub' : 'Copy the text and open GitHub'"
    testid="feedback-issue"
    @cancel="emit('close')"
    @confirm="go"
  >
    <p>This text goes to GitHub. The picture doesn't, and the sender's full name and email addresses are taken out. Other names and amounts in the text are still there. Take out what GitHub shouldn't have.</p>
    <div>
      <label for="feedback-issue-title-field" class="block text-[12px] font-semibold">Title</label>
      <input id="feedback-issue-title-field" v-model="title" type="text" maxlength="200" class="mt-1 w-full rounded-md border border-calm-2 px-3 py-2 text-sm">
    </div>
    <div>
      <label for="feedback-issue-body" class="block text-[12px] font-semibold">Text</label>
      <textarea id="feedback-issue-body" v-model="body" rows="9" class="mt-1 w-full rounded-md border border-calm-2 px-3 py-2 text-sm" />
    </div>
    <p class="text-[13px] text-carbon-2">GitHub's new-issue page opens with this filled in. You submit it there. TokenScope sends nothing itself.</p>
    <p v-if="error" role="alert" class="text-rag-red">{{ error }}</p>
  </ConfirmActionDialog>
</template>
