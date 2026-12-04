<script setup lang="ts">
import { onMounted, ref } from 'vue'
import UiButton from '../ui/Button.vue'
import { useDebouncedSearch } from '../../composables/useDebouncedSearch'
import type { AgentProjectOption } from '#shared/schemas/agent-cost'

const model = defineModel<AgentProjectOption | null>({ required: true })
const props = defineProps<{ testid: string }>()

const query = ref('')
const results = ref<AgentProjectOption[]>([])
const failed = ref(false)
const loaded = ref(false)

const { run, pending } = useDebouncedSearch<{ projects: AgentProjectOption[] }>({
  search: (term) => $fetch<{ projects: AgentProjectOption[] }>('/api/v1/admin/agents/projects', { query: { q: term } }),
  apply: (r) => {
    results.value = r.projects
    failed.value = false
    loaded.value = true
  },
  onError: () => {
    results.value = []
    failed.value = true
    loaded.value = true
  },
})

onMounted(() => run(''))
</script>

<template>
  <div :data-testid="props.testid">
    <div v-if="model" class="flex items-center justify-between gap-2 px-3 py-2 border border-calm-2 rounded-md bg-white">
      <div class="min-w-0 text-sm text-carbon truncate" :data-testid="`${props.testid}-picked`">
        {{ model.name }}<span class="text-[11px] text-carbon-3"> · {{ model.code }}</span>
      </div>
      <UiButton kind="ghost" size="sm" :data-testid="`${props.testid}-change`" @click="model = null">Change</UiButton>
    </div>
    <template v-else>
      <label class="sr-only" :for="`${props.testid}-search`">Search projects by name or code</label>
      <input
        :id="`${props.testid}-search`"
        v-model="query"
        type="search"
        placeholder="Search projects by name or code"
        autocomplete="off"
        class="w-full px-3 py-2 text-sm border border-calm-2 rounded-md focus:border-brand-harmony"
        :data-testid="`${props.testid}-search`"
        @input="run(query.trim())"
      >
      <p v-if="failed" class="text-xs text-rag-red mt-1" role="alert">The search failed. Try again.</p>
      <ul
        v-else-if="results.length"
        class="mt-1 border border-calm-2 rounded-md divide-y divide-calm-2 bg-white max-h-48 overflow-y-auto"
      >
        <li v-for="hit in results" :key="hit.id">
          <button
            type="button"
            class="w-full text-left px-3 py-2 hover:bg-brand-harmony-sheer/40"
            :data-testid="`${props.testid}-hit-${hit.id}`"
            @click="model = hit"
          >
            <span class="text-sm text-carbon">{{ hit.name }}</span>
            <span class="text-[11px] text-carbon-3"> · {{ hit.code }} · {{ hit.regionCode }}</span>
          </button>
        </li>
      </ul>
      <p v-else-if="loaded && !pending" class="text-[12px] text-carbon-3 mt-1" :data-testid="`${props.testid}-none`">
        No running project matches that.
      </p>
    </template>
  </div>
</template>
