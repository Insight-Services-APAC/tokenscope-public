import type { NuxtApp } from '#app'

type CacheContext = { cause: 'initial' | 'refresh:hook' | 'refresh:manual' | 'watch' }

// why(perf): Nuxt's default hands a shared key's earlier answer back only while hydrating, so on the server every component that asks again fetches again, one wave after the page; within one render the first answer is the answer.
export function reuseWithinRender<T>(key: string, nuxtApp: NuxtApp, ctx: CacheContext): T | undefined {
  if (nuxtApp.ssrContext || nuxtApp.isHydrating) return nuxtApp.payload.data[key] as T | undefined
  if (ctx.cause !== 'refresh:manual' && ctx.cause !== 'refresh:hook') return nuxtApp.static.data[key] as T | undefined
  return undefined
}

export const SHARED_READ = { dedupe: 'defer', getCachedData: reuseWithinRender } as const
