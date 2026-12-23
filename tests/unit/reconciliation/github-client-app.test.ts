import { describe, it, expect, vi, beforeEach } from 'vitest'
import { generateKeyPairSync } from 'node:crypto'
import { resilientFetch } from '../../../server/utils/resilient-fetch'
import { GithubCopilotClient } from '../../../server/reconciliation/adapters/github-client'
import { GithubAppAuth } from '../../../server/reconciliation/adapters/github-app-auth'

vi.mock('../../../server/utils/resilient-fetch', () => ({
  resilientFetch: vi.fn(),
}))

const mockFetch = resilientFetch as unknown as ReturnType<typeof vi.fn>

const { privateKey } = generateKeyPairSync('rsa', {
  modulusLength: 2048,
  publicKeyEncoding: { type: 'spki', format: 'pem' },
  privateKeyEncoding: { type: 'pkcs1', format: 'pem' },
})
const base64Pem = Buffer.from(privateKey).toString('base64')
const APP_ID = '424242'
const ENT = 'acme-partner-demo'

function jsonRes(status: number, body: unknown): Response {
  return { ok: status >= 200 && status < 300, status, json: async () => body } as unknown as Response
}

function textRes(status: number, text: string): Response {
  return { ok: status >= 200 && status < 300, status, text: async () => text } as unknown as Response
}

interface Recorded {
  url: string
  headers: Record<string, string>
  method?: string
}
function installRouter(routes: { match: string; res: () => Response }[]): Recorded[] {
  const seen: Recorded[] = []
  mockFetch.mockImplementation(async (url: string, init?: RequestInit) => {
    seen.push({ url, headers: (init?.headers as Record<string, string>) ?? {}, method: init?.method })
    const r = routes.find((x) => url.includes(x.match))
    if (!r) throw new Error(`no canned route for ${url}`)
    return r.res()
  })
  return seen
}

const INSTALL_TOKEN = 'ghs_INSTALLATION_TOKEN_DO_NOT_LEAK'
const tokenRoute = {
  match: '/access_tokens',
  res: () => jsonRes(201, { token: INSTALL_TOKEN, expires_at: new Date(Date.now() + 3600_000).toISOString() }),
}

function client(): GithubCopilotClient {
  return GithubCopilotClient.withApp(ENT, new GithubAppAuth(APP_ID, base64Pem))
}

beforeEach(() => {
  mockFetch.mockReset()
})

describe('getUserDailyCredits (Enterprise Copilot metrics read)', () => {
  it('resolves the enterprise install, hits users-1-day with the pinned version, downloads the NDJSON, and maps login → ai_credits_used', async () => {
    const ndjson = [
      JSON.stringify({ user_login: 'octocat', user_id: 1, day: '2026-06-29', ai_credits_used: 562.57 }),
      JSON.stringify({ user_login: 'qkfang', day: '2026-06-29', ai_credits_used: 10 }),
      JSON.stringify({ user_login: 'nocredits', day: '2026-06-29' }),
      JSON.stringify({ user_id: 99, ai_credits_used: 5 }),
      '',
      '{ not valid json',
    ].join('\n')
    const seen = installRouter([
      { match: `/enterprises/${ENT}/installation`, res: () => jsonRes(200, { id: 77, suspended_at: null }) },
      tokenRoute,
      {
        match: `/enterprises/${ENT}/copilot/metrics/reports/users-1-day`,
        res: () => jsonRes(200, { download_links: ['https://blob.example/report.ndjson?sig=abc'], report_day: '2026-06-29' }),
      },
      { match: 'blob.example/report.ndjson', res: () => textRes(200, ndjson) },
    ])

    const rows = await client().getUserDailyCredits('2026-06-29')
    expect(rows).toEqual([
      { login: 'octocat', credits: 562.57, raw: expect.objectContaining({ user_login: 'octocat', ai_credits_used: 562.57 }) },
      { login: 'qkfang', credits: 10, raw: expect.objectContaining({ user_login: 'qkfang' }) },
      { login: 'nocredits', credits: Number.NaN, raw: expect.objectContaining({ user_login: 'nocredits' }) },
    ])

    const reportCall = seen.find((s) => s.url.includes('/metrics/reports/users-1-day'))!
    expect(reportCall.url).toContain(`/enterprises/${ENT}/copilot/metrics/reports/users-1-day`)
    expect(reportCall.url).toContain('day=2026-06-29')
    expect(reportCall.headers.Authorization).toBe(`Bearer ${INSTALL_TOKEN}`)
    expect(reportCall.headers['X-GitHub-Api-Version']).toBe('2026-03-10')

    const dlCall = seen.find((s) => s.url.includes('blob.example'))!
    expect(dlCall.headers.Authorization).toBeUndefined()
  })

  it('fails loud (502) when the App is not installed on the enterprise', async () => {
    installRouter([{ match: `/enterprises/${ENT}/installation`, res: () => jsonRes(404, {}) }])
    await expect(client().getUserDailyCredits('2026-06-29')).rejects.toMatchObject({ statusCode: 502 })
  })

  it('surfaces the GitHub error body on a non-OK report response', async () => {
    installRouter([
      { match: `/enterprises/${ENT}/installation`, res: () => jsonRes(200, { id: 77, suspended_at: null }) },
      tokenRoute,
      {
        match: `/enterprises/${ENT}/copilot/metrics/reports/users-1-day`,
        res: () => textRes(403, '{"message":"Resource not accessible by integration"}'),
      },
    ])
    await expect(client().getUserDailyCredits('2026-06-29')).rejects.toMatchObject({
      statusCode: 502,
      data: { detail: expect.stringContaining('Resource not accessible by integration') },
    })
  })

  it('carries the day forward (not a silent zero) when the report is not ready — no download_links', async () => {
    installRouter([
      { match: `/enterprises/${ENT}/installation`, res: () => jsonRes(200, { id: 77, suspended_at: null }) },
      tokenRoute,
      { match: `/enterprises/${ENT}/copilot/metrics/reports/users-1-day`, res: () => jsonRes(200, { download_links: [], report_day: '2026-06-29' }) },
    ])
    await expect(client().getUserDailyCredits('2026-06-29')).rejects.toMatchObject({
      statusCode: 502,
      data: { detail: expect.stringContaining('report not ready') },
    })
  })

  it('carries the day forward when report_day != the requested day (anti-mis-dating)', async () => {
    installRouter([
      { match: `/enterprises/${ENT}/installation`, res: () => jsonRes(200, { id: 77, suspended_at: null }) },
      tokenRoute,
      {
        match: `/enterprises/${ENT}/copilot/metrics/reports/users-1-day`,
        res: () => jsonRes(200, { download_links: ['https://blob.example/r.ndjson'], report_day: '2026-06-28' }),
      },
    ])
    await expect(client().getUserDailyCredits('2026-06-29')).rejects.toMatchObject({
      statusCode: 502,
      data: { detail: expect.stringContaining('report_day 2026-06-28') },
    })
  })

  it('refuses a non-HTTPS download link (defence in depth — never fetched)', async () => {
    const seen = installRouter([
      { match: `/enterprises/${ENT}/installation`, res: () => jsonRes(200, { id: 77, suspended_at: null }) },
      tokenRoute,
      {
        match: `/enterprises/${ENT}/copilot/metrics/reports/users-1-day`,
        res: () => jsonRes(200, { download_links: ['http://blob.example/r.ndjson'], report_day: '2026-06-29' }),
      },
    ])
    await expect(client().getUserDailyCredits('2026-06-29')).rejects.toMatchObject({
      statusCode: 502,
      data: { detail: expect.stringContaining('non-HTTPS') },
    })
    expect(seen.some((s) => s.url.includes('blob.example'))).toBe(false)
  })
})

