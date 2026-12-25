<script setup lang="ts">
import { computed, onMounted, ref } from 'vue'
import type { MySessionRow, MySessionsResponse } from '#shared/schemas/my-month'
import SortSession from './SortSession.vue'
import { apiErrorDetail } from '../../composables/useApiError'
import { refKey, type Option } from './sort-changes'

const props = defineProps<{ month: string; projects: Option[]; kinds: Option[] }>()
const emit = defineEmits<{ changed: [] }>()

const PAGE = 15
const rows = ref<MySessionRow[]>([])
const offsets = { mine: 0, all: 0 }
const source = ref<'mine' | 'all' | 'end'>('mine')
const busy = ref(false)
const error = ref('')

const answered = (r: MySessionRow) => !!(r.project || r.kind || r.checked)

// why(invariant): my own answers first, newest first, then everything else that has one, biggest first.
async function more() {
  if (busy.value) return
  busy.value = true
  error.value = ''
  try {
    let added = 0
    // why(perf): one screenful of my own answers is rarely full, so up to two more reads top it up.
    for (let reads = 0; source.value !== 'end' && (added === 0 || (added < 5 && reads < 3)); reads++) {
      const show = source.value
      const res = await $fetch<MySessionsResponse>('/api/v1/me/sessions', {
        query: { month: props.month, show, sort: show === 'mine' ? 'newest' : 'cost', limit: PAGE, offset: offsets[show] },
      })
      offsets[show] += res.rows.length
      const have = new Set(rows.value.map(refKey))
      const fresh = res.rows.filter((r) => answered(r) && !have.has(refKey(r)))
      rows.value = [...rows.value, ...fresh]
      added = fresh.length
      if (!res.rows.length || offsets[show] >= res.total) source.value = show === 'mine' ? 'all' : 'end'
    }
  } catch (err) {
    error.value = apiErrorDetail(err, 'Could not read what is sorted.')
  } finally {
    busy.value = false
  }
}
onMounted(more)
const empty = computed(() => !busy.value && !error.value && source.value === 'end' && !rows.value.length)
</script>

<template>
  <div data-testid="sort-sorted">
    <p v-if="empty" class="py-3 font-semibold text-rag-green">Nothing sorted yet this month.</p>
    <SortSession
      v-for="r in rows"
      :key="refKey(r)"
      :row="r"
      :axes="['project', 'kind']"
      :projects="projects"
      :kinds="kinds"
      @changed="emit('changed')"
    />
    <p v-if="error" class="py-2 text-[13px] text-carbon-2" role="alert">{{ error }} <button type="button" class="font-semibold text-brand-harmony hover:underline" @click="more">Try again</button></p>
    <p v-if="busy" class="py-2 text-[13px] text-carbon-3" role="status">Reading...</p>
    <button v-if="!busy && !error && source !== 'end' && rows.length" type="button" class="mt-2 rounded-lg border border-rule bg-white px-3 py-1.5 text-sm font-semibold hover:bg-paper" data-testid="sort-older" @click="more">Show older</button>
  </div>
</template>
