<script setup lang="ts">
import { ref, watch } from 'vue'
import UiButton from '../ui/Button.vue'
import AgentProjectPicker from './AgentProjectPicker.vue'
import { useModalA11y } from '../../composables/useModalA11y'
import { mutationErrorDetail } from '../../composables/useApiError'
import type { AgentListRow } from '#shared/agent-cost/types'
import type { AgentProjectOption } from '#shared/schemas/agent-cost'

const props = defineProps<{ open: boolean; agent: AgentListRow | null; today: string }>()
const emit = defineEmits<{ close: []; saved: [message: string] }>()

const project = ref<AgentProjectOption | null>(null)
const fromDay = ref('')
const saving = ref(false)
const error = ref<string | null>(null)
const dialogRef = ref<HTMLElement | null>(null)
const firstRef = ref<HTMLElement | null>(null)

function seed() {
  project.value = null
  error.value = null
  saving.value = false
  const a = props.agent
  fromDay.value = a && !a.link ? (a.firstSeen ?? props.today) : props.today
}

useModalA11y({
  isOpen: () => props.open,
  dialogEl: dialogRef,
  firstField: firstRef,
  onClose: () => emit('close'),
})
watch(() => props.open, (o) => { if (o) seed() }, { immediate: true })

async function save() {
  const a = props.agent
  if (!a || !project.value || !fromDay.value || saving.value) return
  saving.value = true
  error.value = null
  try {
    await $fetch(`/api/v1/admin/agents/${a.id}/link`, {
      method: 'POST',
      body: { projectId: project.value.id, fromDay: fromDay.value },
    })
    emit('saved', a.link ? `Moved ${a.name} to ${project.value.name}.` : `Linked ${a.name} to ${project.value.name}.`)
  } catch (e) {
    error.value = mutationErrorDetail(e, 'The link was not saved.', 'The save did not finish, so it may or may not have been made. Close this and check the list before trying again.')
  } finally {
    saving.value = false
  }
}
</script>

<template>
  <div
    v-if="open && agent"
    class="fixed inset-0 z-50 flex items-center justify-center bg-carbon/40 p-4"
    data-testid="agent-link-overlay"
    @click.self="emit('close')"
  >
    <div
      ref="dialogRef"
      class="w-full max-w-lg bg-white rounded-xl shadow-xl max-h-[90vh] overflow-y-auto"
      role="dialog"
      aria-modal="true"
      aria-labelledby="agent-link-title"
      data-testid="agent-link-dialog"
    >
      <div class="px-6 py-4 border-b border-calm-2">
        <p class="text-xs font-bold uppercase tracking-[1.4px] text-brand-harmony">Agents</p>
        <h2 id="agent-link-title" class="text-lg font-bold text-carbon mt-0.5 break-words">
          {{ agent.link ? `Move ${agent.name} to another project` : `Link ${agent.name} to a project` }}
        </h2>
        <p class="text-[13px] text-carbon-2 mt-1">
          The agent's run cost counts towards the project from the day you choose. Earlier cost stays where it was.
        </p>
      </div>
      <form class="px-6 py-4 space-y-4" novalidate @submit.prevent="save">
        <div>
          <p class="text-sm font-bold text-carbon mb-1">Project</p>
          <AgentProjectPicker v-model="project" testid="agent-link-project" />
        </div>
        <div>
          <label for="agent-link-from" class="text-sm font-bold text-carbon">From day</label>
          <input
            id="agent-link-from"
            ref="firstRef"
            v-model="fromDay"
            type="date"
            :max="today"
            required
            class="block mt-1 px-3 py-2 text-sm border border-calm-2 rounded-md focus:border-brand-harmony"
            data-testid="agent-link-from"
          >
          <p class="text-[12px] text-carbon-3 mt-1">Days are UTC days, as in the cloud bill.</p>
        </div>
        <p v-if="error" class="text-sm text-rag-red" role="alert" data-testid="agent-link-error">{{ error }}</p>
        <div class="flex justify-end gap-2 pt-1">
          <UiButton kind="ghost" type="button" data-testid="agent-link-cancel" @click="emit('close')">Cancel</UiButton>
          <UiButton kind="primary" type="submit" :disabled="!project || !fromDay || saving" data-testid="agent-link-save">
            {{ saving ? 'Saving…' : agent.link ? 'Move' : 'Link' }}
          </UiButton>
        </div>
      </form>
    </div>
  </div>
</template>