describe('getUserDailyReport: which logins the report states whole (copilot-day-correction.md)', () => {
  const day = '2026-08-02'
  const routes = (ndjson: string) => [
    { match: `/enterprises/${ENT}/installation`, res: () => jsonRes(200, { id: 77, suspended_at: null }) },
    tokenRoute,
    {
      match: `/enterprises/${ENT}/copilot/metrics/reports/users-1-day`,
      res: () => jsonRes(200, { download_links: ['https://blob.example/w.ndjson'], report_day: day }),
    },
    { match: 'blob.example/w.ndjson', res: () => textRes(200, ndjson) },
  ]
  const rec = (over: Record<string, unknown>) => JSON.stringify({ user_login: 'a', day, ai_credits_used: 4, ...over })
  const lines = (...l: string[]) => l.join(String.fromCharCode(10))

  it('a report of named records for the day is complete, a 0-credit login included', async () => {
    installRouter(routes(lines(rec({}), rec({ user_login: 'b', ai_credits_used: 0 }))))
    const r = await client().getUserDailyReport(day)
    expect(r.complete).toBe(true)
    expect(r.rows.map((x) => [x.login, x.credits])).toEqual([['a', 4], ['b', 0]])
  })

  it('a line that is not JSON makes the whole day incomplete', async () => {
    installRouter(routes(lines(rec({}), '{ not json')))
    expect((await client().getUserDailyReport(day)).complete).toBe(false)
  })

  it('a record with no login makes the whole day incomplete', async () => {
    installRouter(routes(lines(rec({}), JSON.stringify({ day, ai_credits_used: 9 }))))
    expect((await client().getUserDailyReport(day)).complete).toBe(false)
  })

  it('a record whose login is only spaces makes the whole day incomplete, like a missing one', async () => {
    installRouter(routes(lines(rec({}), rec({ user_login: '   ' }))))
    expect((await client().getUserDailyReport(day)).complete).toBe(false)
  })

  it('a record dated another day makes the whole day incomplete', async () => {
    installRouter(routes(lines(rec({}), rec({ user_login: 'b', day: '2026-08-01' }))))
    expect((await client().getUserDailyReport(day)).complete).toBe(false)
  })

  it('a missing or negative ai_credits_used is unknown (NaN) for that login only', async () => {
    installRouter(routes(lines(rec({}), rec({ user_login: 'b', ai_credits_used: undefined }), rec({ user_login: 'c', ai_credits_used: -2 }))))
    const r = await client().getUserDailyReport(day)
    expect(r.complete).toBe(true)
    expect(r.rows.map((x) => [x.login, x.credits])).toEqual([['a', 4], ['b', Number.NaN], ['c', Number.NaN]])
  })
})

