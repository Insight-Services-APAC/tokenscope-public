import { computed } from 'vue'
import { earlyFetchOption } from '../utils/early-fetch'
import { sourceState } from '#shared/usage/needs-you'

// why(invariant): the bell and Home's "needs you" sentence read this one count.
export function useInboxUnread() {
  const { session } = useSession()
  const { data, error, status, refresh } = useLazyFetch<{ items: unknown[]; total: number }>(
    '/api/v1/me/inbox?ack_state=unread&limit=1',
    { key: 'inbox-open-count', server: false, dedupe: 'defer', $fetch: earlyFetchOption, default: () => ({ items: [], total: 0 }), watch: [session] },
  )
  return {
    unread: computed(() => data.value?.total ?? 0),
    state: computed(() => sourceState(status.value, error.value != null)),
    refresh,
  }
}
