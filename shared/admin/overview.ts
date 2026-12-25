import type { AlertMenu } from '../alerts/menus'
import { monthShort } from '../format/month-words'
import { minutesAgoWords } from '../observability/freshness'
import type { GoLiveChecklist } from './go-live'

export interface OverviewNeed {
  key: AlertMenu | 'org-setup' | 'finance-code' | 'untied-rights'
  label: string
  detail: string | null
  count: number
  action: { label: string; to: string }
}

export interface OverviewProviderRead {
  provider: 'anthropic' | 'github'
  label: string
  lastGoodRead: string | null
  sourcesExpected: number
  sourcesPulled: number
  newestPull: string | null
}

export interface OverviewScope {
  kind: 'region' | 'all'
  regionId: string | null
  name: string
}

export interface AdminOverview {
  checkedAt: string
  scope: OverviewScope
  needs: OverviewNeed[]
  flow: {
    flowing: boolean
    usageLastSeen: string | null
    providers: OverviewProviderRead[]
    settledThrough: string
  }
  facts: {
    teammates: number
    usingAiThisMonth: number
    spendThisMonthUsd: number
    month: string
    through: string | null
  }
  goLive: GoLiveChecklist
  adoption: AdoptionByUnit
}

export const OVERVIEW_ROWS: Partial<Record<AlertMenu, { label: (n: number) => string; action: string }>> = {
  'admin-providers': { label: (n) => (n === 1 ? '1 provider check needs attention' : `${n} provider checks need attention`), action: 'Open' },
  'admin-reconciliation': { label: (n) => (n === 1 ? '1 reconciliation item needs attention' : `${n} reconciliation items need attention`), action: 'Open' },
  'admin-diagnostics': { label: (n) => (n === 1 ? '1 data health condition this week' : `${n} data health conditions this week`), action: 'Open' },
  'admin-usage-flags': { label: (n) => (n === 1 ? '1 usage flag waiting' : `${n} usage flags waiting`), action: 'Review' },
  'admin-project-requests': { label: (n) => (n === 1 ? '1 project request waiting' : `${n} project requests waiting`), action: 'Review' },
  'admin-projects': { label: (n) => (n === 1 ? '1 project with nobody to tell' : `${n} projects with nobody to tell`), action: 'Open' },
  'admin-feedback': { label: (n) => (n === 1 ? '1 new piece of feedback' : `${n} new pieces of feedback`), action: 'Open' },
}

export const FLOWING_USAGE_MINUTES = 360
export const FLOWING_PROVIDER_HOURS = 24

export function isFlowing(
  nowIso: string,
  usageLastSeen: string | null,
  providers: ReadonlyArray<{ lastGoodRead: string | null }>,
): boolean {
  const now = Date.parse(nowIso)
  if (usageLastSeen == null || now - Date.parse(usageLastSeen) > FLOWING_USAGE_MINUTES * 60_000) return false
  return providers.every((p) => p.lastGoodRead != null && now - Date.parse(p.lastGoodRead) <= FLOWING_PROVIDER_HOURS * 3_600_000)
}

export function agoWords(thenIso: string | null, nowIso: string): string {
  if (!thenIso) return 'never'
  const mins = Math.max(0, Math.round((Date.parse(nowIso) - Date.parse(thenIso)) / 60_000))
  if (mins < 1) return 'just now'
  return minutesAgoWords(mins)
}

export function providerReadWords(
  p: Pick<OverviewProviderRead, 'lastGoodRead' | 'sourcesExpected' | 'sourcesPulled' | 'newestPull'>,
  nowIso: string,
): string {
  if (p.lastGoodRead) return agoWords(p.lastGoodRead, nowIso)
  if (p.sourcesPulled === 0 || !p.newestPull) return 'no pull recorded yet'
  return `${p.sourcesPulled} of ${p.sourcesExpected} sources pulled, the latest ${agoWords(p.newestPull, nowIso)}`
}

export function dayWords(day: string): string {
  return `${Number(day.slice(8, 10))} ${monthShort(Number(day.slice(5, 7))) ?? ''}`
}

export interface AdoptionByUnit {
  through: string | null
  units: Array<{ unitId: string | null; name: string; people: number; device: number; usedAi: number | null; tagged: number | null }>
}
