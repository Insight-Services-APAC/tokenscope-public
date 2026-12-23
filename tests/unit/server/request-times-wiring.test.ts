// @vitest-environment node
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createMemoryHistory, createRouter } from 'vue-router'

const saved = vi.hoisted(() => ({ save: vi.fn(async () => 1), drop: vi.fn(async () => undefined), build: vi.fn() }))
vi.mock('nitropack/runtime', () => ({
  defineNitroPlugin: (fn: unknown) => fn,
  useRuntimeConfig: () => ({ public: { appVersion: '1.0.14' }, app: { buildId: 'a1b2c3d4-0000-4000-8000-000000000000' } }),
}))
vi.mock('../../../server/db', () => ({ getDb: () => 'db' }))
vi.mock('../../../server/observability/request-record', async (original) => ({
  ...(await original<object>()),
  saveRequestRecord: saved.save,
  dropOldRequestRecord: saved.drop,
  setServingBuild: saved.build,
}))

describe('the page a render is for', () => {
  afterEach(() => vi.unstubAllGlobals())

  it("is the route's pattern, set before the page is sent, also after a redirect", async () => {
    const page = { template: '<i />' }
    const router = createRouter({
      history: createMemoryHistory(),
      routes: [{ path: '/projects/:code()', component: page }, { path: '/', component: page }, { path: '/old', redirect: '/' }],
    })
    const event = { context: {} as { pagePattern?: string } }
    vi.stubGlobal('defineNuxtPlugin', (fn: unknown) => fn)
    vi.stubGlobal('useRequestEvent', () => event)
    vi.stubGlobal('useRouter', () => router)
    const plugin = (await import('../../../app/plugins/page-pattern.server')).default as unknown as () => void
    plugin()
    await router.push('/projects/web.app')
    expect(event.context.pagePattern).toBe('/projects/:code()')
    await router.push('/old')
    expect(event.context.pagePattern).toBe('/')
    await router.push('/nowhere')
    expect(event.context.pagePattern).toBeUndefined()
  })
})

describe('the save of the counts', () => {
  beforeEach(() => {
    vi.useFakeTimers()
    for (const fn of Object.values(saved)) fn.mockClear()
  })
  afterEach(() => vi.useRealTimers())

  async function start() {
    const hooks = new Map<string, () => unknown>()
    const plugin = (await import('../../../server/plugins/server-timing')).default as unknown as (app: unknown) => void
    plugin({ h3App: { handler: () => undefined }, hooks: { hook: (name: string, fn: () => unknown) => hooks.set(name, fn) } })
    return hooks
  }

  it('runs once a minute under the version and build, and drops old hours on the first and every 60th', async () => {
    await start()
    expect(saved.build).toHaveBeenCalledWith('1.0.14+a1b2c3d4')
    await vi.advanceTimersByTimeAsync(60_000)
    expect(saved.save).toHaveBeenCalledWith('db', '1.0.14+a1b2c3d4')
    expect(saved.drop).toHaveBeenCalledTimes(1)
    await vi.advanceTimersByTimeAsync(59 * 60_000)
    expect(saved.save).toHaveBeenCalledTimes(60)
    expect(saved.drop).toHaveBeenCalledTimes(1)
    await vi.advanceTimersByTimeAsync(60_000)
    expect(saved.drop).toHaveBeenCalledTimes(2)
  })

  it('never runs two saves at once, and waits for the running one when the server stops', async () => {
    let finish!: (n: number) => void
    saved.save.mockImplementationOnce(() => new Promise<number>((r) => { finish = r }))
    const hooks = await start()
    await vi.advanceTimersByTimeAsync(300_000)
    expect(saved.save).toHaveBeenCalledTimes(1)
    const closed = hooks.get('close')!() as Promise<void>
    await vi.advanceTimersByTimeAsync(0)
    expect(saved.save).toHaveBeenCalledTimes(1)
    finish(1)
    await closed
    expect(saved.save).toHaveBeenCalledTimes(2)
  })

  it('goes on after a failed save, and saves once more when the server stops', async () => {
    saved.save.mockRejectedValueOnce(new Error('down'))
    const hooks = await start()
    await vi.advanceTimersByTimeAsync(120_000)
    expect(saved.save).toHaveBeenCalledTimes(2)
    await hooks.get('close')!()
    expect(saved.save).toHaveBeenCalledTimes(3)
    await vi.advanceTimersByTimeAsync(300_000)
    expect(saved.save).toHaveBeenCalledTimes(3)
  })
})
