import { resolveServerClock } from '#shared/reports/clock'
import { installRenderNow } from '../composables/useFormat'

export default defineNuxtPlugin((nuxtApp) => {
  if (import.meta.server) {
    const ctx = useRequestEvent()?.context as { serverClock?: { now: string } } | undefined
    installRenderNow(nuxtApp, ctx?.serverClock?.now ?? resolveServerClock(new Date()).now)
  } else {
    installRenderNow(nuxtApp, null)
  }
})
