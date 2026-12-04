<script setup lang="ts">
import { computed, ref, watch } from 'vue'
import UiButton from '../ui/Button.vue'
import AgentProjectPicker from './AgentProjectPicker.vue'
import { useModalA11y } from '../../composables/useModalA11y'
import { mutationErrorDetail } from '../../composables/useApiError'
import { AGENT_KIND_LABEL, AGENT_NAME_MAX, type AgentProjectOption } from '#shared/schemas/agent-cost'

const props = defineProps<{ open: boolean }>()
const emit = defineEmits<{ close: []; saved: [message: string] }>()

const name = ref('')
const kind = ref<'copilot-studio' | 'microsoft-365'>('copilot-studio')
const project = ref<AgentProjectOption | null>(null)
const saving = ref(false)
const error = ref<string | null>(null)
const dialogRef = ref<HTMLElement | null>(null)
const firstRef = ref<HTMLElement | null>(null)
const kindLabel = computed(() => AGENT_KIND_LABEL[kind.value])

function seed() {
  name.value = ''
  kind.value = 'copilot-studio'
  project.value = null
  error.value = null
  saving.value = false
}

useModalA11y({
  isOpen: () => props.open,
  dialogEl: dialogRef,
  firstField: firstRef,
  onClose: () => emit('close'),
})
watch(() => props.open, (o) => { if (o) seed() }, { immediate: true })

async function save() {
  const n = name.value.trim()
  if (!n || !project.value || saving.value) return
  saving.value = true
  error.value = null
  try {
    await $fetch('/api/v1/admin/agents', { method: 'POST', body: { name: n, kind: kind.value, projectId: project.value.id } })
    emit('saved', `Added ${n} to ${project.value.name}.`)
  } catch (e) {
    error.value = mutationErrorDetail(e, 'The agent was not added.', 'The save did not finish, so it may or may not have been made. Close this and check the list before trying again.')
  } finally {
    saving.value = false
  }
}
</script>

<template>
  <div
    v-if="open"
    class="fixed inset-0 z-50 flex items-center justify-center bg-carbon/40 p-4"
    data-testid="agent-add-overlay"
    @click.self="emit('close')"
  >
    <div
      ref="dialogRef"
      class="w-full max-w-lg bg-white rounded-xl shadow-xl max-h-[90vh] overflow-y-auto"
      role="dialog"
      aria-modal="true"
      aria-labelledby="agent-add-title"
      data-testid="agent-add-dialog"
    >
      <div class="px-6 py-4 border-b border-calm-2">
        <p class="text-xs font-bold uppercase tracking-[1.4px] text-brand-harmony">Agents</p>
        <h2 id="agent-add-title" class="text-lg font-bold text-carbon mt-0.5">Add an agent by hand</h2>
        <p class="text-[13px] text-carbon-2 mt-1" data-testid="agent-add-note">
          Microsoft does not report run cost per agent for {{ kindLabel }} agents, so it shows as no per-agent figure.
        </p>
      </div>
      <form class="px-6 py-4 space-y-4" novalidate @submit.prevent="save">
        <div>
          <label for="agent-add-name" class="text-sm font-bold text-carbon">Name</label>
          <input
            id="agent-add-name"
            ref="firstRef"
            v-model="name"
            type="text"
            :maxlength="AGENT_NAME_MAX"
            required
            class="block w-full mt-1 px-3 py-2 text-sm border border-calm-2 rounded-md focus:border-brand-harmony"
            data-testid="agent-add-name"
          >
        </div>
        <div>
          <label for="agent-add-kind" class="text-sm font-bold text-carbon">Kind</label>
          <select
            id="agent-add-kind"
            v-model="kind"
            class="block mt-1 px-3 py-2 text-sm border border-calm-2 rounded-md bg-white"
            data-testid="agent-add-kind"
          >
            <option value="copilot-studio">Copilot Studio</option>
            <option value="microsoft-365">Microsoft 365</option>
          </select>
        </div>
        <div>
          <p class="text-sm font-bold text-carbon mb-1">Project</p>
          <AgentProjectPicker v-model="project" testid="agent-add-project" />
        </div>
        <p v-if="error" class="text-sm text-rag-red" role="alert" data-testid="agent-add-error">{{ error }}</p>
        <div class="flex justify-end gap-2 pt-1">
          <UiButton kind="ghost" type="button" data-testid="agent-add-cancel" @click="emit('close')">Cancel</UiButton>
          <UiButton kind="primary" type="submit" :disabled="!name.trim() || !project || saving" data-testid="agent-add-save">
            {{ saving ? 'Adding…' : 'Add agent' }}
          </UiButton>
        </div>
      </form>
    </div>
  </div>
</template>
