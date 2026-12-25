// @vitest-environment node
import { describe, it, expect, vi } from 'vitest'
import { createRouter, toRouteMatcher } from 'radix3'
import { defuReplaceArray } from '../../../node_modules/nuxt-security/dist/utils/merge.mjs'
import { defaultSecurityConfig } from '../../../node_modules/nuxt-security/dist/defaultConfig.mjs'
import { headerStringFromObject } from '../../../node_modules/nuxt-security/dist/utils/headers.mjs'
import { FEEDBACK_PICTURE_MAX_BYTES, FEEDBACK_TEXT_MAX } from '../../../shared/schemas/feedback'

vi.stubGlobal('defineNuxtConfig', (c: unknown) => c)
const { default: config } = (await import('../../../nuxt.config')) as unknown as {
  default: { security: Record<string, unknown>; routeRules: Record<string, { security?: Record<string, unknown> }> }
}
const defaults = defaultSecurityConfig('https://ts.example.test', false)
const merged = defuReplaceArray({ ...config.security }, defaults) as typeof defaults

const matcher = toRouteMatcher(createRouter({ routes: { '/**': { security: merged }, ...config.routeRules } }))
const rulesFor = (path: string) =>
  defuReplaceArray({}, ...matcher.matchAll(path).map((r) => (r as { security?: object }).security ?? {}).reverse()) as { xssValidator: unknown }

describe('the security headers and screens around feedback', () => {
  it('Permissions-Policy lets this site capture its own tab, and nothing else in it changes', () => {
    const was = headerStringFromObject('permissionsPolicy', defaults.headers.permissionsPolicy)
    const now = headerStringFromObject('permissionsPolicy', merged.headers.permissionsPolicy)
    const parts = (s: string) => s.split(', ').sort()
    expect(was).toContain('display-capture=()')
    expect(parts(now)).toEqual(parts(was.replace('display-capture=()', 'display-capture=(self)')))
  })

  it('the screen that answers 400 to a tag in a body is off for the feedback routes and on elsewhere', () => {
    expect(rulesFor('/api/v1/me/feedback').xssValidator).toBe(false)
    expect(rulesFor('/api/v1/me/feedback/9a1e0000-0000-4000-8000-000000000001/messages').xssValidator).toBe(false)
    expect(rulesFor('/api/v1/me/inbox/bulk').xssValidator).toMatchObject({ methods: ['GET', 'POST'] })
  })

  it('the largest feedback stays under the request limit, which is the default everywhere', () => {
    const limit = merged.requestSizeLimiter as { maxRequestSizeInBytes: number }
    expect(limit.maxRequestSizeInBytes).toBe(2_000_000)
    const picture = Math.ceil(FEEDBACK_PICTURE_MAX_BYTES / 3) * 4
    expect(picture + FEEDBACK_TEXT_MAX * 6 + 5_000).toBeLessThan(limit.maxRequestSizeInBytes)
    expect(config.security.requestSizeLimiter).toBeUndefined()
  })
})
