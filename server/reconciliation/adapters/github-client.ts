import { z } from 'zod'
import { createError } from 'h3'
import { resilientFetch, type ResilientFetchOptions } from '../../utils/resilient-fetch'
import { readRawPage, errorPageFrom, paramPairsOf, pathOf, type RawPage, type RawPageErr } from '../../utils/raw-page'
import type { GithubAppAuth } from './github-app-auth'
import { decodePem } from './github-app-auth'
import { githubApiBase } from './github-api-base'

const SEATS_API_VERSION = '2026-03-10'
const REST_API_VERSION = '2022-11-28'
const APP_API_VERSION = '2026-03-10'

// why(provider): a malformed timestamp must read as unknown, never fail the whole roster page the bill depends on.
const SeatInstantSchema = z
  .unknown()
  .transform((v) => (typeof v === 'string' && !Number.isNaN(Date.parse(v)) ? new Date(v).toISOString() : null))

export const SeatSchema = z
  .object({
    assignee: z.object({ login: z.string() }).passthrough(),
    organization: z.object({ login: z.string() }).passthrough().nullable().optional(),
    assigning_team: z.union([z.string(), z.object({ name: z.string() }).passthrough()]).nullable().optional(),
    plan_type: z.string().nullable().optional(),
    last_activity_at: SeatInstantSchema.optional(),
    created_at: SeatInstantSchema.optional(),
  })
  .passthrough()
export type GithubSeat = z.infer<typeof SeatSchema>

const SeatsPageSchema = z.object({
  total_seats: z.number().optional(),
  // why(provider): No .default([]): a 200 with no `seats` key must stay distinguishable from an empty roster, because the prune deletes on it.
  seats: z.array(z.unknown()).optional(),
})

// why(provider): one seat GitHub returns without an assignee must not cost everybody else theirs; it is left out and the roster counts as incomplete, so nothing is removed on its account. Only a pull where no seat on any page can be read is a changed answer and fails.
function readableSeats(page: unknown[]): { seats: GithubSeat[]; unreadable: Error | undefined } {
  const parsed = page.map((s) => SeatSchema.safeParse(s))
  return { seats: parsed.flatMap((r) => (r.success ? [r.data] : [])), unreadable: parsed.find((r) => !r.success)?.error }
}

export interface SeatsPullDiagnostics {
  seats: GithubSeat[]
  pagesCapped: boolean
  shortPageBreak: boolean
  rosterIncomplete: boolean
  reportedEmpty?: boolean
}

export interface OrgSeatsPullDiagnostics {
  seats: Array<{ login: string; org: string; lastActivityAt?: string | null; createdAt?: string | null }>
  installed: boolean
  pagesCapped: boolean
  shortPageBreak: boolean
  rosterIncomplete: boolean
  reportedEmpty?: boolean
}

const UsageItemSchema = z
  .object({
    product: z.string().optional(),
    sku: z.string().optional(),
    model: z.string().optional(),
    unitType: z.string().optional(),
    pricePerUnit: z.number().optional(),
    grossQuantity: z.number().default(0),
    grossAmount: z.number().default(0),
    discountQuantity: z.number().default(0),
    discountAmount: z.number().default(0),
    netQuantity: z.number().default(0),
    netAmount: z.number().default(0),
  })
  .passthrough()
export type GithubUsageItem = z.infer<typeof UsageItemSchema>

const AiCreditUsageSchema = z.object({
  timePeriod: z.record(z.string(), z.number()).optional(),
  usageItems: z.array(UsageItemSchema).default([]),
})
export type GithubAiCreditUsage = z.infer<typeof AiCreditUsageSchema> & {
  complete?: boolean
}

function isNonNegativeNumber(v: unknown): boolean {
  return typeof v === 'number' && Number.isFinite(v) && v >= 0
}

// why(provider): the parse defaults absent fields to [] and 0, so completeness is judged on the body before parsing, or a malformed day would read as a day of no usage.
export function aiCreditUsageComplete(body: unknown, date: { year: number; month: number; day: number }): boolean {
  if (!body || typeof body !== 'object') return false
  const b = body as { usageItems?: unknown; timePeriod?: unknown }
  if (!Array.isArray(b.usageItems)) return false
  if (b.timePeriod !== undefined && b.timePeriod !== null) {
    if (typeof b.timePeriod !== 'object') return false
    const tp = b.timePeriod as Record<string, unknown>
    if (tp.year !== date.year || tp.month !== date.month || tp.day !== date.day) return false
  }
  return b.usageItems.every((item) => {
    if (!item || typeof item !== 'object') return false
    const i = item as Record<string, unknown>
    return isNonNegativeNumber(i.grossQuantity) && isNonNegativeNumber(i.grossAmount)
  })
}