describe('the declared dimensions never cost a record its credits (#48)', () => {
  const day = '2026-08-01'
  const routes = (ndjson: string) => [
    { match: `/enterprises/${ENT}/installation`, res: () => jsonRes(200, { id: 77, suspended_at: null }) },
    tokenRoute,
    {
      match: `/enterprises/${ENT}/copilot/metrics/reports/users-1-day`,
      res: () => jsonRes(200, { download_links: ['https://blob.example/r.ndjson'], report_day: day }),
    },
    { match: 'blob.example/r.ndjson', res: () => textRes(200, ndjson) },
  ]

  it('parses the model dimension and the CLI token sums onto the record', async () => {
    installRouter(
      routes(
        JSON.stringify({
          user_login: 'octocat',
          day,
          ai_credits_used: 100,
          totals_by_model_feature: [
            { model: 'gpt-5', feature: 'chat', user_initiated_interaction_count: 7 },
            { model: 'gpt-5', feature: 'agent', user_initiated_interaction_count: 3 },
          ],
          totals_by_cli: { prompt_count: 4, token_usage: { prompt_tokens_sum: 900, output_tokens_sum: 100 } },
        }),
      ),
    )

    const [row] = await client().getUserDailyCredits(day)
    const raw = row!.raw as {
      totals_by_model_feature?: Array<{ model?: string | null; user_initiated_interaction_count?: number | null }>
      totals_by_cli?: { token_usage?: { prompt_tokens_sum?: number | null } | null }
    }
    expect(raw.totals_by_model_feature).toHaveLength(2)
    expect(raw.totals_by_model_feature![0]!.model).toBe('gpt-5')
    expect(raw.totals_by_model_feature![0]!.user_initiated_interaction_count).toBe(7)
    expect(raw.totals_by_cli!.token_usage!.prompt_tokens_sum).toBe(900)
    expect((row!.raw as { totals_by_cli: { prompt_count: number } }).totals_by_cli.prompt_count).toBe(4)
  })

  it('parses the Copilot App token sums as a surface distinct from the CLI', async () => {
    installRouter(
      routes(
        JSON.stringify({
          user_login: 'octocat',
          day,
          ai_credits_used: 100,
          totals_by_cli: { token_usage: { prompt_tokens_sum: 900, output_tokens_sum: 100 } },
          totals_by_copilot_app: {
            session_count: 1,
            token_usage: { prompt_tokens_sum: 40, output_tokens_sum: 60 },
          },
        }),
      ),
    )

    const [row] = await client().getUserDailyCredits(day)
    const raw = row!.raw as Record<string, { token_usage?: { prompt_tokens_sum?: number | null } }>
    expect(raw.totals_by_cli!.token_usage!.prompt_tokens_sum).toBe(900)
    expect(raw.totals_by_copilot_app!.token_usage!.prompt_tokens_sum).toBe(40)
  })

  it('keeps the credits AND normalises the subtree to absent when Copilot App arrives in the WRONG SHAPE', async () => {
    installRouter(
      routes(
        JSON.stringify({
          user_login: 'octocat',
          day,
          ai_credits_used: 100,
          totals_by_copilot_app: ['not', 'an', 'object'],
        }),
      ),
    )

    const rows = await client().getUserDailyCredits(day)
    expect(rows).toHaveLength(1)
    expect(rows[0]!.credits).toBe(100)
    expect((rows[0]!.raw as Record<string, unknown>).totals_by_copilot_app).toBeUndefined()
  })

  it('keeps the credits when a declared dimension arrives in the WRONG SHAPE', async () => {
    installRouter(
      routes(
        JSON.stringify({
          user_login: 'octocat',
          day,
          ai_credits_used: 562.57,
          totals_by_model_feature: 'not-an-array',
          totals_by_cli: [{ token_usage: 'also-wrong' }],
        }),
      ),
    )

    const rows = await client().getUserDailyCredits(day)
    expect(rows).toHaveLength(1)
    expect(rows[0]!.login).toBe('octocat')
    expect(rows[0]!.credits).toBe(562.57)
    expect((rows[0]!.raw as { totals_by_model_feature?: unknown }).totals_by_model_feature).toBeUndefined()
    expect((rows[0]!.raw as { totals_by_cli?: unknown }).totals_by_cli).toBeUndefined()
  })

  it('tolerates a record carrying neither dimension (the ordinary case — 153/200 have no CLI subtree)', async () => {
    installRouter(routes(JSON.stringify({ user_login: 'qkfang', day, ai_credits_used: 10 })))
    const rows = await client().getUserDailyCredits(day)
    expect(rows).toEqual([{ login: 'qkfang', credits: 10, raw: expect.objectContaining({ user_login: 'qkfang' }) }])
  })

  it('parses the W0b engagement fields onto the record (D7 — LOC sums, activity counts, language arrays)', async () => {
    installRouter(
      routes(
        JSON.stringify({
          user_login: 'octocat',
          day,
          ai_credits_used: 100,
          loc_added_sum: 120,
          loc_deleted_sum: 30,
          loc_suggested_to_add_sum: 200,
          loc_suggested_to_delete_sum: 40,
          code_generation_activity_count: 15,
          code_acceptance_activity_count: 9,
          user_initiated_interaction_count: 33,
          totals_by_language_model: [
            { language: 'typescript', model: 'gpt-5', user_initiated_interaction_count: 21 },
            { language: 'python', model: 'gpt-5' },
          ],
          totals_by_language_feature: [
            { language: 'typescript', feature: 'chat', user_initiated_interaction_count: 18 },
          ],
        }),
      ),
    )

    const [row] = await client().getUserDailyCredits(day)
    const raw = row!.raw as {
      loc_added_sum?: number | null
      loc_deleted_sum?: number | null
      loc_suggested_to_add_sum?: number | null
      loc_suggested_to_delete_sum?: number | null
      code_generation_activity_count?: number | null
      code_acceptance_activity_count?: number | null
      user_initiated_interaction_count?: number | null
      totals_by_language_model?: Array<{
        language?: string | null
        model?: string | null
        user_initiated_interaction_count?: number | null
      }>
      totals_by_language_feature?: Array<{
        language?: string | null
        feature?: string | null
        user_initiated_interaction_count?: number | null
      }>
    }
    expect(raw.loc_added_sum).toBe(120)
    expect(raw.loc_deleted_sum).toBe(30)
    expect(raw.loc_suggested_to_add_sum).toBe(200)
    expect(raw.loc_suggested_to_delete_sum).toBe(40)
    expect(raw.code_generation_activity_count).toBe(15)
    expect(raw.code_acceptance_activity_count).toBe(9)
    expect(raw.user_initiated_interaction_count).toBe(33)
    expect(raw.totals_by_language_model).toHaveLength(2)
    expect(raw.totals_by_language_model![0]!.language).toBe('typescript')
    expect(raw.totals_by_language_model![0]!.user_initiated_interaction_count).toBe(21)
    expect(raw.totals_by_language_model![1]!.user_initiated_interaction_count).toBeUndefined()
    expect(raw.totals_by_language_feature![0]!.user_initiated_interaction_count).toBe(18)
  })

  it('keeps the credits when the W0b engagement fields arrive in the WRONG SHAPE (the #48 catch discipline)', async () => {
    installRouter(
      routes(
        JSON.stringify({
          user_login: 'octocat',
          day,
          ai_credits_used: 77.5,
          loc_added_sum: 'not-a-number',
          loc_suggested_to_add_sum: { nested: true },
          code_generation_activity_count: 'nope',
          user_initiated_interaction_count: [1, 2],
          totals_by_language_model: 'not-an-array',
          totals_by_language_feature: { language: 'ts' },
        }),
      ),
    )

    const rows = await client().getUserDailyCredits(day)
    expect(rows).toHaveLength(1)
    expect(rows[0]!.credits).toBe(77.5)
    const raw = rows[0]!.raw as Record<string, unknown>
    expect(raw.loc_added_sum).toBeUndefined()
    expect(raw.loc_suggested_to_add_sum).toBeUndefined()
    expect(raw.code_generation_activity_count).toBeUndefined()
    expect(raw.user_initiated_interaction_count).toBeUndefined()
    expect(raw.totals_by_language_model).toBeUndefined()
    expect(raw.totals_by_language_feature).toBeUndefined()
  })
})

