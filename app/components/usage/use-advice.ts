import type { MyCampaignsBody } from '#shared/finops/campaigns'
import type { MonthRecapShown } from '../home/RecapCard.vue'
import type { ConsumptionResp } from './types'

export type MyInsights = Pick<ConsumptionResp, 'insights' | 'trials'>
export type MonthRecap = MonthRecapShown | { show: false; month: string; reason: string }

const noRecap = (): MonthRecap => ({ show: false, month: '', reason: 'loading' })

// why(perf): the card and the drawer share each of these reads, made after the page has drawn.
export const useAdvice = () => useLazyFetch<MyInsights>('/api/v1/me/insights', { key: 'me-insights', server: false })
export const useMyCampaigns = () => useFetch<MyCampaignsBody>('/api/v1/me/campaigns', { key: 'me-campaigns', lazy: true, retry: false })
export const useMyRecap = () => useFetch<MonthRecap>('/api/v1/me/recap', { key: 'me-recap', default: noRecap, lazy: true })