// why(provider): money by surface is booked only from a body whose every item names a model and carries finite, non-negative credits and dollars, for the asked day and person.
export function appBillingDayComplete(
  body: unknown,
  date: { year: number; month: number; day: number },
  login: string | null,
): boolean {
  if (!aiCreditUsageComplete(body, date)) return false
  const b = body as { timePeriod?: unknown; user?: unknown; usageItems: unknown[] }
  if (!b.timePeriod || typeof b.timePeriod !== 'object') return false
  if (login !== null && typeof b.user === 'string' && b.user.toLowerCase() !== login.toLowerCase()) return false
  if (login === null && b.user !== undefined && b.user !== null) return false
  return b.usageItems.every((item) => {
    const i = item as Record<string, unknown>
    const model = typeof i.model === 'string' && i.model.trim() !== ''
    const optional = (v: unknown) => v === undefined || v === null || isNonNegativeNumber(v)
    return model && optional(i.discountQuantity) && optional(i.discountAmount) && optional(i.netQuantity) && optional(i.netAmount)
  })
}

export interface GithubAppBillingDay {
  usageItems: GithubUsageItem[]
  complete: boolean
}

// why(provider): netAmount has no default: an absent or renamed field must throw, never book a silent $0.
const BillingUsageItemSchema = z
  .object({
    date: z.string().nullable().optional(),
    product: z.string().nullable().optional(),
    sku: z.string().nullable().optional(),
    quantity: z.number().default(0),
    unitType: z.string().nullable().optional(),
    pricePerUnit: z.number().default(0),
    grossAmount: z.number().default(0),
    discountAmount: z.number().default(0),
    netAmount: z.number(),
    organizationName: z.string().nullable().optional(),
    repositoryName: z.string().nullable().optional(),
  })
  .passthrough()
export type GithubBillingUsageItem = z.infer<typeof BillingUsageItemSchema>

export const BillingUsageReportSchema = z.object({
  usageItems: z.array(BillingUsageItemSchema).default([]),
})
export type GithubBillingUsageReport = z.infer<typeof BillingUsageReportSchema>

const ExternalIdentitySchema = z.object({
  samlIdentity: z
    .object({
      nameId: z.string().nullable().optional(),
      emails: z.array(z.object({ value: z.string(), primary: z.boolean().nullable().optional() })).nullable().optional(),
    })
    .nullable()
    .optional(),
  user: z.object({ login: z.string() }).nullable().optional(),
})
export type GithubExternalIdentity = z.infer<typeof ExternalIdentitySchema>

const ExternalIdentitiesGqlSchema = z.object({
  data: z
    .object({
      organization: z
        .object({
          samlIdentityProvider: z
            .object({
              externalIdentities: z.object({
                pageInfo: z.object({ hasNextPage: z.boolean(), endCursor: z.string().nullable() }),
                nodes: z.array(ExternalIdentitySchema),
              }),
            })
            .nullable(),
        })
        .nullable(),
    })
    .nullable()
    .optional(),
  errors: z.array(z.object({ type: z.string().optional(), message: z.string() })).optional(),
})

export interface SamlIdentity {
  login: string
  ssoEmail: string
}

const ConsumedLicenseUserSchema = z
  .object({
    github_com_login: z.string().nullable().optional(),
    github_com_saml_name_id: z.string().nullable().optional(),
  })
  .passthrough()

const ConsumedLicensesPageSchema = z.object({
  total_seats_consumed: z.number().optional(),
  users: z.array(ConsumedLicenseUserSchema).default([]),
})

const UserProfileSchema = z
  .object({
    name: z.string().nullable().optional(),
    email: z.string().nullable().optional(),
  })
  .passthrough()

export interface ConsumedLicenseIdentity {
  login: string
  ssoEmail: string
}

const MetricsReportSchema = z.object({
  download_links: z.array(z.string()).default([]),
  report_day: z.string().optional(),
})

const cliTokenUsage = z
  .object({
    prompt_tokens_sum: z.number().nullable().optional(),
    output_tokens_sum: z.number().nullable().optional(),
    avg_tokens_per_request: z.number().nullable().optional(),
  })
  .passthrough()

const languageModelEntry = z
  .object({
    model: z.string().nullable().optional(),
    language: z.string().nullable().optional(),
    user_initiated_interaction_count: z.number().nullish().catch(undefined),
    code_generation_activity_count: z.number().nullish().catch(undefined),
  })
  .passthrough()

