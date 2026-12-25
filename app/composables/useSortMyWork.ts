import { getCurrentScope, onScopeDispose } from 'vue'

export type SortTab = 'project' | 'kind' | 'check' | 'sorted'

const listeners = new Set<() => void>()

// why(invariant): shared state only; the header's host reads `tab` (null is closed, 'first' is the first one with something in it) and draws the dialog.
export function useSortMyWork() {
  const tab = useState<SortTab | 'first' | null>('ts:sort-my-work', () => null)
  return {
    tab,
    open: (at?: SortTab) => {
      tab.value = at ?? 'first'
    },
    close: () => {
      tab.value = null
    },
    onSorted: (callback: () => void): (() => void) => {
      // why(invariant): a listener added while the server renders would outlive the request that added it.
      if (typeof window === 'undefined') return () => {}
      listeners.add(callback)
      const off = () => {
        listeners.delete(callback)
      }
      if (getCurrentScope()) onScopeDispose(off)
      return off
    },
    sorted: () => {
      for (const callback of listeners) callback()
    },
  }
}
