// why(security): a nextLink is followed only when it is on the same Graph base, so a hostile or broken answer cannot send the app's token elsewhere.
import { z } from 'zod'
import { graphBaseUrl, graphBetaBaseUrl, graphGetRaw, type GraphCallOptions } from './directory'

export type M365Read =
  | 'service' | 'funding' | 'balance' | 'seat_report'
  | 'people' | 'sessions' | 'policies' | 'policy_groups' | 'person_balance'

export type M365Outcome<T> =
  | { kind: 'ok'; rows: T[]; duplicates: number }
  | { kind: 'missing'; status: number }
  | { kind: 'denied'; status: number }
  | { kind: 'throttled'; retryAfterMs: number }
  | { kind: 'failed'; status: number | null; detail: string }
  | { kind: 'schema'; detail: string }

const quantity = z.number().finite().nonnegative()
const utcDay = z.string().regex(/^\d{4}-\d{2}-\d{2}$/)

export const ServiceUsageRow = z.object({
  serviceId: z.string().min(1).max(200),
  usageDate: utcDay,
  consumedQuantity: quantity,
})
export type ServiceUsageRow = z.infer<typeof ServiceUsageRow>

export const FundingRow = z.object({
  fundingClass: z.string().min(1).max(200),
  month: z.string().regex(/^\d{4}-\d{2}$/),
  consumedQuantity: quantity,
})
export type FundingRow = z.infer<typeof FundingRow>

export const BalanceRow = z.object({
  billingMethod: z.string().min(1).max(200),
  purchasedQuantity: quantity.nullable().optional(),
  consumedQuantity: quantity.nullable().optional(),
  remainingQuantity: z.number().finite().nullable().optional(),
})
export type BalanceRow = z.infer<typeof BalanceRow>

const optDay = utcDay.nullable().optional()
export const SeatReportRow = z.object({
  reportRefreshDate: utcDay,
  userPrincipalName: z.string().min(1).max(400),
  lastActivityDate: optDay,
  microsoftTeamsCopilotLastActivityDate: optDay,
  wordCopilotLastActivityDate: optDay,
  excelCopilotLastActivityDate: optDay,
  powerPointCopilotLastActivityDate: optDay,
  outlookCopilotLastActivityDate: optDay,
  copilotChatLastActivityDate: optDay,
})
export type SeatReportRow = z.infer<typeof SeatReportRow>

export const SEAT_APPS = {
  teams: 'microsoftTeamsCopilotLastActivityDate',
  word: 'wordCopilotLastActivityDate',
  excel: 'excelCopilotLastActivityDate',
  powerPoint: 'powerPointCopilotLastActivityDate',
  outlook: 'outlookCopilotLastActivityDate',
  chat: 'copilotChatLastActivityDate',
} as const satisfies Record<string, keyof SeatReportRow>

const Page = z.object({ value: z.array(z.unknown()), '@odata.nextLink': z.string().optional() })

export const M365_MAX_PAGES = 500

function retryAfterMs(res: Response): number {
  const h = res.headers.get('retry-after')
  const secs = h !== null && /^\d+$/.test(h.trim()) ? Number(h.trim()) : NaN
  if (Number.isFinite(secs)) return Math.min(secs, 3_600) * 1000
  const at = h ? Date.parse(h) : NaN
  if (Number.isFinite(at)) return Math.max(0, Math.min(at - Date.now(), 3_600_000))
  return 60_000
}

export function sameGraphBase(next: string, base: string = graphBetaBaseUrl()): boolean {
  try {
    const a = new URL(next)
    const b = new URL(base)
    return a.origin === b.origin && a.pathname.startsWith(`${b.pathname.replace(/\/$/, '')}/`)
  } catch {
    return false
  }
}

async function readPaged<T>(
  firstUrl: string,
  schema: z.ZodType<T>,
  key: (row: T) => string,
  call: GraphCallOptions,
  base: string = graphBetaBaseUrl(),
  maxPages: number = M365_MAX_PAGES,
): Promise<M365Outcome<T>> {
  const byKey = new Map<string, T>()
  let duplicates = 0
  let url: string | undefined = firstUrl
  for (let page = 0; url; page++) {
    if (page >= M365_MAX_PAGES) return { kind: 'failed', status: null, detail: `more than ${M365_MAX_PAGES} pages` }
    let res: Response
    try {
      res = await graphGetRaw(url, call)
    } catch (e) {
      return { kind: 'failed', status: null, detail: e instanceof Error ? e.name : 'error' }
    }
    if (res.status === 404 || res.status === 503) return { kind: 'missing', status: res.status }
    if (res.status === 401 || res.status === 403) return { kind: 'denied', status: res.status }
    if (res.status === 429) return { kind: 'throttled', retryAfterMs: retryAfterMs(res) }
    if (!res.ok) return { kind: 'failed', status: res.status, detail: `HTTP ${res.status}` }
    let body: unknown
    try {
      body = await res.json()
    } catch {
      return { kind: 'schema', detail: 'the answer is not JSON' }
    }
    const pageParsed = Page.safeParse(body)
    if (!pageParsed.success) return { kind: 'schema', detail: 'the answer has no value list' }
    for (const [i, raw] of pageParsed.data.value.entries()) {
      const row = schema.safeParse(raw)
      if (!row.success) {
        const issue = row.error.issues[0]
        return { kind: 'schema', detail: `row ${i} of page ${page + 1}: ${issue ? `${issue.path.join('.')} ${issue.message}` : 'invalid'}` }
      }
      const k = key(row.data)
      if (byKey.has(k)) duplicates++
      byKey.set(k, row.data)
    }
    const next = pageParsed.data['@odata.nextLink']
    if (next !== undefined && !sameGraphBase(next, base)) return { kind: 'schema', detail: 'a next page points outside Graph' }
    url = page + 1 >= maxPages && maxPages < M365_MAX_PAGES ? undefined : next
  }
  return { kind: 'ok', rows: [...byKey.values()], duplicates }
}