const languageFeatureEntry = z
  .object({
    language: z.string().nullable().optional(),
    feature: z.string().nullable().optional(),
    user_initiated_interaction_count: z.number().nullish().catch(undefined),
    code_generation_activity_count: z.number().nullish().catch(undefined),
  })
  .passthrough()

const UserMetricsRecordSchema = z
  .object({
    user_login: z.string().nullable().optional(),
    user_id: z.number().nullable().optional(),
    day: z.string().nullable().optional(),
    ai_credits_used: z.number().nullable().optional(),
    loc_added_sum: z.number().nullish().catch(undefined),
    loc_deleted_sum: z.number().nullish().catch(undefined),
    loc_suggested_to_add_sum: z.number().nullish().catch(undefined),
    loc_suggested_to_delete_sum: z.number().nullish().catch(undefined),
    code_generation_activity_count: z.number().nullish().catch(undefined),
    code_acceptance_activity_count: z.number().nullish().catch(undefined),
    user_initiated_interaction_count: z.number().nullish().catch(undefined),
    totals_by_model_feature: z
      .array(
        z
          .object({
            model: z.string().nullable().optional(),
            feature: z.string().nullable().optional(),
            user_initiated_interaction_count: z.number().nullable().optional(),
          })
          .passthrough(),
      )
      .optional()
      .catch(undefined),
    totals_by_language_model: z.array(languageModelEntry).optional().catch(undefined),
    totals_by_language_feature: z.array(languageFeatureEntry).optional().catch(undefined),
    totals_by_cli: z
      .object({ token_usage: cliTokenUsage.nullable().optional() })
      .passthrough()
      .optional()
      .catch(undefined),
    totals_by_copilot_app: z
      .object({ token_usage: cliTokenUsage.nullable().optional() })
      .passthrough()
      .optional()
      .catch(undefined),
  })
  .passthrough()

export interface UserDailyCredits {
  login: string
  // why(provider): a record without a usable ai_credits_used is NaN, unknown and never zero, so its login stays unasserted.
  credits: number
  raw: unknown
}

export interface UserDailyReport {
  rows: UserDailyCredits[]
  complete: boolean
}

export interface RawNdjsonRead {
  linksAvailable: number
  linksRead: number
  lineLimit: number
  linesRead: number
  linesCapped: boolean
  linesUnparseable: number
  records: unknown[]
  error: RawPageErr | null
}

export interface RawUserDailyCreditsPage {
  path: string
  params: Array<[string, string]>
  envelope: RawPage
  ndjson: RawNdjsonRead | null
}

const InstallableOrganizationSchema = z.object({ id: z.number(), login: z.string() }).passthrough()
const InstallableOrganizationsPageSchema = z.array(InstallableOrganizationSchema)

export interface InstallableOrganizationsResult {
  organizations: Array<{ id: number; login: string }>
  pagesCapped: boolean
  shortPageBreak: boolean
}

export class GithubCopilotClient {
  private constructor(
    private readonly enterpriseSlug: string,
    private readonly pat: string,
    private readonly appAuth?: GithubAppAuth,
    private readonly fetchOpts?: ResilientFetchOptions,
  ) {}

  static withPat(enterpriseSlug: string, pat: string, fetchOpts?: ResilientFetchOptions): GithubCopilotClient {
    let looksLikeAppKey = false
    try {
      decodePem(pat)
      looksLikeAppKey = true
    } catch {
      // Expected for a real PAT — decodePem's rejection IS the "not a PEM" signal.
    }
    if (looksLikeAppKey) {
      throw new Error(
        'GithubCopilotClient.withPat: the supplied value parses as a base64-encoded PEM private key, ' +
          'not a PAT. Pass the whole ResolvedCredential and branch on credential.kind (GithubCopilotClient.withApp ' +
          'for App mode) instead of flattening it to .value.',
      )
    }
    return new GithubCopilotClient(enterpriseSlug, pat, undefined, fetchOpts)
  }

  static withApp(enterpriseSlug: string, appAuth: GithubAppAuth, fetchOpts?: ResilientFetchOptions): GithubCopilotClient {
    return new GithubCopilotClient(enterpriseSlug, '', appAuth, fetchOpts)
  }

  private headers(extra: Record<string, string> = {}): Record<string, string> {
    return {
      Authorization: `Bearer ${this.pat}`,
      Accept: 'application/vnd.github+json',
      'X-GitHub-Api-Version': REST_API_VERSION,
      'User-Agent': 'tokenscope-reconciliation',
      ...extra,
    }
  }

