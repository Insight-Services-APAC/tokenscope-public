<script setup lang="ts">
import { onMounted, ref } from 'vue'
import UiBadge from '../ui/Badge.vue'
import UiButton from '../ui/Button.vue'
import { useDebouncedSearch } from '../../composables/useDebouncedSearch'
import type { AssignableProject } from '#shared/schemas/usage-assignment'

export interface PickedProject {
  id: string
  name: string
  runs: boolean | null
}

const model = defineModel<PickedProject | null>({ required: true })
const props = withDefaults(
  defineProps<{ testid: string; disabled?: boolean; exclude?: readonly string[] }>(),
  { disabled: false, exclude: () => [] },
)

const query = ref('')
const results = ref<AssignableProject[]>([])
const mine = ref<AssignableProject[]>([])
const searchError = ref<string | null>(null)
const searched = ref(false)

const { run, cancel, pending } = useDebouncedSearch<{ projects: AssignableProject[] }>({
  search: (term) => $fetch<{ projects: AssignableProject[] }>('/api/v1/assignments/projects', { query: { q: term } }),
  apply: (r) => {
    results.value = r.projects ?? []
    searchError.value = null
    searched.value = true
  },
  onError: () => {
    results.value = []
    searchError.value = 'The search failed. Try again.'
    searched.value = false
  },
})

onMounted(async () => {
  try {
    mine.value = (await $fetch<{ projects: AssignableProject[] }>('/api/v1/assignments/projects')).projects ?? []
  } catch {
    mine.value = []
  }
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

function offered(list: AssignableProject[]): AssignableProject[] {
  return list.filter((p) => !props.exclude.includes(p.id))
}
function pick(hit: AssignableProject) {
  model.value = { id: hit.id, name: hit.name, runs: hit.runs }
  query.value = ''
  results.value = []
  searched.value = false
}
</script>

<template>
  <div :data-testid="props.testid">
    <div v-if="model" class="flex items-center justify-between gap-2 px-3 py-2 border border-calm-2 rounded-md bg-white">
      <div class="min-w-0 text-sm text-carbon truncate" :data-testid="`${props.testid}-picked`">
        {{ model.name }}
        <UiBadge v-if="model.runs === false" kind="outline" class="ml-1.5 align-middle">its manager accepts first</UiBadge>
      </div>
      <UiButton
        v-if="!props.disabled"
        kind="ghost"
        size="sm"
        :data-testid="`${props.testid}-change`"
        @click="model = null"
      >
        Change
      </UiButton>
    </div>
    <template v-else>
      <label class="sr-only" :for="`${props.testid}-search`">Search projects by name or code</label>
      <input
        :id="`${props.testid}-search`"
        v-model="query"
        type="search"
        placeholder="Search projects by name or code"
        autocomplete="off"
        :disabled="props.disabled"
        class="w-full px-3 py-2 text-sm border border-calm-2 rounded-md focus:border-brand-harmony"
        :data-testid="`${props.testid}-search`"
        @input="onInput"
      >
      <p v-if="searchError" class="text-xs text-rag-red mt-1" role="alert">{{ searchError }}</p>
      <template v-if="query.trim().length < 2 && offered(mine).length">
        <p class="text-[11px] text-carbon-3 mt-1.5">Projects you run:</p>
        <ul class="mt-1 border border-calm-2 rounded-md divide-y divide-calm-2 bg-white max-h-40 overflow-y-auto">
          <li v-for="hit in offered(mine)" :key="hit.id">
            <button
              type="button"
              class="w-full text-left px-3 py-2 hover:bg-brand-harmony-sheer/40"
              :data-testid="`${props.testid}-mine-${hit.id}`"
              @click="pick(hit)"
            >
              <span class="text-sm text-carbon">{{ hit.name }}</span>
              <span class="text-[11px] text-carbon-3"> · {{ hit.code }}</span>
            </button>
          </li>
        </ul>
      </template>
      <ul v-else-if="offered(results).length" class="mt-1 border border-calm-2 rounded-md divide-y divide-calm-2 bg-white max-h-48 overflow-y-auto">
        <li v-for="hit in offered(results)" :key="hit.id">
          <button
            type="button"
            class="w-full text-left px-3 py-2 hover:bg-brand-harmony-sheer/40"
            :data-testid="`${props.testid}-hit-${hit.id}`"
            @click="pick(hit)"
          >
            <span class="text-sm text-carbon">{{ hit.name }}</span>
            <span class="text-[11px] text-carbon-3"> · {{ hit.code }} · {{ hit.regionCode }}</span>
            <span v-if="!hit.runs" class="text-[11px] text-carbon-3"> · its manager accepts first</span>
          </button>
        </li>
      </ul>
      <p
        v-else-if="searched && !pending && !searchError"
        class="text-[12px] text-carbon-3 mt-1"
        :data-testid="`${props.testid}-none`"
      >
        No project that is still running matches that. A project that has ended cannot take new usage.
      </p>
    </template>
  </div>
</template>
