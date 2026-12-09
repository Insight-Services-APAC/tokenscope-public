import type { MeResponse } from '#shared/schemas/auth'
import { computed } from 'vue'
import { earlyReadsFor, inlineReadsScript, routePath } from '../utils/early-fetch'

// why(perf): head tags render after the page, so by then the session and capabilities this request resolved are known; the browser then starts the page's early reads while it parses the HTML, beside the chunk downloads.
export default defineNuxtPlugin((nuxtApp) => {
  const session = useState<MeResponse | null>('ts:session')
  const url = useRequestURL()
  const baseURL = useRuntimeConfig().app.baseURL
  const script = computed(() => {
    if (nuxtApp.payload.error) return null
    const caps = nuxtApp.payload.data['me-capabilities'] as { features?: string[] } | null | undefined
    const reads = earlyReadsFor(routePath(url.pathname, baseURL), session.value?.authenticated === true, {
      search: url.search,
      features: caps?.features ?? [],
    })
    return inlineReadsScript(reads, baseURL)
  })
  // why(perf): low priority puts it after the chunk preloads, so the code is asked for first; an inline script also waits for the stylesheet above it, which arrives well before the chunks finish.
  useHead(computed(() => (script.value ? { script: [{ key: 'early-reads', innerHTML: script.value, tagPriority: 'low' as const }] } : {})))
})
