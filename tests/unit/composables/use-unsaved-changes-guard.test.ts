// @vitest-environment happy-dom
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { defineComponent, h, ref } from 'vue'
import { mount } from '@vue/test-utils'
import { useUnsavedChangesGuard } from '../../../app/composables/useUnsavedChangesGuard'

let leaveGuard: (() => boolean) | null = null
vi.mock('vue-router', () => ({
  onBeforeRouteLeave: (fn: () => boolean) => { leaveGuard = fn },
}))

const mounted: { unmount: () => void }[] = []
afterEach(() => {
  for (const w of mounted.splice(0)) w.unmount()
})

beforeEach(() => {
  leaveGuard = null
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
})

function mountWith(dirty: boolean) {
  const flag = ref(dirty)
  const w = mount(defineComponent({ setup() { useUnsavedChangesGuard(flag); return () => h('div') } }))
  mounted.push(w)
  return { w, flag }
}

describe('useUnsavedChangesGuard', () => {
  it('lets a clean page go without asking', () => {
    const ask = vi.fn()
    vi.stubGlobal('confirm', ask)
    mountWith(false)
    expect(leaveGuard!()).toBe(true)
    expect(ask).not.toHaveBeenCalled()
  })

  it('asks before leaving with unsaved changes, and honours the answer', () => {
    const ask = vi.fn().mockReturnValueOnce(false).mockReturnValueOnce(true)
    vi.stubGlobal('confirm', ask)
    mountWith(true)
    expect(leaveGuard!()).toBe(false)
    expect(leaveGuard!()).toBe(true)
    expect(ask).toHaveBeenCalledTimes(2)
  })

  it('also asks when the browser tab is closed, only while dirty, and stops after unmount', () => {
    const { w, flag } = mountWith(true)
    const dirtyEvent = new Event('beforeunload', { cancelable: true })
    window.dispatchEvent(dirtyEvent)
    expect(dirtyEvent.defaultPrevented).toBe(true)
    flag.value = false
    const cleanEvent = new Event('beforeunload', { cancelable: true })
    window.dispatchEvent(cleanEvent)
    expect(cleanEvent.defaultPrevented).toBe(false)
    flag.value = true
    w.unmount()
    const afterEvent = new Event('beforeunload', { cancelable: true })
    window.dispatchEvent(afterEvent)
    expect(afterEvent.defaultPrevented).toBe(false)
  })
})
