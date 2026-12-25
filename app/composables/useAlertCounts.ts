import { computed, watch } from 'vue'
import type { FeedbackButton } from '#shared/schemas/feedback'
import type { CountKey } from '#shared/alerts/menus'
import { earlyFetchOption } from '../utils/early-fetch'

interface AlertCountsResponse {
  entries: Partial<Record<CountKey, number>>
  placementCountedAt?: string | null
  placementRecounting?: boolean
  feedback?: FeedbackButton
}

const RECOUNT_POLL_MS = 4000
const RECOUNT_POLL_LIMIT_MS = 30_000
let recountPollStartedAt: number | null = null
let recountPollPending = false
let recountPollGaveUpOn: unknown = null

export const ALERT_COUNTS_KEY = 'alert-counts'

export function useAlertCounts() {
  const { session } = useSession()
  const { data, refresh, status } = useLazyFetch<AlertCountsResponse>('/api/v1/me/alert-counts', {
    key: ALERT_COUNTS_KEY,
    server: false,
    // why(perf): 'defer' joins the in-flight read (header and sidebar both ask); the default 'cancel' sends a second
    dedupe: 'defer',
    $fetch: earlyFetchOption,
    default: () => ({ entries: {} }),
    watch: [session],
  })
  // why(perf): the first read's recount runs after the response, so ask again every 4 s until the server says it has finished, for 30 s at most
  watch(data, (d) => {
    if (!d?.placementRecounting) {
      recountPollStartedAt = null
      recountPollGaveUpOn = null
      return
    }
    if (recountPollPending || d === recountPollGaveUpOn) return
    recountPollStartedAt ??= Date.now()
    if (Date.now() - recountPollStartedAt + RECOUNT_POLL_MS > RECOUNT_POLL_LIMIT_MS) {
      recountPollStartedAt = null
      recountPollGaveUpOn = d
      return
    }
    recountPollPending = true
    setTimeout(() => {
      recountPollPending = false
      void refreshNuxtData(ALERT_COUNTS_KEY)
    }, RECOUNT_POLL_MS)
  })
  const counts = computed(() => data.value?.entries ?? {})
  const countOf = (menu: CountKey): number => counts.value[menu] ?? 0
  // why(invariant): undefined until a read has answered, so a failed or running read never takes the header's button away.
  const feedbackRead = computed<FeedbackButton | undefined>(() => (status?.value === 'success' ? (data.value?.feedback ?? 'none') : undefined))
  return { counts, countOf, feedbackRead, refresh, status }
}

export function refreshAlertCounts(): Promise<void> {
  return refreshNuxtData(ALERT_COUNTS_KEY)
}

const BADGE_POLL_MS = 2000
const BADGE_POLL_LIMIT_MS = 30_000

// why(perf): the server recounts after a Placement write has returned, so ask again until the stored count's time has moved past the write, for 30 seconds at most
export function refreshPlacementBadge(): void {
  const countedAt = (): string | null => useNuxtData<AlertCountsResponse>(ALERT_COUNTS_KEY).data.value?.placementCountedAt ?? null
  const before = countedAt()
  const started = Date.now()
  const tick = async (): Promise<void> => {
    await refreshAlertCounts()
    if (countedAt() !== before || Date.now() - started >= BADGE_POLL_LIMIT_MS) return
    setTimeout(() => void tick(), BADGE_POLL_MS)
  }
  void tick()
}