describe('rawUserDailyCreditsPage (wire-shape probe two-step read)', () => {
  const LINK_A = 'https://blob.example/report-a.ndjson?sig=SIGNED_A&exp=1'
  const LINK_B = 'https://blob.example/report-b.ndjson?sig=SIGNED_B&exp=1'
  const envelopeRoute = (body: unknown) => ({
    match: `/enterprises/${ENT}/copilot/metrics/reports/users-1-day`,
    res: () => textRes(200, JSON.stringify(body)),
  })
  const installRoutes = [
    { match: `/enterprises/${ENT}/installation`, res: () => jsonRes(200, { id: 77, suspended_at: null }) },
    tokenRoute,
  ]

  it('reads the envelope and ONE file unparsed, and states every bound it applied', async () => {
    const lines = [
      JSON.stringify({ user_login: 'a', day: '2026-06-29', ai_credits_used: 1, ai_adoption_phase: 'power' }),
      JSON.stringify({ user_login: 'b', day: '2026-06-29', ai_credits_used: 2 }),
      '',
      '{ not json',
      JSON.stringify({ user_login: 'd', day: '2026-06-29', ai_credits_used: 4 }),
    ].join('\n')
    const seen = installRouter([
      ...installRoutes,
      envelopeRoute({ download_links: [LINK_A, LINK_B], report_day: '2026-06-29' }),
      { match: 'report-a.ndjson', res: () => textRes(200, lines) },
      { match: 'report-b.ndjson', res: () => textRes(200, 'SECOND FILE SHOULD NEVER BE READ') },
    ])

    const raw = await client().rawUserDailyCreditsPage('2026-06-29', { lineLimit: 3 })

    expect(raw.envelope.ok).toBe(true)
    if (!raw.envelope.ok) return
    expect(raw.envelope.body).toMatchObject({ report_day: '2026-06-29' })
    expect(raw.path).toBe(`/enterprises/${ENT}/copilot/metrics/reports/users-1-day`)
    expect(raw.params).toEqual([['day', '2026-06-29']])

    const nd = raw.ndjson!
    expect(nd.linksAvailable).toBe(2)
    expect(nd.linksRead).toBe(1)
    expect(seen.some((s) => s.url.includes('report-b.ndjson'))).toBe(false)
    expect(nd.lineLimit).toBe(3)
    expect(nd.linesRead).toBe(3)
    expect(nd.linesCapped).toBe(true)
    expect(nd.linesUnparseable).toBe(1)
    expect(nd.error).toBeNull()
    expect(nd.records).toEqual([
      { user_login: 'a', day: '2026-06-29', ai_credits_used: 1, ai_adoption_phase: 'power' },
      { user_login: 'b', day: '2026-06-29', ai_credits_used: 2 },
    ])
  })

  it('reports an unbounded-looking read honestly when the file fits inside the cap', async () => {
    installRouter([
      ...installRoutes,
      envelopeRoute({ download_links: [LINK_A], report_day: '2026-06-29' }),
      { match: 'report-a.ndjson', res: () => textRes(200, JSON.stringify({ user_login: 'a' })) },
    ])
    const nd = (await client().rawUserDailyCreditsPage('2026-06-29', { lineLimit: 3 })).ndjson!
    expect(nd.linesRead).toBe(1)
    expect(nd.linesCapped).toBe(false)
  })

  it('never returns the signed link when the download fails, and does return the provider text', async () => {
    installRouter([
      ...installRoutes,
      envelopeRoute({ download_links: [LINK_A], report_day: '2026-06-29' }),
      {
        match: 'report-a.ndjson',
        res: () => textRes(403, `<Error><Code>AuthenticationFailed</Code><Resource>${LINK_A}</Resource></Error>`),
      },
    ])
    const raw = await client().rawUserDailyCreditsPage('2026-06-29', { lineLimit: 3 })
    const nd = raw.ndjson!
    expect(nd.error?.status).toBe(403)
    expect(nd.records).toEqual([])
    expect(nd.linksRead).toBe(0)
    expect(nd.error?.bodyText).toContain('AuthenticationFailed')
    expect(nd.error?.bodyText).not.toContain('SIGNED_A')
    const built = { path: raw.path, params: raw.params, ndjson: raw.ndjson }
    expect(JSON.stringify(built)).not.toContain('SIGNED_A')
  })

  it('never returns the signed link when the download throws before a response', async () => {
    installRouter([
      ...installRoutes,
      envelopeRoute({ download_links: [LINK_A], report_day: '2026-06-29' }),
      {
        match: 'report-a.ndjson',
        res: () => {
          throw new Error(`connect ECONNREFUSED for ${LINK_A}`)
        },
      },
    ])
    const raw = await client().rawUserDailyCreditsPage('2026-06-29', { lineLimit: 3 })
    expect(raw.ndjson?.error?.status).toBe(0)
    expect(raw.ndjson?.error?.bodyText).toContain('ECONNREFUSED')
    expect(raw.ndjson?.error?.bodyText).not.toContain('SIGNED_A')
    const built = { path: raw.path, params: raw.params, ndjson: raw.ndjson }
    expect(JSON.stringify(built)).not.toContain('SIGNED_A')
  })

  it('refuses a first link that is not an https string, and does not fetch it', async () => {
    const seen = installRouter([
      ...installRoutes,
      envelopeRoute({ download_links: ['http://blob.example/r.ndjson'], report_day: '2026-06-29' }),
    ])
    const nd = (await client().rawUserDailyCreditsPage('2026-06-29', { lineLimit: 3 })).ndjson!
    expect(nd.linksAvailable).toBe(1)
    expect(nd.linksRead).toBe(0)
    expect(nd.error?.status).toBe(0)
    expect(nd.error?.bodyText).toContain('not an https')
    expect(seen.some((s) => s.url.includes('blob.example'))).toBe(false)
  })

  it('reports an envelope with no links as a clean empty read, not an error', async () => {
    installRouter([...installRoutes, envelopeRoute({ report_day: '2026-06-29' })])
    const nd = (await client().rawUserDailyCreditsPage('2026-06-29', { lineLimit: 3 })).ndjson!
    expect(nd.linksAvailable).toBe(0)
    expect(nd.linksRead).toBe(0)
    expect(nd.records).toEqual([])
    expect(nd.error).toBeNull()
  })

  it('returns the provider error for a failed envelope with the installation token scrubbed', async () => {
    installRouter([
      ...installRoutes,
      {
        match: `/enterprises/${ENT}/copilot/metrics/reports/users-1-day`,
        res: () => textRes(403, `{"message":"Resource not accessible by integration","token":"${INSTALL_TOKEN}"}`),
      },
    ])
    const raw = await client().rawUserDailyCreditsPage('2026-06-29', { lineLimit: 3 })
    expect(raw.envelope.ok).toBe(false)
    if (raw.envelope.ok) return
    expect(raw.envelope.status).toBe(403)
    expect(raw.envelope.bodyText).toContain('Resource not accessible by integration')
    expect(raw.envelope.bodyText).not.toContain(INSTALL_TOKEN)
    expect(raw.ndjson).toBeNull()
  })

  it('is App-mode only, like every other method that mints an installation token', async () => {
    const pat = GithubCopilotClient.withPat(ENT, 'ghp_not_an_app_key')
    await expect(pat.rawUserDailyCreditsPage('2026-06-29', { lineLimit: 3 })).rejects.toMatchObject({
      statusCode: 500,
    })
  })
})

