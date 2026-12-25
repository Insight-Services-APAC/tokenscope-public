import { computed, ref } from 'vue'
import type { InstanceState } from '#shared/schemas/device-name'
import { deviceToolName } from '#shared/schemas/device-name'
import { sourceState } from '#shared/usage/needs-you'

interface Instance {
  instance_id: string
  tool: string
  display_name: string | null
  last_emission: string | null
  revoked: boolean
  state: InstanceState
}

export function useStoppedTools() {
  const { data, status, error, refresh } = useLazyFetch<{ instances: Instance[] }>('/api/v1/me/instances', {
    key: 'home-tool-status',
    query: { limit: 500, spend: 'none' },
  })
  const devices = computed(() => (data.value ? data.value.instances.filter((i) => !i.revoked) : null))
  const stopped = computed(() =>
    (data.value?.instances ?? [])
      .filter((i) => !i.revoked && i.state === 'cannot-send')
      .map((i) => ({
        id: i.instance_id,
        tool: deviceToolName(i.tool),
        // why(invariant): the line already names the tool, so an unnamed device is only its short id.
        device: i.display_name?.trim() || `Device ${i.instance_id.slice(0, 8)}`,
        lastDay: i.last_emission ? i.last_emission.slice(0, 10) : null,
      })),
  )
  const state = computed(() => sourceState(status.value, error.value != null))
  const checkingAgain = ref(false)
  // why(invariant): the failure line stays while the read repeats, so the button keeps focus and the changed words are announced again.
  async function checkAgain() {
    if (checkingAgain.value) return
    checkingAgain.value = true
    try {
      await refresh()
    } finally {
      checkingAgain.value = false
    }
  }
  return { devices, stopped, state, checkingAgain, checkAgain, refresh }
}
