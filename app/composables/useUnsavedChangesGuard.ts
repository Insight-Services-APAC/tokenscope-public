import { onBeforeUnmount, onMounted, type Ref } from 'vue'
import { onBeforeRouteLeave } from 'vue-router'

export const UNSAVED_CHANGES_PROMPT = 'You have changes that are not saved. Leave without saving them?'

export function useUnsavedChangesGuard(isDirty: Ref<boolean>) {
  onBeforeRouteLeave(() => {
    if (!isDirty.value) return true
    return window.confirm(UNSAVED_CHANGES_PROMPT)
  })

  function onBeforeUnload(e: BeforeUnloadEvent) {
    if (!isDirty.value) return
    e.preventDefault()
    e.returnValue = ''
  }
  onMounted(() => window.addEventListener('beforeunload', onBeforeUnload))
  onBeforeUnmount(() => window.removeEventListener('beforeunload', onBeforeUnload))
}