describe('consumedLicenses (Enterprise administration read)', () => {
  it('hits the enterprise consumed-licenses endpoint and maps login → saml name id', async () => {
    const seen = installRouter([
      { match: `/enterprises/${ENT}/installation`, res: () => jsonRes(200, { id: 77, suspended_at: null }) },
      tokenRoute,
      {
        match: `/enterprises/${ENT}/consumed-licenses`,
        res: () =>
          jsonRes(200, {
            users: [
              { github_com_login: 'octocat', github_com_saml_name_id: 'veli@example.com' },
              { github_com_login: 'no-sso', github_com_saml_name_id: null },
            ],
          }),
      },
    ])

    const ids = await client().consumedLicenses()
    expect(ids).toEqual([{ login: 'octocat', ssoEmail: 'veli@example.com' }])

    const dataCall = seen.find((s) => s.url.includes('/consumed-licenses'))!
    expect(dataCall.url).toContain(`/enterprises/${ENT}/consumed-licenses`)
    expect(dataCall.headers.Authorization).toBe(`Bearer ${INSTALL_TOKEN}`)
    expect(dataCall.headers['X-GitHub-Api-Version']).toBe('2026-03-10')
  })

  it('fails loud when the App is not installed on the enterprise (no identity bridge)', async () => {
    installRouter([{ match: `/enterprises/${ENT}/installation`, res: () => jsonRes(404, {}) }])
    await expect(client().consumedLicenses()).rejects.toMatchObject({ statusCode: 502 })
  })
})

describe('App-mode methods reject a PAT-mode client', () => {
  it('throws a 500 misconfig when called without an App credential', async () => {
    const patClient = GithubCopilotClient.withPat(ENT, 'ghp_classic_pat')
    await expect(patClient.consumedLicenses()).rejects.toMatchObject({ statusCode: 500 })
  })
  it('listOrgCopilotSeats also rejects a PAT-mode client (App-only)', async () => {
    const patClient = GithubCopilotClient.withPat(ENT, 'ghp_classic_pat')
    await expect(patClient.listOrgCopilotSeats('acme-org')).rejects.toMatchObject({ statusCode: 500 })
  })
})

describe('rawAiCreditUsagePage (diagnostics) refuses an App-mode client', () => {
  it('throws a 500 instead of issuing a call with no credential to scrub', async () => {
    const appClient = GithubCopilotClient.withApp(ENT, new GithubAppAuth(APP_ID, base64Pem))
    mockFetch.mockClear()
    await expect(
      appClient.rawAiCreditUsagePage('octocat', { year: 2026, month: 7, day: 30 }),
    ).rejects.toMatchObject({ statusCode: 500 })
    expect(mockFetch).not.toHaveBeenCalled()
  })

  it('a PAT-mode client is unaffected', async () => {
    const patClient = GithubCopilotClient.withPat(ENT, 'ghp_classic_pat_1234567890')
    mockFetch.mockImplementation(async () => textRes(200, JSON.stringify({ usageItems: [] })))
    const out = await patClient.rawAiCreditUsagePage('octocat', { year: 2026, month: 7, day: 30 })
    expect(out.page.ok).toBe(true)
  })
})

describe('withPat rejects a base64-encoded PEM (S9: never mint Authorization: Bearer <key>)', () => {
  it('throws when the supplied value round-trips through the App-key parser (base64 decodes AND parses as a private key)', () => {
    expect(() => GithubCopilotClient.withPat(ENT, base64Pem)).toThrow(/base64-encoded PEM/)
  })

  it('never includes the rejected value in the thrown message', () => {
    let thrown: unknown
    try {
      GithubCopilotClient.withPat(ENT, base64Pem)
    } catch (e) {
      thrown = e
    }
    expect(String(thrown)).not.toContain(base64Pem)
    expect(String(thrown)).not.toContain(privateKey)
  })

  it('a real PAT (not PEM-shaped) constructs normally', () => {
    expect(() => GithubCopilotClient.withPat(ENT, 'ghp_classic_pat_1234567890')).not.toThrow()
  })
})

const ORG = 'acme-org'

