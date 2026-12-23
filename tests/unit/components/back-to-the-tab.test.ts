// @vitest-environment happy-dom
import { afterEach, describe, expect, it, vi } from 'vitest'
import { defineComponent, h, ref } from 'vue'
import { mount } from '@vue/test-utils'
import { useMyAssignmentsRead } from '../../../app/composables/useMyAssignments'

afterEach(() => vi.unstubAllGlobals())

describe('assignments and default project, on coming back to the tab', () => {
  it('are read again, and what is on screen stays until the answer is here', async () => {
    const status = ref('success')
    const refresh = vi.fn(async () => { status.value = 'pending' })
    vi.stubGlobal('useLazyFetch', () => ({ data: ref({ assignments: [] }), error: ref(null), status, refresh }))
    let read!: ReturnType<typeof useMyAssignmentsRead>
    const w = mount(defineComponent({ setup() { read = useMyAssignmentsRead('/api/v1/me/assignments'); return () => h('i') } }))
    document.dispatchEvent(new Event('visibilitychange'))
    expect(refresh).toHaveBeenCalledTimes(1)
    expect(read.ready.value).toBe(true)
    w.unmount()
  })
})