  private appHeaders(token: string, extra: Record<string, string> = {}): Record<string, string> {
    return {
      Authorization: `Bearer ${token}`,
      Accept: 'application/vnd.github+json',
      'X-GitHub-Api-Version': APP_API_VERSION,
      'User-Agent': 'tokenscope-reconciliation',
      ...extra,
    }
  }

  private requireApp(): GithubAppAuth {
    if (!this.appAuth) {
      throw createError({
        statusCode: 500,
        statusMessage: 'Internal Server Error',
        data: {
          type: 'https://tokenscope.example.com/errors/github-app-misconfig',
          title: 'App-mode method called on a PAT-mode client',
          status: 500,
          detail: 'GithubCopilotClient App-mode method requires an App credential',
        },
      })
    }
    return this.appAuth
  }

  private fail(surface: string, status: number, bodySnippet?: string): never {
    throw createError({
      statusCode: 502,
      statusMessage: 'Bad Gateway',
      data: {
        type: 'https://tokenscope.example.com/errors/github-upstream',
        title: 'GitHub API call failed',
        status: 502,
        detail: `${surface} returned HTTP ${status}${bodySnippet ? ` :: ${bodySnippet}` : ''}`,
      },
    })
  }

  private async pullSeats(): Promise<SeatsPullDiagnostics> {
    const out: GithubSeat[] = []
    let shortPageBreak = false
    let pagesCapped = false
    let rosterIncomplete = false
    let reportedTotal: number | undefined
    let unreadable: Error | undefined
    for (let page = 1; page <= 100; page++) {
      // why(provider): GitHub secondary rate limits are certain at seats x days serial calls: resilientFetch honours retry-after.
      const res = await resilientFetch(
        `${githubApiBase()}/enterprises/${this.enterpriseSlug}/copilot/billing/seats?per_page=100&page=${page}`,
        { headers: this.headers({ 'X-GitHub-Api-Version': SEATS_API_VERSION }) },
        this.fetchOpts,
      )
      if (!res.ok) this.fail('seats', res.status)
      const body = SeatsPageSchema.parse(await res.json())
      if (body.total_seats !== undefined) reportedTotal = body.total_seats
      if (body.seats === undefined) {
        rosterIncomplete = true
        break
      }
      const read = readableSeats(body.seats)
      unreadable ??= read.unreadable
      out.push(...read.seats)
      if (body.seats.length < 100) {
        shortPageBreak = true
        break
      }
      if (page === 100) {
        pagesCapped = true
      }
    }
    if (unreadable && out.length === 0) throw unreadable
    if (unreadable || (reportedTotal !== undefined && out.length < reportedTotal)) rosterIncomplete = true
    return { seats: out, pagesCapped, shortPageBreak, rosterIncomplete, reportedEmpty: reportedTotal === 0 && out.length === 0 }
  }

  async listSeats(): Promise<GithubSeat[]> {
    return (await this.pullSeats()).seats
  }

  async listSeatsWithDiagnostics(): Promise<SeatsPullDiagnostics> {
    return this.pullSeats()
  }

  private aiCreditUsageUrl(login: string, date: { year: number; month: number; day: number }): string {
    const qs = `user=${encodeURIComponent(login)}&year=${date.year}&month=${date.month}&day=${date.day}`
    return `${githubApiBase()}/enterprises/${this.enterpriseSlug}/settings/billing/ai_credit/usage?${qs}`
  }

  async getAiCreditUsage(login: string, date: { year: number; month: number; day: number }): Promise<GithubAiCreditUsage> {
    const res = await resilientFetch(
      this.aiCreditUsageUrl(login, date),
      { headers: this.headers() },
      this.fetchOpts,
    )
    if (!res.ok) this.fail('ai_credit/usage', res.status)
    const body: unknown = await res.json()
    return { ...AiCreditUsageSchema.parse(body), complete: aiCreditUsageComplete(body, date) }
  }

  async rawAiCreditUsagePage(
    login: string,
    date: { year: number; month: number; day: number },
  ): Promise<{ path: string; params: Array<[string, string]>; page: RawPage }> {
    if (this.appAuth || !this.pat) {
      throw createError({
        statusCode: 500,
        statusMessage: 'Internal Server Error',
        data: {
          type: 'https://tokenscope.example.com/errors/github-app-misconfig',
          title: 'Diagnostics method called on a client with no PAT',
          status: 500,
          detail:
            'rawAiCreditUsagePage is PAT-mode only: it returns a raw provider error body and can ' +
            'only promise to scrub a credential it actually holds.',
        },
      })
    }
    const url = this.aiCreditUsageUrl(login, date)
    const res = await resilientFetch(url, { headers: this.headers() }, this.fetchOpts)
    return {
      path: pathOf(url),
      params: paramPairsOf(url),
      page: await readRawPage(res, { secrets: [this.pat] }),
    }
  }