describe('listOrgCopilotSeats (App mode, per-org Copilot seats)', () => {
  it('resolves the ORG install, pages org copilot seats, returns {login, org} with the org token + pinned version', async () => {
    const seen = installRouter([
      { match: `/orgs/${ORG}/installation`, res: () => jsonRes(200, { id: 88, suspended_at: null }) },
      tokenRoute,
      {
        match: `/orgs/${ORG}/copilot/billing/seats`,
        res: () => jsonRes(200, { seats: [{ assignee: { login: 'octocat' } }, { assignee: { login: 'qkfang' } }] }),
      },
    ])

    const seats = await client().listOrgCopilotSeats(ORG)
    expect(seats).toEqual([
      { login: 'octocat', org: ORG, lastActivityAt: null, createdAt: null },
      { login: 'qkfang', org: ORG, lastActivityAt: null, createdAt: null },
    ])

    const seatsCall = seen.find((s) => s.url.includes('/copilot/billing/seats'))!
    expect(seatsCall.url).toContain(`/orgs/${ORG}/copilot/billing/seats`)
    expect(seatsCall.headers.Authorization).toBe(`Bearer ${INSTALL_TOKEN}`)
    expect(seatsCall.headers['X-GitHub-Api-Version']).toBe('2026-03-10')
  })

  it('skips cleanly (returns []) when the App is not installed on the org — no token minted, no seats call', async () => {
    const seen = installRouter([{ match: `/orgs/${ORG}/installation`, res: () => jsonRes(404, {}) }])
    const seats = await client().listOrgCopilotSeats(ORG)
    expect(seats).toEqual([])
    expect(seen.some((s) => s.url.includes('/access_tokens'))).toBe(false)
    expect(seen.some((s) => s.url.includes('/copilot/billing/seats'))).toBe(false)
  })

  it('fails loud (502) — never the token — on a non-OK seats response', async () => {
    installRouter([
      { match: `/orgs/${ORG}/installation`, res: () => jsonRes(200, { id: 88, suspended_at: null }) },
      tokenRoute,
      { match: `/orgs/${ORG}/copilot/billing/seats`, res: () => jsonRes(403, {}) },
    ])
    await expect(client().listOrgCopilotSeats(ORG)).rejects.toMatchObject({ statusCode: 502 })
  })
})

describe('listOrgCopilotSeatsWithDiagnostics (App mode — installed + pagination diagnostics)', () => {
  it('App-only: rejects a PAT-mode client, exactly like the array surface', async () => {
    const patClient = GithubCopilotClient.withPat(ENT, 'ghp_classic_pat')
    await expect(patClient.listOrgCopilotSeatsWithDiagnostics(ORG)).rejects.toMatchObject({ statusCode: 500 })
  })

  it('a seat without an assignee is left out, the others are kept and the roster counts as incomplete; a pull with no readable seat fails, a last page without one does not', async () => {
    const answer = (seats: unknown[]) =>
      installRouter([
        { match: `/orgs/${ORG}/installation`, res: () => jsonRes(200, { id: 88, suspended_at: null }) },
        tokenRoute,
        { match: `/orgs/${ORG}/copilot/billing/seats`, res: () => jsonRes(200, { seats }) },
      ])
    answer([{ assignee: { login: 'octocat' } }, { assignee: null }, { assignee: { login: 'qkfang' } }])
    const pull = await client().listOrgCopilotSeatsWithDiagnostics(ORG)
    expect(pull.seats.map((s) => s.login)).toEqual(['octocat', 'qkfang'])
    expect(pull.rosterIncomplete).toBe(true)
    answer([{ assignee: null }])
    await expect(client().listOrgCopilotSeatsWithDiagnostics(ORG)).rejects.toThrow()

    const full = Array.from({ length: 100 }, (_, i) => ({ assignee: { login: `dev-${i}` } }))
    let page = 0
    installRouter([
      { match: `/orgs/${ORG}/installation`, res: () => jsonRes(200, { id: 88, suspended_at: null }) },
      tokenRoute,
      { match: `/orgs/${ORG}/copilot/billing/seats`, res: () => jsonRes(200, { seats: ++page === 1 ? full : [{ assignee: null }] }) },
    ])
    const two = await client().listOrgCopilotSeatsWithDiagnostics(ORG)
    expect(two.seats).toHaveLength(100)
    expect(two.rosterIncomplete).toBe(true)
  })

  it.each(['app', 'token'] as const)('a full first page without one readable seat does not cost the pages after it theirs (%s)', async (mode) => {
    const noOne = Array.from({ length: 100 }, () => ({ assignee: null }))
    const pull = async (last: unknown[]) => {
      let page = 0
      const seats = { match: '/copilot/billing/seats', res: () => jsonRes(200, { seats: ++page === 1 ? noOne : last }) }
      installRouter([{ match: `/orgs/${ORG}/installation`, res: () => jsonRes(200, { id: 88, suspended_at: null }) }, tokenRoute, seats])
      return mode === 'app' ? client().listOrgCopilotSeatsWithDiagnostics(ORG) : GithubCopilotClient.withPat('ent', 'ghp_classic_pat').listSeatsWithDiagnostics()
    }
    const read = await pull([{ assignee: { login: 'qkfang' } }])
    expect(read.seats).toHaveLength(1)
    expect(read.rosterIncomplete).toBe(true)
    await expect(pull([{ assignee: null }])).rejects.toThrow()
  })

  it('installed org with seats → installed:true, shortPageBreak:true, pagesCapped:false', async () => {
    installRouter([
      { match: `/orgs/${ORG}/installation`, res: () => jsonRes(200, { id: 88, suspended_at: null }) },
      tokenRoute,
      { match: `/orgs/${ORG}/copilot/billing/seats`, res: () => jsonRes(200, { seats: [{ assignee: { login: 'octocat' } }] }) },
    ])
    expect(await client().listOrgCopilotSeatsWithDiagnostics(ORG)).toEqual({
      seats: [{ login: 'octocat', org: ORG, lastActivityAt: null, createdAt: null }],
      installed: true,
      pagesCapped: false,
      shortPageBreak: true,
      rosterIncomplete: false,
      reportedEmpty: false,
    })
  })

  it('DISTINGUISHES a not-installed org (installed:false) from an installed org with zero seats (installed:true)', async () => {
    installRouter([{ match: `/orgs/${ORG}/installation`, res: () => jsonRes(404, {}) }])
    const notInstalled = await client().listOrgCopilotSeatsWithDiagnostics(ORG)
    expect(notInstalled).toEqual({ seats: [], rosterIncomplete: false,
      installed: false, pagesCapped: false, shortPageBreak: false })

    installRouter([
      { match: `/orgs/${ORG}/installation`, res: () => jsonRes(200, { id: 88, suspended_at: null }) },
      tokenRoute,
      { match: `/orgs/${ORG}/copilot/billing/seats`, res: () => jsonRes(200, { seats: [] }) },
    ])
    const emptyButKnown = await client().listOrgCopilotSeatsWithDiagnostics(ORG)
    expect(emptyButKnown).toEqual({ seats: [], rosterIncomplete: false,
      installed: true, pagesCapped: false, shortPageBreak: true, reportedEmpty: false })

    expect(notInstalled.seats).toEqual(emptyButKnown.seats)
  })

  it('reportedEmpty is true only when GitHub itself states total_seats 0', async () => {
    installRouter([
      { match: `/orgs/${ORG}/installation`, res: () => jsonRes(200, { id: 88, suspended_at: null }) },
      tokenRoute,
      { match: `/orgs/${ORG}/copilot/billing/seats`, res: () => jsonRes(200, { total_seats: 0, seats: [] }) },
    ])
    expect((await client().listOrgCopilotSeatsWithDiagnostics(ORG)).reportedEmpty).toBe(true)
  })

  it('hits the 100-page hard cap when every page is full (pagesCapped:true, never an unbounded loop)', async () => {
    let seatPages = 0
    mockFetch.mockImplementation(async (url: string) => {
      if (url.endsWith('/installation')) return jsonRes(200, { id: 88, suspended_at: null })
      if (url.includes('/access_tokens')) return jsonRes(201, { token: INSTALL_TOKEN, expires_at: new Date(Date.now() + 3600_000).toISOString() })
      seatPages += 1
      return jsonRes(200, { seats: Array.from({ length: 100 }, (_, i) => ({ assignee: { login: `u-${seatPages}-${i}` } })) })
    })
    const out = await client().listOrgCopilotSeatsWithDiagnostics(ORG)
    expect(out.seats).toHaveLength(10_000)
    expect(out.pagesCapped).toBe(true)
    expect(out.shortPageBreak).toBe(false)
    expect(seatPages).toBe(100)
  })

  it('fails loud (502) on a non-OK seats response — never a silent empty-with-installed:true', async () => {
    installRouter([
      { match: `/orgs/${ORG}/installation`, res: () => jsonRes(200, { id: 88, suspended_at: null }) },
      tokenRoute,
      { match: `/orgs/${ORG}/copilot/billing/seats`, res: () => jsonRes(403, {}) },
    ])
    await expect(client().listOrgCopilotSeatsWithDiagnostics(ORG)).rejects.toMatchObject({ statusCode: 502 })
  })
})

