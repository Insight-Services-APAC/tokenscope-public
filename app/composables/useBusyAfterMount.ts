import { computed, onMounted, ref, type ComputedRef, type Ref } from 'vue'

export function useBusyAfterMount(pending: Ref<boolean>): ComputedRef<boolean> {
  const mounted = ref(false)
  onMounted(() => {
    mounted.value = true
  })
  return computed(() => mounted.value && pending.value)
}

export function useLoadingFromStatus(status: Ref<string>): ComputedRef<boolean> {
  return computed(() => status.value === 'idle' || status.value === 'pending')
}
