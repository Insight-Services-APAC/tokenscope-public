import { retryAfterSeconds, useRateLimitNotice } from '../composables/useRateLimitNotice'

export function isOwnOrigin(responseUrl: string, origin: string): boolean {
  if (!responseUrl) return true
  try {
    return new URL(responseUrl).origin === origin
  } catch {
    // absent-ok: an unparseable url is not one of our reads, so it raises no notice.
    return false
  }
}

export default defineNuxtPlugin({
  name: 'rate-limit-notice',
  enforce: 'pre',
  setup() {
    const notice = useRateLimitNotice()
    const original = globalThis.fetch.bind(globalThis)
    // why(invariant): Nuxt's $fetch and useFetch keep their own copy of $fetch but call window.fetch on every request, so wrapping fetch here is the one place that sees each refused read; a page would otherwise just show empty figures.
    globalThis.fetch = (async (...args: Parameters<typeof fetch>) => {
      const res = await original(...args)
      if (res.status === 429 && isOwnOrigin(res.url, window.location.origin)) {
        notice.show(retryAfterSeconds(res.headers.get('retry-after')))
      }
      return res
    }) as typeof fetch
  },
})
