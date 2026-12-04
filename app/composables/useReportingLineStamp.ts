import { ref } from 'vue'

// why(invariant): only the browser copy of an answer (up to a minute) can be stale, since the server key carries the setting version; a save stamps this so its own tab refetches, and a reload drops it. Written only in the browser after a save, so one module ref is never shared between requests.
const stamp = ref<string | null>(null)

export function useReportingLineStamp() {
  return stamp
}
