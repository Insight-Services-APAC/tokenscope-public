<script setup lang="ts">
import { onMounted, ref } from 'vue'
import { apiErrorDetail } from '../../composables/useApiError'
import { useDebouncedSearch } from '../../composables/useDebouncedSearch'
import { warningFromError } from '../../utils/warning-from-error'

const props = defineProps<{ kind: string; subjectKey: string; testid: string; preset?: Person }>()
const emit = defineEmits<{ sent: [name: string]; close: [] }>()

interface Person {
  id: string
  name: string
  email: string
}

const query = ref('')
const results = ref<Person[]>([])
const picked = ref<Person | null>(null)
const warning = ref<string | null>(null)
const note = ref('')
const error = ref<string | null>(null)
const busy = ref(false)

const search = useDebouncedSearch<{ people: Person[] }>({
  search: (q) => $fetch<{ people: Person[] }>(`/api/v1/admin/alerts/people?q=${encodeURIComponent(q)}`),
  apply: (r) => (results.value = r.people ?? []),
  onError: (e) => (error.value = apiErrorDetail(e, 'Search failed.')),
})

function onInput() {
  error.value = null
  const q = query.value.trim()
  if (q.length < 2) {
    search.cancel()
    results.value = []
    return
  }
  search.run(q)
}

async function pick(p: Person) {
  picked.value = p
  results.value = []
  warning.value = null
  error.value = null
  busy.value = true
  try {
    const r = await $fetch<{ warning: string | null; summary?: string }>('/api/v1/admin/alerts/send', {
      method: 'POST',
      body: { kind: props.kind, subjectKey: props.subjectKey, teammateId: p.id, confirm: false },
    })
    warning.value = r.warning
    if (r.warning && !note.value.trim() && r.summary) note.value = r.summary
  } catch (e) {
    error.value = apiErrorDetail(e, 'Could not check this person.')
    picked.value = null
  } finally {
    busy.value = false
  }
}

onMounted(() => {
  if (props.preset) void pick(props.preset)
})

async function send() {
  if (!picked.value) return
  busy.value = true
  error.value = null
  try {
    await $fetch('/api/v1/admin/alerts/send', {
      method: 'POST',
      body: {
        kind: props.kind,
        subjectKey: props.subjectKey,
        teammateId: picked.value.id,
        note: note.value.trim() || undefined,
        confirm: true,
        acknowledged_warning: warning.value ?? undefined,
      },
    })
    emit('sent', picked.value.name)
  } catch (e) {
    const changed = warningFromError(e)
    if (changed) {
      warning.value = changed
      error.value = 'The warning changed. Read it above, then send again to go ahead.'
    } else {
      error.value = apiErrorDetail(e, 'Could not send.')
    }
  } finally {
    busy.value = false
  }
}

const inputId = `${props.testid}-person`
const noteId = `${props.testid}-note`
</script>

<template>
  <div class="mt-2 rounded-md border border-calm-2 bg-white px-3 py-3 text-[13px]" :data-testid="testid">
    <template v-if="!picked">
      <label :for="inputId" class="block font-semibold text-carbon">Send to</label>
      <input
        :id="inputId"
        v-model="query"
        type="search"
        autocomplete="off"
        placeholder="Name or email"
        class="mt-1 w-full max-w-sm rounded-md border border-calm-2 px-2.5 py-1.5"
        :data-testid="`${testid}-search`"
        @input="onInput"
      >
      <ul v-if="results.length" class="mt-1 max-w-sm divide-y divide-calm-2 rounded-md border border-calm-2">
        <li v-for="p in results" :key="p.id">
          <button
            type="button"
            class="w-full px-2.5 py-1.5 text-left hover:bg-brand-harmony-sheer"
            :data-testid="`${testid}-pick-${p.id}`"
            @click="pick(p)"
          >
            <span class="font-semibold text-carbon">{{ p.name }}</span>
            <span class="text-carbon-3"> · {{ p.email }}</span>
          </button>
        </li>
      </ul>
    </template>
    <template v-else>
      <p class="text-carbon">To <span class="font-semibold">{{ picked.name }}</span></p>
      <UiWarning v-if="warning" class="mt-1" :data-testid="`${testid}-warning`">{{ warning }}</UiWarning>
      <label :for="noteId" class="mt-2 block font-semibold text-carbon">{{ warning ? 'Note (all they will see)' : 'Note (optional)' }}</label>
      <textarea
        :id="noteId"
        v-model="note"
        maxlength="500"
        rows="2"
        class="mt-1 w-full max-w-md rounded-md border border-calm-2 px-2.5 py-1.5"
        :data-testid="`${testid}-note`"
      />
    </template>
    <p v-if="error" class="mt-1 text-rag-red" role="alert">{{ error }}</p>
    <div class="mt-2 flex gap-2">
      <UiButton v-if="picked" size="sm" :disabled="busy || (!!warning && !note.trim())" :data-testid="`${testid}-send`" @click="send">Send</UiButton>
      <UiButton kind="ghost" size="sm" :disabled="busy" @click="emit('close')">Cancel</UiButton>
    </div>
  </div>
</template>
