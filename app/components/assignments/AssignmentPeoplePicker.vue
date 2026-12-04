<script setup lang="ts">
import { ref } from 'vue'
import { useDebouncedSearch } from '../../composables/useDebouncedSearch'
import type { AssignablePerson } from '#shared/schemas/usage-assignment'

export interface PickedPerson {
  id: string
  name: string
}

const model = defineModel<PickedPerson[]>({ required: true })
const props = withDefaults(defineProps<{ testid?: string; disabled?: boolean }>(), {
  testid: 'assign-people',
  disabled: false,
})

const query = ref('')
const results = ref<AssignablePerson[]>([])
const searchError = ref<string | null>(null)
const searched = ref(false)

const { run, cancel, pending } = useDebouncedSearch<{ people: AssignablePerson[] }>({
  search: (term) => $fetch<{ people: AssignablePerson[] }>('/api/v1/assignments/people', { query: { q: term } }),
  apply: (r) => {
    results.value = r.people ?? []
    searchError.value = null
    searched.value = true
  },
  onError: () => {
    results.value = []
    searchError.value = 'The search failed. Try again.'
    searched.value = false
  },
})

function onInput() {
  const q = query.value.trim()
  searched.value = false
  if (q.length < 2) {
    cancel()
    results.value = []
    searchError.value = null
    return
  }
  run(q)
}

function isPicked(id: string): boolean {
  return model.value.some((p) => p.id === id)
}
function pick(hit: AssignablePerson) {
  if (!isPicked(hit.id)) model.value = [...model.value, { id: hit.id, name: hit.name }]
  query.value = ''
  results.value = []
  searched.value = false
}
function drop(id: string) {
  model.value = model.value.filter((p) => p.id !== id)
}
</script>

<template>
  <div :data-testid="props.testid">
    <ul v-if="model.length" class="flex flex-wrap gap-1.5 mb-2" :data-testid="`${props.testid}-picked`">
      <li
        v-for="p in model"
        :key="p.id"
        class="inline-flex items-center gap-1 rounded-full bg-brand-harmony-sheer text-carbon text-[12px] pl-2.5 pr-1 py-0.5"
      >
        {{ p.name }}
        <button
          v-if="!props.disabled"
          type="button"
          class="rounded-full w-5 h-5 inline-flex items-center justify-center text-carbon-2 hover:bg-white hover:text-brand-harmony"
          :aria-label="`Remove ${p.name}`"
          :data-testid="`${props.testid}-drop-${p.id}`"
          @click="drop(p.id)"
        >
          <span aria-hidden="true">×</span>
        </button>
      </li>
    </ul>
    <label class="sr-only" :for="`${props.testid}-search`">Search people by name or email</label>
    <input
      :id="`${props.testid}-search`"
      v-model="query"
      type="search"
      placeholder="Search by name or email"
      autocomplete="off"
      :disabled="props.disabled"
      class="w-full px-3 py-2 text-sm border border-calm-2 rounded-md focus:border-brand-harmony"
      :data-testid="`${props.testid}-search`"
      @input="onInput"
    >
    <p v-if="searchError" class="text-xs text-rag-red mt-1" role="alert">{{ searchError }}</p>
    <ul v-if="results.length" class="mt-1 border border-calm-2 rounded-md divide-y divide-calm-2 bg-white max-h-48 overflow-y-auto">
      <li v-for="hit in results" :key="hit.id">
        <button
          type="button"
          class="w-full text-left px-3 py-2 hover:bg-brand-harmony-sheer/40 disabled:text-carbon-3"
          :disabled="isPicked(hit.id)"
          :data-testid="`${props.testid}-hit-${hit.id}`"
          @click="pick(hit)"
        >
          <span class="text-sm text-carbon">{{ hit.name }}</span>
          <span class="text-[11px] text-carbon-3"> · {{ hit.email }} · {{ hit.unit }}</span>
          <span v-if="!hit.signedIn" class="text-[11px] text-carbon-3"> · has not signed in</span>
          <span v-if="isPicked(hit.id)" class="text-[11px] text-carbon-3"> · already picked</span>
        </button>
      </li>
    </ul>
    <p
      v-else-if="searched && !pending && !searchError"
      class="text-[12px] text-carbon-3 mt-1"
      :data-testid="`${props.testid}-none`"
    >
      Nobody you can assign matches that. You can assign people in your part of the organisation,
      whether or not they have signed in. Someone a provider reports who is not matched to a person
      here cannot be assigned: their usage is shown at company level as "people not matched to anyone".
    </p>
  </div>
</template>