const cm = (path: string, q: Record<string, string> = {}) => {
  const qs = new URLSearchParams(q).toString()
  return `${graphBetaBaseUrl()}/copilot/costManagement/${path}${qs ? `?${qs}` : ''}`
}

export function serviceUsage(day: string, call: GraphCallOptions = {}): Promise<M365Outcome<ServiceUsageRow>> {
  const next = new Date(`${day}T00:00:00Z`)
  next.setUTCDate(next.getUTCDate() + 1)
  const end = next.toISOString().slice(0, 10)
  return readPaged(cm('serviceUsageRecords', { startDate: day, endDate: end }), ServiceUsageRow, (r) => `${r.usageDate}|${r.serviceId}`, call)
}

export function funding(month: string, call: GraphCallOptions = {}): Promise<M365Outcome<FundingRow>> {
  return readPaged(cm('fundingUsageRecords', { month }), FundingRow, (r) => `${r.month}|${r.fundingClass}`, call)
}

export function balance(call: GraphCallOptions = {}): Promise<M365Outcome<BalanceRow>> {
  return readPaged(cm('getTenantCreditBalance'), BalanceRow, (r) => r.billingMethod, call)
}

export function seatReport(call: GraphCallOptions = {}): Promise<M365Outcome<SeatReportRow>> {
  const url = `${graphBetaBaseUrl()}/reports/getMicrosoft365CopilotUsageUserDetail(period='D30')?$format=application/json`
  let row = 0
  return readPaged(url, SeatReportRow, () => String(row++), call)
}

// why(provider): every quantity is in Copilot credits; a row in any other unit is a schema failure, never converted.

const creditUnit = z.literal('copilotCredit')
const entraId = z.string().min(1).max(200)

export const UserUsageRow = z.object({
  userId: entraId,
  consumedQuantity: quantity,
  sessionCount: z.number().int().nonnegative().nullable().optional(),
  unit: creditUnit,
})
export type UserUsageRow = z.infer<typeof UserUsageRow>

export const UserServiceRow = z.object({
  id: z.string().min(1).max(200),
  consumedQuantity: quantity,
  unit: creditUnit,
})
export type UserServiceRow = z.infer<typeof UserServiceRow>

const UserDetail = z.object({
  userId: entraId,
  consumedQuantity: quantity,
  unit: creditUnit,
  services: z.array(UserServiceRow),
})

const instant = z.string().datetime({ offset: true })
export const UserSessionRow = z.object({
  id: z.string().min(1).max(400),
  sourceSessionId: z.string().max(400).nullable().optional(),
  consumedQuantity: quantity,
  unit: creditUnit,
  firstActivityDateTime: instant.nullable().optional(),
  lastActivityDateTime: instant.nullable().optional(),
})
export type UserSessionRow = z.infer<typeof UserSessionRow>

const Quantity = z.union([
  z.object({ '@odata.type': z.literal('#microsoft.graph.limitedCostManagementQuantity'), value: quantity, unit: creditUnit }),
  z.object({ '@odata.type': z.literal('#microsoft.graph.unlimitedCostManagementQuantity'), unit: creditUnit }),
]).transform((q) => ('value' in q ? q.value : null))

export const ServiceBalanceRow = z.object({
  serviceId: z.string().min(1).max(200),
  spendingPolicyId: z.string().max(200).nullable().optional(),
  configuredPerUserLimit: Quantity.nullable().optional(),
  consumedQuantity: quantity.nullable().optional(),
  remainingQuantity: Quantity.nullable().optional(),
  isConsumptionAllowed: z.boolean().nullable().optional(),
  accessDecisionReason: z.string().max(100).nullable().optional(),
})
export type ServiceBalanceRow = z.infer<typeof ServiceBalanceRow>

export const PolicyRow = z.object({
  '@odata.type': z.enum(['#microsoft.graph.allUsersSpendingPolicy', '#microsoft.graph.selectedGroupsSpendingPolicy']),
  id: z.string().min(1).max(200),
  displayName: z.string().max(200).nullable().optional(),
  status: z.string().max(50).nullable().optional(),
  periodLimit: Quantity,
  perUserLimit: Quantity,
})
export type PolicyRow = z.infer<typeof PolicyRow>