  // why(provider): the Enterprise installation's enterprise_billing: read reads per-person ai_credit/usage with an App token (measured); a missing permission keeps its own status so the setup page can name it.
  private failBilling(status: number): never {
    const denied = status === 401 || status === 403
    throw createError({
      statusCode: denied || status === 404 || status === 429 ? status : 502,
      statusMessage: denied ? 'Forbidden' : 'Bad Gateway',
      data: {
        type: 'https://tokenscope.example.com/errors/github-upstream',
        title: 'GitHub billing read failed',
        status,
        upstreamStatus: status,
        detail: denied
          ? `ai_credit/usage returned HTTP ${status}: the GitHub App needs the Enterprise permission "enterprise_billing: read" to read money by surface`
          : `ai_credit/usage returned HTTP ${status}`,
      },
    })
  }

  private async appBillingDay(login: string | null, date: { year: number; month: number; day: number }): Promise<GithubAppBillingDay> {
    const app = this.requireApp()
    const installationId = await app.enterpriseInstallationId(this.enterpriseSlug)
    if (installationId == null) this.fail('enterprises/{ent}/installation (no install)', 404)
    const token = await app.installationToken(installationId)
    const qs = `${login === null ? '' : `user=${encodeURIComponent(login)}&`}year=${date.year}&month=${date.month}&day=${date.day}`
    const res = await resilientFetch(
      `${githubApiBase()}/enterprises/${encodeURIComponent(this.enterpriseSlug)}/settings/billing/ai_credit/usage?${qs}`,
      { headers: this.appHeaders(token) },
      this.fetchOpts,
    )
    if (!res.ok) this.failBilling(res.status)
    const body: unknown = await res.json()
    const complete = appBillingDayComplete(body, date, login)
    const parsed = AiCreditUsageSchema.safeParse(body)
    return { usageItems: parsed.success ? parsed.data.usageItems : [], complete: complete && parsed.success }
  }

  async getUserDayBilling(login: string, date: { year: number; month: number; day: number }): Promise<GithubAppBillingDay> {
    return this.appBillingDay(login, date)
  }

  async getEnterpriseDayBilling(date: { year: number; month: number; day: number }): Promise<GithubAppBillingDay> {
    return this.appBillingDay(null, date)
  }

  async getAiCreditUsageMonth(login: string, year: number, month: number): Promise<GithubAiCreditUsage> {
    const qs = `user=${encodeURIComponent(login)}&year=${year}&month=${month}`
    const res = await resilientFetch(
      `${githubApiBase()}/enterprises/${this.enterpriseSlug}/settings/billing/ai_credit/usage?${qs}`,
      { headers: this.headers() },
      this.fetchOpts,
    )
    if (!res.ok) this.fail('ai_credit/usage(month)', res.status)
    return AiCreditUsageSchema.parse(await res.json())
  }

  async getEnterpriseBillingUsage(year: number, month: number): Promise<GithubBillingUsageReport> {
    const url = `${githubApiBase()}/enterprises/${encodeURIComponent(this.enterpriseSlug)}/settings/billing/usage?year=${year}&month=${month}`
    let headers: Record<string, string>
    if (this.appAuth) {
      const app = this.requireApp()
      const installationId = await app.enterpriseInstallationId(this.enterpriseSlug)
      if (installationId == null) this.fail('enterprises/{ent}/installation (no install)', 404)
      const token = await app.installationToken(installationId)
      headers = this.appHeaders(token)
    } else {
      headers = this.headers()
    }
    const res = await resilientFetch(url, { headers }, this.fetchOpts)
    if (!res.ok) {
      const body = (await res.text().catch(() => '')).replace(/\s+/g, ' ').slice(0, 200)
      this.fail('enterprises/{ent}/settings/billing/usage', res.status, body)
    }
    return BillingUsageReportSchema.parse(await res.json())
  }

