<script setup lang="ts">
import { computed, useId } from 'vue'
import type { PeoplePageMeta } from '#shared/reports/types'
import { showMoreLabel } from '../../utils/people-paging'

const props = withDefaults(
  defineProps<{
    people: PeoplePageMeta | null
    loaded: number
    search?: string
    stale?: boolean
    loadingMore?: boolean
    failed?: boolean
    reloaded?: boolean
    testid?: string
    interactive?: boolean
  }>(),
  { search: '', stale: false, loadingMore: false, failed: false, reloaded: false, testid: 'people', interactive: true },
)
const emit = defineEmits<{
  (e: 'update:search', value: string): void
  (e: 'more' | 'retry'): void
}>()

const FIRST_PAGE = 25
const fmt = new Intl.NumberFormat('en-US')
const noun = (n: number) => `${fmt.format(n)} ${n === 1 ? 'person' : 'people'}`
const searched = computed(() => !!props.people && props.people.restUsd === null)
const heading = computed(() => {
  const p = props.people
  if (!p) return ''
  if (props.stale && !props.failed) return 'Finding people…'
  if (searched.value) {
    if (p.matched === 0) return 'No people match'
    const match = `${fmt.format(p.matched)} of ${noun(p.total)} match`
    return p.matched > props.loaded ? `${match}, showing ${fmt.format(props.loaded)}` : match
  }
  if (p.total <= FIRST_PAGE) return noun(p.total)
  if (props.loaded <= FIRST_PAGE) return `Top ${fmt.format(props.loaded)} of ${noun(p.total)}`
  return `Showing ${fmt.format(props.loaded)} of ${noun(p.total)}`
})
const showSearch = computed(
  () =>
    props.interactive &&
    !!props.people &&
    (props.people.total > FIRST_PAGE || searched.value || props.search.trim() !== ''),
)
const canLoadMore = computed(() => props.interactive && !!props.people?.nextCursor && !props.stale)
const moreLabel = computed(() => {
  const p = props.people
  return showMoreLabel(p ? (searched.value ? p.matched : p.total) - props.loaded : 0)
})
const searchId = useId()
function onMore() {
  if (props.loadingMore) return
  emit('more')
}
</script>

<template>
  <div v-if="people" class="flex flex-wrap items-end justify-between gap-2 mb-2">
    <p class="text-[12px] text-carbon-2" aria-live="polite" :data-testid="`${testid}-count`">{{ heading }}</p>
    <div v-if="showSearch" class="flex items-end gap-2">
      <label :for="searchId" class="flex flex-col gap-1 text-[11px] text-carbon-2">
        <span>Find a person</span>
        <input
          :id="searchId"
          type="search"
          autocomplete="off"
          class="h-8 w-56 max-w-full rounded-md border border-carbon-3 px-2 text-[12px] text-carbon-1 focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-1"
          :value="search"
          :data-testid="`${testid}-search`"
          @input="emit('update:search', ($event.target as HTMLInputElement).value)"
        >
      </label>
      <button
        v-if="search.trim() !== ''"
        type="button"
        class="h-8 px-2 text-[12px] text-carbon-2 underline"
        :data-testid="`${testid}-clear`"
        @click="emit('update:search', '')"
      >Clear search</button>
    </div>
  </div>
  <slot />
  <p v-if="reloaded" role="status" class="mt-2 text-[12px] text-carbon-2" :data-testid="`${testid}-reloaded`">
    The figures changed while you were reading, so the list was loaded again from the top.
  </p>
  <div v-if="failed" class="mt-2 text-[12px] text-carbon-2" :data-testid="`${testid}-error`">
    {{ stale ? 'The search could not be run; the people shown are from before it.' : 'More people could not be loaded.' }}
    <button type="button" class="underline" @click="emit('retry')">Try again</button>
  </div>
  <button
    v-if="canLoadMore"
    type="button"
    class="mt-2 text-[12px] font-semibold text-carbon-1 underline"
    :aria-disabled="loadingMore ? 'true' : 'false'"
    :data-testid="`${testid}-more`"
    @click="onMore"
  >{{ loadingMore ? 'Loading…' : moreLabel }}</button>
</template>
