<script setup lang="ts">
import { onMounted, ref } from 'vue'
import type { MySessionRow, MySessionsResponse, SessionRef } from '#shared/schemas/my-month'
import { shiftUtcDay } from '#shared/reports/clock'
import SortSession from './SortSession.vue'
import { apiErrorDetail } from '../../composables/useApiError'
import { refKey, type Option } from './sort-changes'

const props = defineProps<{
  items: SessionRef[]
  view: 'project' | 'kind' | 'check'
  month: string
  projects: Option[]
  kinds: Option[]
}>()
const emit = defineEmits<{ changed: [] }>()

const SHOWN = 20
const PAGES = 3
const rows = ref<MySessionRow[] | null>(null)
const error = ref('')

// why(perf): a group names its items largest first and the list reads largest first, so the first page holds what is shown; the month before is read only for what this month lacks.
async function load() {
  error.value = ''
  rows.value = null
  const wanted = props.items.slice(0, SHOWN).map(refKey)
  const found = new Map<string, MySessionRow>()
  const show = props.view === 'project' ? 'no-project' : props.view === 'kind' ? 'no-kind' : 'all'
  try {
    for (const month of [props.month, shiftUtcDay(`${props.month}-01`, -1).slice(0, 7)]) {
      for (let page = 0; page < PAGES && found.size < wanted.length; page++) {
        const res = await $fetch<MySessionsResponse>('/api/v1/me/sessions', { query: { month, show, sort: 'cost', limit: 100, offset: page * 100 } })
        for (const r of res.rows) if (wanted.includes(refKey(r))) found.set(refKey(r), r)
        if ((page + 1) * 100 >= res.total) break
      }
      if (found.size === wanted.length) break
    }
    rows.value = wanted.flatMap((k) => found.get(k) ?? [])
  } catch (err) {
    error.value = apiErrorDetail(err, 'Could not read these.')
  }
}
onMounted(load)
</script>

<template>
  <div class="mt-2 rounded-xl bg-paper px-3 pb-1" data-testid="sort-inside">
    <p v-if="error" class="py-2 text-[13px] text-carbon-2" role="alert">
      {{ error }} <button type="button" class="font-semibold text-brand-harmony hover:underline" @click="load">Try again</button>
    </p>
    <p v-else-if="!rows" class="py-2 text-[13px] text-carbon-3" role="status">Reading...</p>
    <template v-else>
      <SortSession
        v-for="r in rows"
        :key="refKey(r)"
        class="first:border-t-0"
        :row="r"
        :axes="view === 'project' ? ['project'] : ['kind']"
        :projects="projects"
        :kinds="kinds"
        :dismissable="view === 'project'"
        @changed="emit('changed')"
      />
      <p v-if="items.length > rows.length" class="border-t border-rule py-2 text-[13px] text-carbon-3">{{ items.length - rows.length }} more, not listed here.</p>
    </template>
  </div>
</template>
