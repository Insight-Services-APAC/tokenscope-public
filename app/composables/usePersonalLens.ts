import { computed, type WritableComputedRef } from 'vue'
import type { LocationQueryRaw } from 'vue-router'
import { parseSpendLens, type SpendLens } from '#shared/usage/lens'

export function usePersonalLens(): WritableComputedRef<SpendLens> {
  const route = useRoute()
  const router = useRouter()
  return computed<SpendLens>({
    get: () => parseSpendLens(route.query.lane),
    set: (v: SpendLens) => {
      const query: LocationQueryRaw = { ...route.query }
      if (v === 'usage') delete query.lane
      else query.lane = v
      router.replace({ query })
    },
  })
}
