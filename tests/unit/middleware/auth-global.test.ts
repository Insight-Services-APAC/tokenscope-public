import { beforeEach, describe, expect, it, vi } from 'vitest'
import { ref } from 'vue'

const error = ref<unknown>(null)
const nuxtApp = { isHydrating: false }
const session = ref<{ authenticated: boolean; role?: string; finops?: boolean } | null>(null)
const ensure = vi.fn()
const navigateTo = vi.fn((to: string) => to)

vi.stubGlobal('defineNuxtRouteMiddleware', (fn: unknown) => fn)
vi.stubGlobal('useError', () => error)
vi.stubGlobal('useNuxtApp', () => nuxtApp)
vi.stubGlobal('useSession', () => ({ session, ensure }))
vi.stubGlobal('navigateTo', navigateTo)

type Middleware = (to: { path: string; fullPath: string }) => Promise<unknown>
const authGlobal = (await import('../../../app/middleware/auth.global')).default as unknown as Middleware
const admin = (await import('../../../app/middleware/admin')).default as unknown as Middleware
const finops = (await import('../../../app/middleware/finops')).default as unknown as Middleware
const { isLoadingErrorPage } = await import('../../../app/utils/error-page-load')

const to = { path: '/home', fullPath: '/home' }
const adminTo = { path: '/admin/users', fullPath: '/admin/users' }

beforeEach(() => {
  error.value = null
  nuxtApp.isHydrating = false
  session.value = null
  ensure.mockReset()
  ensure.mockRejectedValue(new Error('429'))
  navigateTo.mockClear()
})

describe('isLoadingErrorPage', () => {
  it('holds only while an error is drawn on the server or hydrated', () => {
    expect(isLoadingErrorPage({ statusCode: 429 }, true, false)).toBe(true)
    expect(isLoadingErrorPage({ statusCode: 429 }, false, true)).toBe(true)
    expect(isLoadingErrorPage({ statusCode: 429 }, false, false)).toBe(false)
    expect(isLoadingErrorPage(null, true, true)).toBe(false)
  })
})

describe.each([
  ['auth.global', authGlobal, to, '/login?next=%2Fhome'],
  ['admin', admin, adminTo, '/'],
  ['finops', finops, { path: '/finops', fullPath: '/finops' }, '/'],
] as const)('%s middleware', (_name, middleware, route, refusedTo) => {
  it('while the 429 page loads it reads no session and redirects nowhere, so the person sees why', async () => {
    error.value = { statusCode: 429 }
    nuxtApp.isHydrating = true
    expect(await middleware(route)).toBeUndefined()
    expect(ensure).not.toHaveBeenCalled()
    expect(navigateTo).not.toHaveBeenCalled()
  })

  it('a navigation away from the error page (clearError navigates before it clears) is still checked', async () => {
    error.value = { statusCode: 429 }
    expect(await middleware(route)).toBe(refusedTo)
    expect(ensure).toHaveBeenCalledOnce()
  })

  it('with no error showing, a failed session read still refuses', async () => {
    expect(await middleware(route)).toBe(refusedTo)
  })
})

it('a signed-in person passes auth.global', async () => {
  ensure.mockImplementation(async () => {
    session.value = { authenticated: true }
  })
  expect(await authGlobal(to)).toBeUndefined()
  expect(navigateTo).not.toHaveBeenCalled()
})

describe('finops middleware follows the server flag, not the role', () => {
  const page = { path: '/finops', fullPath: '/finops' }
  it.each([
    ['a Developer or Manager with the grant', { authenticated: true, role: 'manager', finops: true }, undefined],
    ['a region admin without it', { authenticated: true, role: 'admin', finops: false }, '/'],
    ['a session answered before the flag existed', { authenticated: true, role: 'platform-admin' }, '/'],
  ])('%s', async (_who, me, expected) => {
    session.value = me
    expect(await finops(page)).toBe(expected)
  })
})
