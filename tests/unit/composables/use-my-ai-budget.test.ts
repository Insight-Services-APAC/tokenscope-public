// @vitest-environment happy-dom
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { mount, flushPromises } from '@vue/test-utils'
import { defineComponent, ref } from 'vue'
import { useMyAiBudget } from '../../../app/composables/useMyAiBudget'

let features: string[]
let fetchError: { statusCode: number } | null
let started: Array<{ url: string; query: unknown }>

beforeEach(() => {
  features = ['ai-budget']
  fetchError = null
  started = []
  vi.stubGlobal('useLazyFetch', (url: string, opts?: { query?: () => unknown }) => {
    if (url === '/api/v1/me/capabilities') {
      return { data: ref({ features }), error: ref(null), status: ref('success'), refresh: async () => {} }
    }
    const data = ref<unknown>(null)
    const error = ref<unknown>(null)
    const status = ref('idle')
    const refresh = async () => {
      started.push({ url, query: opts?.query?.() })
      if (fetchError) error.value = fetchError
      else data.value = { month: '2026-10', tools: [] }
      status.value = fetchError ? 'error' : 'success'
    }
    return { data, error, status, refresh }
  })
})
afterEach(() => vi.unstubAllGlobals())

const Host = defineComponent({
  props: { range: { type: Object, default: () => ({}) } },
  setup(props) {
    const ai = useMyAiBudget(() => props.range as Record<string, string>)
    return () => `${ai.on.value} ${ai.failed.value} ${ai.loading.value}`
  },
})
async function host(range: Record<string, string> = {}) {
  const w = mount(Host, { props: { range } })
  const before = w.text()
  await flushPromises()
  return { w, before }
}

describe('useMyAiBudget', () => {
  it('with the switch off makes no request, also when the range changes', async () => {
    features = ['m365-copilot']
    const { w } = await host()
    await w.setProps({ range: { month: '2026-09' } })
    await flushPromises()
    expect(started).toEqual([])
    expect(w.text()).toBe('false false false')
  })

  it('reads once with the switch on, and again with the selected range when it changes', async () => {
    const { w, before } = await host({ month: '2026-09' })
    expect(before).toBe('true false true')
    expect(w.text()).toBe('true false false')
    expect(started).toEqual([{ url: '/api/v1/me/ai-budget', query: { month: '2026-09' } }])
    await w.setProps({ range: { from: '2026-09-02', to: '2026-09-09' } })
    await flushPromises()
    expect(started).toHaveLength(2)
    expect(started[1]!.query).toEqual({ from: '2026-09-02', to: '2026-09-09' })
  })

  it.each([[404, 'false false false'], [500, 'true true false']])('a %s from the route: on, failed, loading read %s', async (statusCode, want) => {
    fetchError = { statusCode }
    expect((await host()).w.text()).toBe(want)
  })
})