  async listSamlIdentities(orgLogin: string): Promise<SamlIdentity[]> {
    const query = `query($o:String!,$c:String){organization(login:$o){samlIdentityProvider{externalIdentities(first:100,after:$c){pageInfo{hasNextPage endCursor} nodes{samlIdentity{nameId emails{value primary}} user{login}}}}}}`
    let gqlHeaders: Record<string, string>
    if (this.appAuth) {
      const installationId = await this.appAuth.orgInstallationId(orgLogin)
      if (installationId == null) return []
      const token = await this.appAuth.installationToken(installationId)
      gqlHeaders = this.appHeaders(token, { 'Content-Type': 'application/json' })
    } else {
      gqlHeaders = this.headers({ 'Content-Type': 'application/json' })
    }
    const out: SamlIdentity[] = []
    let cursor: string | null = null
    for (let page = 1; page <= 100; page++) {
      const res = await resilientFetch(`${githubApiBase()}/graphql`, {
        method: 'POST',
        headers: gqlHeaders,
        body: JSON.stringify({ query, variables: { o: orgLogin, c: cursor } }),
      }, this.fetchOpts)
      if (!res.ok) this.fail('graphql externalIdentities', res.status)
      const parsed = ExternalIdentitiesGqlSchema.parse(await res.json())
      if (parsed.errors?.length) {
        throw createError({
          statusCode: 502,
          statusMessage: 'Bad Gateway',
          data: {
            type: 'https://tokenscope.example.com/errors/github-saml',
            title: 'SAML externalIdentities unavailable',
            status: 502,
            detail: parsed.errors.map((e) => e.type ?? 'error').join(','),
          },
        })
      }
      const ei = parsed.data?.organization?.samlIdentityProvider?.externalIdentities
      if (!ei) break
      for (const node of ei.nodes) {
        const login = node.user?.login
        const email = node.samlIdentity?.nameId ?? node.samlIdentity?.emails?.[0]?.value
        if (login && email) out.push({ login, ssoEmail: email })
      }
      if (!ei.pageInfo.hasNextPage) break
      cursor = ei.pageInfo.endCursor
    }
    return out
  }

  // why(provider): the metrics report is the App's day total per person; its money by surface comes from getUserDayBilling.

  async getUserDailyCredits(day: string): Promise<UserDailyCredits[]> {
    return (await this.getUserDailyReport(day)).rows
  }

  async getUserDailyReport(day: string): Promise<UserDailyReport> {
    const app = this.requireApp()
    const installationId = await app.enterpriseInstallationId(this.enterpriseSlug)
    if (installationId == null) this.fail('enterprises/{ent}/installation (no install)', 404)
    const token = await app.installationToken(installationId)
    const res = await resilientFetch(this.userDailyCreditsUrl(day), { headers: this.appHeaders(token) }, this.fetchOpts)
    if (!res.ok) {
      const body = (await res.text().catch(() => '')).replace(/\s+/g, ' ').slice(0, 200)
      this.fail('enterprises/{ent}/copilot/metrics/reports/users-1-day', res.status, body)
    }
    const report = MetricsReportSchema.parse(await res.json())
    // why(provider): The report is generated asynchronously: a 200 with no download_links means not ready, not zero.
    if (report.download_links.length === 0) {
      this.fail('copilot metrics users-1-day (report not ready — no download_links)', res.status)
    }
    if (report.report_day && report.report_day !== day) {
      this.fail(`copilot metrics users-1-day (report_day ${report.report_day} != requested ${day})`, res.status)
    }
    const out: UserDailyCredits[] = []
    let complete = true
    for (const link of report.download_links) {
      if (!link.startsWith('https://')) this.fail('copilot metrics report download (non-HTTPS link)', 0)
      // why(provider): Signed blob URL: send no auth header, a bearer breaks the pre-signed signature.
      let dl: Response
      try {
        dl = await resilientFetch(link, { headers: { 'User-Agent': 'tokenscope-reconciliation' } }, this.fetchOpts)
      } catch {
        // why(security): A network-layer throw carries the signed URL in its cause: re-raise with a constant message so it never reaches a log.
        this.fail('copilot metrics report download (network)', 0)
      }
      if (!dl.ok) this.fail('copilot metrics report download', dl.status)
      for (const raw of (await dl.text()).split('\n')) {
        const line = raw.trim()
        if (!line) continue
        // why(provider): a record nobody can be named for could be anyone's usage, so it makes the whole day incomplete; a named record that fails the schema makes only that login unknown.
        let json: unknown
        try {
          json = JSON.parse(line)
        } catch {
          complete = false
          continue
        }
        const named = json && typeof json === 'object' ? (json as { user_login?: unknown; day?: unknown }) : null
        const login = typeof named?.user_login === 'string' ? named.user_login.trim() : ''
        if (!login) {
          complete = false
          continue
        }
        if (typeof named?.day === 'string' && named.day !== day) complete = false
        const parsed = UserMetricsRecordSchema.safeParse(json)
        if (!parsed.success) {
          out.push({ login, credits: Number.NaN, raw: json })
          continue
        }
        const credits = parsed.data.ai_credits_used
        // why(provider): GitHub documents ai_credits_used as non-nullable, so a missing or negative value is malformed: unknown, not zero.
        out.push({ login, credits: typeof credits === 'number' && credits >= 0 ? credits : Number.NaN, raw: parsed.data })
      }
    }
    return { rows: out, complete }
  }

