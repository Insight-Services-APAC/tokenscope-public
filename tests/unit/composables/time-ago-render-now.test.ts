// @vitest-environment happy-dom
import { afterEach, describe, expect, it, vi } from 'vitest'
import { createSSRApp, defineComponent, h, nextTick, reactive, shallowReactive } from 'vue'
import { renderToString } from 'vue/server-renderer'
import { fmtTimeAgo, installRenderNow } from '../../../app/composables/useFormat'

const LAST_EMISSION = '2026-12-03 04:29:42.448+00'
const RENDERED_AT = '2026-12-03T04:46:30.000Z'
const HYDRATED_AT = '2026-12-03T07:12:32.000Z'

const Line = defineComponent({
  setup: () => () => h('span', { 'data-testid': 'last-usage' }, `last usage ${fmtTimeAgo(LAST_EMISSION)}`),
})

function fakeNuxtApp(state: Record<string, unknown> = {}) {
  const hooks: Array<() => void> = []
  return {
    payload: shallowReactive({ state: reactive({ ...state }) }),
    hook: (_name: 'app:suspense:resolve', fn: () => void) => { hooks.push(fn) },
    resolveHydration: () => hooks.forEach((fn) => fn()),
  }
}

function makeApp(nuxtApp: ReturnType<typeof fakeNuxtApp>, warnings: string[]) {
  const app = createSSRApp({ render: () => h(Line) })
  app.config.globalProperties.$nuxt = nuxtApp
  app.config.warnHandler = (msg, _i, trace) => { if (msg.includes('Hydration')) warnings.push(`${msg}${trace}`) }
  return app
}

async function renderAt0446ThenHydrateAt0712(withPlugin: boolean) {
  vi.useFakeTimers({ toFake: ['Date'] })
  const warnings: string[] = []
  vi.setSystemTime(new Date(RENDERED_AT))
  const server = fakeNuxtApp()
  if (withPlugin) installRenderNow(server, RENDERED_AT)
  const html = await renderToString(makeApp(server, warnings))

  vi.setSystemTime(new Date(HYDRATED_AT))
  const client = fakeNuxtApp(server.payload.state)
  if (withPlugin) installRenderNow(client, null)
  const el = document.createElement('div')
  el.innerHTML = html
  document.body.appendChild(el)
  const spy = vi.spyOn(console, 'error').mockImplementation((...a) => {
    const line = a.join(' ')
    if (line.includes('Hydration')) warnings.push(line)
  })
  try {
    makeApp(client, warnings).mount(el)
    await nextTick()
  } finally {
    spy.mockRestore()
  }
  return { html, el, warnings, client }
}

afterEach(() => {
  vi.useRealTimers()
  document.body.innerHTML = ''
})

describe('relative times hydrate against the server render\'s own now', () => {
  it('a page rendered at 04:46 and hydrated at 07:12 hydrates cleanly, then moves to the live clock when hydration ends', async () => {
    const { html, el, warnings, client } = await renderAt0446ThenHydrateAt0712(true)
    expect(html).toContain('last usage 17m ago')
    expect(warnings).toEqual([])
    expect(el.textContent).toBe('last usage 17m ago')
    client.resolveHydration()
    await nextTick()
    expect(el.textContent).toBe('last usage 3h ago')
  })

  it('without the render now, the same page mismatches its HTML (the reported defect)', async () => {
    const { warnings } = await renderAt0446ThenHydrateAt0712(false)
    expect(warnings.length).toBeGreaterThan(0)
  })

  it('the plugin, in the browser, releases the shipped now when hydration ends (its server half is installRenderNow with the request clock)', async () => {
    vi.stubGlobal('defineNuxtPlugin', (p: unknown) => p)
    vi.stubGlobal('useRequestEvent', () => undefined)
    const plugin = (await import('../../../app/plugins/render-now')).default as unknown as (app: ReturnType<typeof fakeNuxtApp>) => void
    const client = fakeNuxtApp({ '$srender-now': RENDERED_AT })
    plugin(client)
    expect(client.payload.state['$srender-now']).toBe(RENDERED_AT)
    client.resolveHydration()
    expect(client.payload.state['$srender-now']).toBeNull()
    vi.unstubAllGlobals()
  })

  it('outside a Nuxt app it uses the live clock, and an explicit now still wins', () => {
    vi.useFakeTimers({ toFake: ['Date'] })
    vi.setSystemTime(new Date(HYDRATED_AT))
    expect(fmtTimeAgo('2026-12-03T07:02:32Z')).toBe('10m ago')
    expect(fmtTimeAgo('2026-12-03T07:02:32Z', '2026-12-03T07:04:32Z')).toBe('2m ago')
  })
})