describe('listInstallableOrganizations (Workstream D — bounded census pagination)', () => {
  it('App-only: rejects a PAT-mode client', async () => {
    const patClient = GithubCopilotClient.withPat(ENT, 'ghp_classic_pat')
    await expect(patClient.listInstallableOrganizations()).rejects.toMatchObject({ statusCode: 500 })
  })

  it('resolves the ENTERPRISE install, paginates, returns organizations + shortPageBreak on a short final page', async () => {
    const seen = installRouter([
      { match: `/enterprises/${ENT}/installation`, res: () => jsonRes(200, { id: 5, suspended_at: null }) },
      tokenRoute,
      {
        match: '/apps/installable_organizations',
        res: () =>
          jsonRes(200, [
            { id: 1, login: 'acme-eng' },
            { id: 2, login: 'acme-design' },
          ]),
      },
    ])
    const result = await client().listInstallableOrganizations()
    expect(result).toEqual({
      organizations: [
        { id: 1, login: 'acme-eng' },
        { id: 2, login: 'acme-design' },
      ],
      pagesCapped: false,
      shortPageBreak: true,
    })
    const censusCall = seen.find((s) => s.url.includes('/apps/installable_organizations'))!
    expect(censusCall.url).toContain(`/enterprises/${ENT}/apps/installable_organizations`)
    expect(censusCall.url).toContain('per_page=100')
    expect(censusCall.headers.Authorization).toBe(['Bearer', INSTALL_TOKEN].join(' '))
  })

  it('follows multiple full pages before a short final page (normal multi-page pull)', async () => {
    installRouter([
      { match: `/enterprises/${ENT}/installation`, res: () => jsonRes(200, { id: 5, suspended_at: null }) },
      tokenRoute,
    ])
    let call = 0
    mockFetch.mockImplementation(async (url: string) => {
      if (url.includes('/enterprises') && url.endsWith('/installation')) return jsonRes(200, { id: 5, suspended_at: null })
      if (url.includes('/access_tokens')) return jsonRes(201, { token: INSTALL_TOKEN, expires_at: new Date(Date.now() + 3600_000).toISOString() })
      call += 1
      const page = Number(/[?&]page=(\d+)/.exec(url)?.[1] ?? '1')
      if (page < 3) {
        return jsonRes(200, Array.from({ length: 100 }, (_, i) => ({ id: (page - 1) * 100 + i, login: `org-${page}-${i}` })))
      }
      return jsonRes(200, [{ id: 9999, login: 'org-last' }])
    })
    const result = await client().listInstallableOrganizations()
    expect(result.organizations).toHaveLength(201)
    expect(result.pagesCapped).toBe(false)
    expect(result.shortPageBreak).toBe(true)
    expect(call).toBe(3)
  })

  it('hits the 100-page hard cap when every page is full (pagesCapped: true, never an unbounded loop)', async () => {
    installRouter([
      { match: `/enterprises/${ENT}/installation`, res: () => jsonRes(200, { id: 5, suspended_at: null }) },
      tokenRoute,
    ])
    let calls = 0
    mockFetch.mockImplementation(async (url: string) => {
      if (url.includes('/enterprises') && url.endsWith('/installation')) return jsonRes(200, { id: 5, suspended_at: null })
      if (url.includes('/access_tokens')) return jsonRes(201, { token: INSTALL_TOKEN, expires_at: new Date(Date.now() + 3600_000).toISOString() })
      calls += 1
      return jsonRes(200, Array.from({ length: 100 }, (_, i) => ({ id: i, login: `org-${calls}-${i}` })))
    })
    const result = await client().listInstallableOrganizations()
    expect(result.organizations).toHaveLength(10_000)
    expect(result.pagesCapped).toBe(true)
    expect(result.shortPageBreak).toBe(false)
    expect(calls).toBe(100)
  })

  it('skips cleanly with a 404 fail — App not installed on the enterprise (no install, no census call)', async () => {
    const seen = installRouter([{ match: `/enterprises/${ENT}/installation`, res: () => jsonRes(404, {}) }])
    await expect(client().listInstallableOrganizations()).rejects.toMatchObject({ statusCode: 502 })
    expect(seen.some((s) => s.url.includes('/apps/installable_organizations'))).toBe(false)
  })

  it('fails loud (502) on a non-OK census response (e.g. 403 — the capability-denial shape callers classify)', async () => {
    installRouter([
      { match: `/enterprises/${ENT}/installation`, res: () => jsonRes(200, { id: 5, suspended_at: null }) },
      tokenRoute,
      { match: '/apps/installable_organizations', res: () => jsonRes(403, {}) },
    ])
    await expect(client().listInstallableOrganizations()).rejects.toMatchObject({ statusCode: 502 })
  })

  it('never leaks the installation token in the thrown error', async () => {
    installRouter([
      { match: `/enterprises/${ENT}/installation`, res: () => jsonRes(200, { id: 5, suspended_at: null }) },
      tokenRoute,
      { match: '/apps/installable_organizations', res: () => jsonRes(500, {}) },
    ])
    let thrown: unknown
    try {
      await client().listInstallableOrganizations()
    } catch (e) {
      thrown = e
    }
    expect(JSON.stringify(thrown)).not.toContain(INSTALL_TOKEN)
  })
})