  private userDailyCreditsUrl(day: string): string {
    return `${githubApiBase()}/enterprises/${encodeURIComponent(this.enterpriseSlug)}/copilot/metrics/reports/users-1-day?day=${encodeURIComponent(day)}`
  }

  async rawUserDailyCreditsPage(day: string, opts: { lineLimit: number }): Promise<RawUserDailyCreditsPage> {
    const app = this.requireApp()
    const installationId = await app.enterpriseInstallationId(this.enterpriseSlug)
    if (installationId == null) this.fail('enterprises/{ent}/installation (no install)', 404)
    const token = await app.installationToken(installationId)
    const url = this.userDailyCreditsUrl(day)
    const res = await resilientFetch(url, { headers: this.appHeaders(token) }, this.fetchOpts)
    const envelope = await readRawPage(res, { secrets: [token] })
    const base = { path: pathOf(url), params: paramPairsOf(url), envelope }
    if (!envelope.ok) return { ...base, ndjson: null }

    const rawLinks = (envelope.body as { download_links?: unknown } | null)?.download_links
    const linksAvailable = Array.isArray(rawLinks) ? rawLinks.length : 0
    const read = (over: Partial<RawNdjsonRead>): RawUserDailyCreditsPage => ({
      ...base,
      ndjson: {
        linksAvailable,
        linksRead: 0,
        lineLimit: opts.lineLimit,
        linesRead: 0,
        linesCapped: false,
        linesUnparseable: 0,
        records: [],
        error: null,
        ...over,
      },
    })
    if (linksAvailable === 0) return read({})

    const link = (rawLinks as unknown[])[0]
    if (typeof link !== 'string' || !link.startsWith('https://')) {
      return read({
        error: errorPageFrom(0, 'the first download_links entry is not an https:// string; it was not fetched.'),
      })
    }

    let dl: Response
    try {
      // why(provider): Signed blob URL: send no auth header, a bearer breaks the pre-signed signature.
      dl = await resilientFetch(link, { headers: { 'User-Agent': 'tokenscope-reconciliation' } }, this.fetchOpts)
    } catch (err) {
      const detail = err instanceof Error ? `${err.name}: ${err.message}` : String(err)
      return read({ error: errorPageFrom(0, `signed-link download failed with no response :: ${detail}`, [link]) })
    }
    if (!dl.ok) {
      const body = await dl.text().catch(() => '<body could not be read>')
      return read({ error: errorPageFrom(dl.status, body, [link]) })
    }

    const text = await dl.text().catch(() => '')
    const records: unknown[] = []
    let linesRead = 0
    let linesUnparseable = 0
    let linesCapped = false
    for (const rawLine of text.split('\n')) {
      const line = rawLine.trim()
      if (!line) continue
      if (linesRead >= opts.lineLimit) {
        linesCapped = true
        break
      }
      linesRead += 1
      try {
        records.push(JSON.parse(line) as unknown)
      } catch {
        linesUnparseable += 1
      }
    }
    return read({ linksRead: 1, linesRead, linesCapped, linesUnparseable, records })
  }

  async listInstallableOrganizations(): Promise<InstallableOrganizationsResult> {
    const app = this.requireApp()
    const installationId = await app.enterpriseInstallationId(this.enterpriseSlug)
    if (installationId == null) this.fail('enterprises/{ent}/installation (no install)', 404)
    const token = await app.installationToken(installationId)
    const out: Array<{ id: number; login: string }> = []
    let shortPageBreak = false
    let pagesCapped = false
    for (let page = 1; page <= 100; page++) {
      const res = await resilientFetch(
        `${githubApiBase()}/enterprises/${encodeURIComponent(this.enterpriseSlug)}/apps/installable_organizations?per_page=100&page=${page}`,
        { headers: this.appHeaders(token) },
        this.fetchOpts,
      )
      if (!res.ok) this.fail('enterprises/{ent}/apps/installable_organizations', res.status)
      const body = InstallableOrganizationsPageSchema.parse(await res.json())
      for (const o of body) out.push({ id: o.id, login: o.login })
      if (body.length < 100) {
        shortPageBreak = true
        break
      }
      if (page === 100) {
        pagesCapped = true
      }
    }
    return { organizations: out, pagesCapped, shortPageBreak }
  }

