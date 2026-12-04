import { computed } from 'vue'
import type { ConnectClient, ConnectConfig } from '#shared/connect'
import { earlyFetchOption } from '../utils/early-fetch'

export function useConnectConfig() {
  const { data, error } = useFetch<ConnectConfig | null>('/api/v1/connect/config', {
    key: 'connect-config',
    lazy: true,
    server: false,
    $fetch: earlyFetchOption,
    // why(perf): 'defer' joins the in-flight read (page and dialog both ask); the default 'cancel' aborts it and sends a second
    dedupe: 'defer',
    default: () => null,
  })
  const config = computed(() => (Array.isArray(data.value?.enabledClients) ? data.value : null))
  const failed = computed(() => !!error.value)
  function isEnabled(client: ConnectClient): boolean {
    return !config.value || config.value.enabledClients.includes(client)
  }
  return { config, failed, isEnabled }
}
