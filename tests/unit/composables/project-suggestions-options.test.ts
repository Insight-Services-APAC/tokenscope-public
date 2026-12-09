import { describe, it, expect, vi, afterEach } from 'vitest'
import { ref } from 'vue'
import { useProjectSuggestions } from '../../../app/composables/useProjectSuggestions'
import { earlyFetchOption } from '../../../app/utils/early-fetch'

afterEach(() => {
  vi.unstubAllGlobals()
})

function optionsPassed(): Record<string, unknown> {
  const useFetch = vi.fn((_url: string, _opts: Record<string, unknown>) => ({ data: ref(null), refresh: vi.fn() }))
  vi.stubGlobal('useFetch', useFetch)
  useProjectSuggestions()
  expect(useFetch).toHaveBeenCalledTimes(1)
  expect(useFetch.mock.calls[0]![0]).toBe('/api/v1/me/sessions/suggestions')
  return useFetch.mock.calls[0]![1]
}

describe('useProjectSuggestions: the options Nuxt actually receives', () => {
  it("leaves dedupe at Nuxt's default, so a refresh after tagging cancels the read in flight and asks again", () => {
    const opts = optionsPassed()
    expect(opts.dedupe === undefined || opts.dedupe === 'cancel').toBe(true)
  })

  it('reads in the browser only, through the early fetch', () => {
    const opts = optionsPassed()
    expect(opts.server).toBe(false)
    expect(opts.$fetch).toBe(earlyFetchOption)
    expect(opts.getCachedData).toBeUndefined()
  })
})