  private async pullOrgSeats(orgLogin: string): Promise<OrgSeatsPullDiagnostics> {
    const app = this.requireApp()
    const installationId = await app.orgInstallationId(orgLogin)
    if (installationId == null) return { seats: [], installed: false, pagesCapped: false, shortPageBreak: false, rosterIncomplete: false }
    const token = await app.installationToken(installationId)
    const out: OrgSeatsPullDiagnostics['seats'] = []
    let shortPageBreak = false
    let pagesCapped = false
    let rosterIncomplete = false
    let reportedTotal: number | undefined
    let unreadable: Error | undefined
    for (let page = 1; page <= 100; page++) {
      const res = await resilientFetch(
        `${githubApiBase()}/orgs/${encodeURIComponent(orgLogin)}/copilot/billing/seats?per_page=100&page=${page}`,
        { headers: this.appHeaders(token, { 'X-GitHub-Api-Version': SEATS_API_VERSION }) },
        this.fetchOpts,
      )
      if (!res.ok) this.fail('orgs/{org}/copilot/billing/seats', res.status)
      const body = SeatsPageSchema.parse(await res.json())
      if (body.total_seats !== undefined) reportedTotal = body.total_seats
      if (body.seats === undefined) {
        rosterIncomplete = true
        break
      }
      const read = readableSeats(body.seats)
      unreadable ??= read.unreadable
      for (const seat of read.seats) {
        out.push({
          login: seat.assignee.login,
          org: orgLogin,
          lastActivityAt: seat.last_activity_at ?? null,
          createdAt: seat.created_at ?? null,
        })
      }
      if (body.seats.length < 100) {
        shortPageBreak = true
        break
      }
      if (page === 100) {
        pagesCapped = true
      }
    }
    if (unreadable && out.length === 0) throw unreadable
    if (unreadable || (reportedTotal !== undefined && out.length < reportedTotal)) rosterIncomplete = true
    return { seats: out, installed: true, pagesCapped, shortPageBreak, rosterIncomplete, reportedEmpty: reportedTotal === 0 && out.length === 0 }
  }

  async listOrgCopilotSeats(orgLogin: string): Promise<OrgSeatsPullDiagnostics['seats']> {
    return (await this.pullOrgSeats(orgLogin)).seats
  }

  async listOrgCopilotSeatsWithDiagnostics(orgLogin: string): Promise<OrgSeatsPullDiagnostics> {
    return this.pullOrgSeats(orgLogin)
  }

  // why(security): GET /users/{login} is self-asserted profile text: a display hint only, never an identity source.
  async getUserProfile(login: string): Promise<{ name: string | null; email: string | null } | null> {
    let headers: Record<string, string>
    if (this.appAuth) {
      const installationId = await this.appAuth.enterpriseInstallationId(this.enterpriseSlug)
      if (installationId == null) return null
      headers = this.appHeaders(await this.appAuth.installationToken(installationId))
    } else {
      headers = this.headers()
    }
    const res = await resilientFetch(
      `${githubApiBase()}/users/${encodeURIComponent(login)}`,
      { headers },
      this.fetchOpts,
    )
    if (!res.ok) return null
    const parsed = UserProfileSchema.safeParse(await res.json())
    if (!parsed.success) return null
    return { name: parsed.data.name ?? null, email: parsed.data.email ?? null }
  }

  async consumedLicenses(): Promise<ConsumedLicenseIdentity[]> {
    const app = this.requireApp()
    const installationId = await app.enterpriseInstallationId(this.enterpriseSlug)
    if (installationId == null) {
      this.fail('enterprises/{ent}/installation (no install)', 404)
    }
    const token = await app.installationToken(installationId)
    const out: ConsumedLicenseIdentity[] = []
    for (let page = 1; page <= 100; page++) {
      const res = await resilientFetch(
        `${githubApiBase()}/enterprises/${encodeURIComponent(this.enterpriseSlug)}/consumed-licenses?per_page=100&page=${page}`,
        { headers: this.appHeaders(token) },
        this.fetchOpts,
      )
      if (!res.ok) this.fail('enterprises/{ent}/consumed-licenses', res.status)
      const body = ConsumedLicensesPageSchema.parse(await res.json())
      for (const u of body.users) {
        const login = u.github_com_login
        const ssoEmail = u.github_com_saml_name_id
        if (login && ssoEmail) out.push({ login, ssoEmail })
      }
      if (body.users.length < 100) break
    }
    return out
  }
}
