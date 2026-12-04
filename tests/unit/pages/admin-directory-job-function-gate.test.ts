// @vitest-environment happy-dom
import { afterEach, describe, expect, it, vi } from 'vitest'
import { ref } from 'vue'
import { flushPromises, mount } from '@vue/test-utils'
import Page from '../../../app/pages/admin/policies/directory-exclusions.vue'

const stubs = {
  UiPageHead: { template: '<div />' },
  PlacementIntro: { template: '<div />' },
  UiFetchErrorBanner: { template: '<div />' },
  AdminPageSkeleton: { template: '<div />' },
  AdminDirectoryExclusionsSection: { template: '<div data-testid="exclusions" />' },
  AdminJobFunctionFieldSection: { template: '<div data-testid="job-function-section" />' },
}

async function mountAs(role: string) {
  const asked: string[] = []
  vi.stubGlobal('definePageMeta', () => {})
  vi.stubGlobal('useSession', () => ({ session: ref({ role }) }))
  vi.stubGlobal('useLazyFetch', (url: string, opts: { immediate?: boolean }) => {
    if (opts.immediate !== false) asked.push(url)
    return {
      data: ref(url.includes('reporting-lines') ? { jobFunctionField: 'job_title' } : { patterns: [] }),
      error: ref(null),
      refresh: vi.fn(),
    }
  })
  const w = mount(Page, { global: { stubs } })
  await flushPromises()
  return { w, asked }
}

afterEach(() => vi.unstubAllGlobals())

describe('Directory page: the job function setting is platform-admin only', () => {
  it('a platform admin sees the section and the page asks for the setting', async () => {
    const { w, asked } = await mountAs('platform-admin')
    expect(w.find('[data-testid="job-function-section"]').exists()).toBe(true)
    expect(asked.some((u) => u.includes('reporting-lines/setting'))).toBe(true)
  })

  it('a region admin sees the exclusions but neither the section nor a request for the setting', async () => {
    const { w, asked } = await mountAs('admin')
    expect(w.find('[data-testid="exclusions"]').exists()).toBe(true)
    expect(w.find('[data-testid="job-function-section"]').exists()).toBe(false)
    expect(asked.some((u) => u.includes('reporting-lines/setting'))).toBe(false)
  })
})
