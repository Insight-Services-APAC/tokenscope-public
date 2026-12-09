// @vitest-environment happy-dom
import { describe, it, expect, vi, afterEach } from 'vitest'
import { ref } from 'vue'
import { mount } from '@vue/test-utils'
import StopPage from '../../../app/pages/mail/stop.vue'

function page(reply: Record<string, unknown>) {
  vi.stubGlobal('definePageMeta', () => {})
  vi.stubGlobal('useHead', () => {})
  vi.stubGlobal('useRoute', () => ({ query: { t: 'x' } }))
  vi.stubGlobal('useLazyFetch', () => ({ data: ref(reply), status: ref('success') }))
  return mount(StopPage, { global: { stubs: { UiButton: { template: '<button><slot /></button>' } } } })
}

afterEach(() => vi.unstubAllGlobals())

describe('Stop these emails: a link that cannot be used', () => {
  it('points to My account, Email when this install sends mail', () => {
    for (const state of ['invalid', 'expired']) {
      const w = page({ state, mail: true })
      expect(w.text()).toContain('My account, Email')
    }
  })

  it('says there is nothing to change when this install sends no mail', () => {
    for (const state of ['invalid', 'expired']) {
      const w = page({ state, mail: false })
      expect(w.text()).not.toContain('Email.')
      expect(w.text()).toContain('does not send email')
    }
  })
})
