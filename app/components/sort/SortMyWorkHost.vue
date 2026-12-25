<script setup lang="ts">
import { defineAsyncComponent, onMounted, watch } from 'vue'
import { useSortMyWork, type SortTab } from '../../composables/useSortMyWork'

const SortDialog = defineAsyncComponent(() => import('./SortDialog.vue'))

const { tab, open, close } = useSortMyWork()
const route = useRoute()
const router = useRouter()

const VIEWS: readonly string[] = ['project', 'kind', 'check', 'sorted'] satisfies SortTab[]

// why(invariant): `?sort=` opens the dialog on any page and leaves the address when it closes, so a reload or a copied link does not open it again.
function fromAddress() {
  const at = route.query.sort
  if (typeof at === 'string' && VIEWS.includes(at)) open(at as SortTab)
}
onMounted(() => {
  fromAddress()
  // why(invariant): one watcher, so a link to another page that also asks for the dialog closes the old one and opens the new one, in that order.
  watch([() => route.path, () => route.query.sort], ([path], [was]) => {
    if (path !== was && route.query.sort === undefined) close()
    fromAddress()
  })
})
watch(tab, (now, before) => {
  if (now !== null || before === null || route.query.sort === undefined) return
  void router.replace({ query: Object.fromEntries(Object.entries(route.query).filter(([k]) => k !== 'sort')), hash: route.hash })
})
</script>

<template>
  <SortDialog v-if="tab" />
</template>
