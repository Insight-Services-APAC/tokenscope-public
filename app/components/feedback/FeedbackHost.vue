<script setup lang="ts">
import { defineAsyncComponent, onMounted, watch } from 'vue'
import { useFeedbackDrawer } from '../../composables/useFeedback'

const ADMIN_PAGE = '/admin/feedback'
const FeedbackDrawer = defineAsyncComponent(() => import('./FeedbackDrawer.vue'))

const { state, open, close } = useFeedbackDrawer()
const route = useRoute()
const router = useRouter()

// why(invariant): `?feedback=` is the Inbox link; it leaves the address at once, so a reload does not open the drawer again.
function fromAddress() {
  const at = route.query.feedback
  // why(invariant): Admin, Feedback uses the same parameter for the item it has open.
  if (route.path === ADMIN_PAGE || typeof at !== 'string' || !at) return
  open({ tab: 'mine', focus: at })
  void router.replace({ query: Object.fromEntries(Object.entries(route.query).filter(([k]) => k !== 'feedback')), hash: route.hash })
}
onMounted(() => {
  fromAddress()
  watch([() => route.path, () => route.query.feedback], ([path], [was]) => {
    if (path !== was) close()
    fromAddress()
  })
})
</script>

<template>
  <FeedbackDrawer v-if="state" />
</template>