export const PolicyServiceRow = z.object({
  serviceId: z.string().min(1).max(200),
  state: z.string().min(1).max(50),
})
export type PolicyServiceRow = z.infer<typeof PolicyServiceRow>

const IdRow = z.object({ id: z.string().min(1).max(200) })
export type IdRow = z.infer<typeof IdRow>

const ur = (path: string, q: Record<string, string> = {}) => cm(`usageReports/${path}`, q)
const enc = encodeURIComponent

export function nextUtcDay(day: string): string {
  const d = new Date(`${day}T00:00:00Z`)
  d.setUTCDate(d.getUTCDate() + 1)
  return d.toISOString().slice(0, 10)
}

export function userUsage(day: string, call: GraphCallOptions = {}): Promise<M365Outcome<UserUsageRow>> {
  return readPaged(ur('userUsageRecords', { startDate: day, endDate: nextUtcDay(day), $top: '100' }), UserUsageRow, (r) => r.userId, call)
}

export function userUsageProbe(day: string, call: GraphCallOptions = {}): Promise<M365Outcome<UserUsageRow>> {
  return readPaged(ur('userUsageRecords', { startDate: day, endDate: nextUtcDay(day), $top: '1' }), UserUsageRow, (r) => r.userId, call, graphBetaBaseUrl(), 1)
}

export async function userServices(userId: string, day: string, call: GraphCallOptions = {}): Promise<M365Outcome<UserServiceRow>> {
  const url = ur(`userUsageDetails/${enc(userId)}`, {
    startDateTime: `${day}T00:00:00Z`,
    endDateTime: `${nextUtcDay(day)}T00:00:00Z`,
    $expand: 'services',
  })
  let res: Response
  try {
    res = await graphGetRaw(url, call)
  } catch (e) {
    return { kind: 'failed', status: null, detail: e instanceof Error ? e.name : 'error' }
  }
  if (res.status === 404 || res.status === 503) return { kind: 'missing', status: res.status }
  if (res.status === 401 || res.status === 403) return { kind: 'denied', status: res.status }
  if (res.status === 429) return { kind: 'throttled', retryAfterMs: retryAfterMs(res) }
  if (!res.ok) return { kind: 'failed', status: res.status, detail: `HTTP ${res.status}` }
  let body: unknown
  try {
    body = await res.json()
  } catch {
    return { kind: 'schema', detail: 'the answer is not JSON' }
  }
  const parsed = UserDetail.safeParse(body)
  if (!parsed.success) {
    const issue = parsed.error.issues[0]
    return { kind: 'schema', detail: issue ? `${issue.path.join('.')} ${issue.message}` : 'invalid' }
  }
  if (parsed.data.userId !== userId) return { kind: 'schema', detail: 'the answer is for another person' }
  const byId = new Map<string, UserServiceRow>()
  let duplicates = 0
  for (const s of parsed.data.services) {
    if (byId.has(s.id)) duplicates++
    byId.set(s.id, s)
  }
  return { kind: 'ok', rows: [...byId.values()], duplicates }
}

export function userSessions(userId: string, day: string, call: GraphCallOptions = {}): Promise<M365Outcome<UserSessionRow>> {
  return readPaged(
    ur(`userUsageDetails/${enc(userId)}/sessions`, {
      startDateTime: `${day}T00:00:00Z`,
      endDateTime: `${nextUtcDay(day)}T00:00:00Z`,
      $top: '100',
    }),
    UserSessionRow,
    (r) => r.id,
    call,
  )
}

export function userServiceBalances(userId: string, call: GraphCallOptions = {}): Promise<M365Outcome<ServiceBalanceRow>> {
  return readPaged(cm(`userBalances/${enc(userId)}/serviceBalances`), ServiceBalanceRow, (r) => r.serviceId, call)
}

export function spendingPolicies(call: GraphCallOptions = {}): Promise<M365Outcome<PolicyRow>> {
  return readPaged(cm('spendingPolicies'), PolicyRow, (r) => r.id, call)
}

export function policyServices(policyId: string, call: GraphCallOptions = {}): Promise<M365Outcome<PolicyServiceRow>> {
  return readPaged(cm(`spendingPolicies/${enc(policyId)}/serviceSettings`), PolicyServiceRow, (r) => r.serviceId, call)
}

export function policyGroups(policyId: string, call: GraphCallOptions = {}): Promise<M365Outcome<IdRow>> {
  return readPaged(cm(`spendingPolicies/${enc(policyId)}/microsoft.graph.selectedGroupsSpendingPolicy/assignedGroups`), IdRow, (r) => r.id, call)
}

export function groupUserIds(groupId: string, call: GraphCallOptions = {}): Promise<M365Outcome<IdRow>> {
  const base = graphBaseUrl()
  const url = `${base}/groups/${enc(groupId)}/transitiveMembers/microsoft.graph.user?${new URLSearchParams({ $select: 'id', $top: '999' }).toString()}`
  return readPaged(url, IdRow, (r) => r.id, call, base)
}