describe('listSamlIdentities (App mode, per-org externalIdentities via the org token)', () => {
  it('resolves the ORG install and reads externalIdentities with the org token (login → sso email)', async () => {
    const seen = installRouter([
      { match: `/orgs/${ORG}/installation`, res: () => jsonRes(200, { id: 88, suspended_at: null }) },
      tokenRoute,
      {
        match: '/graphql',
        res: () =>
          jsonRes(200, {
            data: {
              organization: {
                samlIdentityProvider: {
                  externalIdentities: {
                    pageInfo: { hasNextPage: false, endCursor: null },
                    nodes: [
                      { samlIdentity: { nameId: 'veli@example.com' }, user: { login: 'octocat' } },
                      { samlIdentity: { nameId: null }, user: { login: 'no-sso' } },
                    ],
                  },
                },
              },
            },
          }),
      },
    ])

    const ids = await client().listSamlIdentities(ORG)
    expect(ids).toEqual([{ login: 'octocat', ssoEmail: 'veli@example.com' }])

    const gql = seen.find((s) => s.url.includes('/graphql'))!
    expect(gql.headers.Authorization).toBe(`Bearer ${INSTALL_TOKEN}`)
    expect(gql.headers['X-GitHub-Api-Version']).toBe('2026-03-10')
    expect(gql.headers['Content-Type']).toBe('application/json')
  })

  it('skips cleanly (returns []) when the App is not installed on the org — no GraphQL / token call', async () => {
    const seen = installRouter([{ match: `/orgs/${ORG}/installation`, res: () => jsonRes(404, {}) }])
    const ids = await client().listSamlIdentities(ORG)
    expect(ids).toEqual([])
    expect(seen.some((s) => s.url.includes('/graphql'))).toBe(false)
    expect(seen.some((s) => s.url.includes('/access_tokens'))).toBe(false)
  })

  it('throws (degrades to carry-forward) on a GraphQL permission error (FORBIDDEN)', async () => {
    installRouter([
      { match: `/orgs/${ORG}/installation`, res: () => jsonRes(200, { id: 88, suspended_at: null }) },
      tokenRoute,
      { match: '/graphql', res: () => jsonRes(200, { errors: [{ type: 'FORBIDDEN', message: 'x' }] }) },
    ])
    await expect(client().listSamlIdentities(ORG)).rejects.toMatchObject({ statusCode: 502 })
  })
})

describe('pullSeats roster-integrity diagnostics', () => {
  const PAT = 'ghp-test'
  const seatsOf = (n: number, from = 0) =>
    Array.from({ length: n }, (_, i) => ({ assignee: { login: `u${from + i}` }, organization: { login: 'acme' } }))

  it('a 200 page with NO `seats` key sets rosterIncomplete', async () => {
    mockFetch.mockResolvedValue(jsonRes(200, { total_seats: 5 }))
    const diag = await GithubCopilotClient.withPat('ent', PAT).listSeatsWithDiagnostics()
    expect(diag.rosterIncomplete).toBe(true)
    expect(diag.seats).toHaveLength(0)
  })

  it('a full page followed by a keyless page sets rosterIncomplete and keeps what it read', async () => {
    mockFetch
      .mockResolvedValueOnce(jsonRes(200, { seats: seatsOf(100) }))
      .mockResolvedValueOnce(jsonRes(200, {}))
    const diag = await GithubCopilotClient.withPat('ent', PAT).listSeatsWithDiagnostics()
    expect(diag.rosterIncomplete).toBe(true)
    expect(diag.seats).toHaveLength(100)
  })

  it('total_seats greater than the seats collected sets rosterIncomplete', async () => {
    mockFetch.mockResolvedValue(jsonRes(200, { total_seats: 50, seats: seatsOf(3) }))
    const diag = await GithubCopilotClient.withPat('ent', PAT).listSeatsWithDiagnostics()
    expect(diag.rosterIncomplete).toBe(true)
  })

  it('a COMPLETE small roster is not flagged — shortPageBreak alone is not evidence', async () => {
    mockFetch.mockResolvedValue(jsonRes(200, { total_seats: 3, seats: seatsOf(3) }))
    const diag = await GithubCopilotClient.withPat('ent', PAT).listSeatsWithDiagnostics()
    expect(diag).toMatchObject({ rosterIncomplete: false, shortPageBreak: true })
    expect(diag.seats).toHaveLength(3)
  })

  it('a roster with no total_seats reported and a normal short page is not flagged', async () => {
    mockFetch.mockResolvedValue(jsonRes(200, { seats: seatsOf(7) }))
    const diag = await GithubCopilotClient.withPat('ent', PAT).listSeatsWithDiagnostics()
    expect(diag.rosterIncomplete).toBe(false)
  })
})
