import { computed, nextTick, onMounted, ref, watch, type ComputedRef, type Ref } from 'vue'
import type MoreMenu from '../components/projects/MoreMenu.vue'
import type { ManageTab } from '../components/projects/ManagePanel.vue'

// why(invariant): the Manage and Ask for budget drawers, the #manage link into the first, and where focus goes when a right is lost.
export function useProjectDrawers(args: {
  canManage: ComputedRef<boolean>
  canRequestBudget: ComputedRef<boolean>
  waitingForManager: ComputedRef<number>
  dashboardEl: Ref<HTMLElement | null>
}) {
  const { canManage, canRequestBudget, waitingForManager, dashboardEl } = args
  const route = useRoute()
  const manageOpen = ref(false)
  const manageTab = ref<ManageTab>('budget')
  const requestOpen = ref(false)
  const moreRef = ref<InstanceType<typeof MoreMenu> | null>(null)

  function openManage(tab?: ManageTab) {
    manageTab.value = tab ?? (waitingForManager.value > 0 ? 'requests' : 'budget')
    manageOpen.value = true
  }

  const router = useRouter()
  const locationHash = ref('')
  onMounted(() => {
    locationHash.value = window.location.hash
  })
  const wantsManage = computed(() => route.hash === '#manage' || locationHash.value === '#manage')
  watch(
    () => [wantsManage.value, canManage.value, moreRef.value] as const,
    ([wants, can, more]) => {
      if (!wants || !can || !more || manageOpen.value) return
      more.focus()
      openManage('requests')
    },
    { immediate: true, flush: 'post' },
  )
  function closeManage() {
    manageOpen.value = false
    locationHash.value = ''
    if (route.hash === '#manage') void router.replace({ query: route.query, hash: '' })
    else if (import.meta.client && window.location.hash === '#manage') {
      history.replaceState(history.state, '', window.location.pathname + window.location.search)
    }
  }
  async function refocusAfterLostAction() {
    await nextTick()
    if (!import.meta.client) return
    const next = document.querySelector<HTMLElement>('[data-testid="project-request-budget"], [data-testid="project-more"]')
    ;(next ?? dashboardEl.value)?.focus()
  }
  watch(canManage, (can) => {
    if (can || !manageOpen.value) return
    closeManage()
    void refocusAfterLostAction()
  })
  watch(canRequestBudget, (can) => {
    if (can || !requestOpen.value) return
    requestOpen.value = false
    void refocusAfterLostAction()
  })


  return { manageOpen, manageTab, requestOpen, moreRef, openManage, closeManage }
}
