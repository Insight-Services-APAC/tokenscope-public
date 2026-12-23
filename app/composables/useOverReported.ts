import { computed } from 'vue'
import { sourceState } from '#shared/usage/needs-you'
import type { HandedOnFlag } from '../components/usage/FlagsHandedOn.vue'

export interface OverEmissionFlag {
  id: string
  day: string
  tool: string
  otel_usd: string
  api_usd: string
  over_usd: string
  sessions: { conversation_id: string; cost_usd: string; tokens: number; first_event: string; last_event: string }[]
}

export function useOverReported() {
  const { data, refresh, error, status } = useFetch<{ flags: OverEmissionFlag[]; handed_on?: HandedOnFlag[] }>(
    '/api/v1/me/over-emission',
    { key: 'me-over-emission', dedupe: 'defer', default: () => ({ flags: [], handed_on: [] }), lazy: true },
  )
  return {
    flags: computed(() => data.value?.flags ?? []),
    handedOn: computed(() => data.value?.handed_on ?? []),
    error,
    refresh,
    state: computed(() => sourceState(status.value, error.value != null)),
  }
}
