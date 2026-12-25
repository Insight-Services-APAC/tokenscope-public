import { z } from 'zod'
import { resilientFetch } from '../../utils/resilient-fetch'
import { githubApiBase } from '../../reconciliation/adapters/github-api-base'
import { GithubProblem, IssueLost, OutOfTime } from './problem'
import { LABEL_COLOURS, hasMarker } from './text'

const CALL_TIMEOUT_MS = 10_000
const PAGE = 100
const SEARCH_PAGES = 10
const KEEP_SHARE = 0.2
const DEFAULT_WAIT_MS = 15 * 60_000

const Actor = z.object({ login: z.string(), type: z.string() })
const Issue = z.object({
  number: z.number().int(),
  body: z.string().nullish(),
  state: z.enum(['open', 'closed']),
  state_reason: z.string().nullish(),
  created_at: z.string(),
  updated_at: z.string(),
  pull_request: z.unknown().optional(),
})
export type GithubIssue = z.infer<typeof Issue>
const Comment = z.object({
  id: z.number().int(),
  body: z.string().nullish(),
  issue_url: z.string(),
  updated_at: z.string(),
  user: Actor.nullable(),
  performed_via_github_app: z.unknown().optional(),
})
export type GithubComment = z.infer<typeof Comment>
const Access = z.object({ permission: z.string() })
const IssueEvent = z.object({ event: z.string(), actor: z.object({ login: z.string() }).nullish() })
const Repository = z.object({ private: z.boolean(), visibility: z.string().optional(), has_issues: z.boolean(), archived: z.boolean() })
export type GithubRepository = z.infer<typeof Repository>

export const quickFetch = (url: string, init?: RequestInit): Promise<Response> =>
  // why(invariant): never repeated here: a POST that was cut off may have been done, and only the marker says so. A redirect is an answer, not followed, or a POST would turn into a GET.
  resilientFetch(url, { ...init, redirect: 'manual' }, { retries: 0, timeoutMs: CALL_TIMEOUT_MS })

export class FeedbackGithub {
  private pausedUntil: Date | null = null
  private readonly access = new Map<string, boolean>()

  constructor(
    readonly target: { repository: string; app_id: string },
    private readonly path: string,
    private readonly token: string,
    readonly deadlineMs: number,
  ) {}

  private async call(method: string, path: string, body?: unknown): Promise<Response> {
    if (this.pausedUntil) throw new GithubProblem('rate-limited', this.pausedUntil)
    if (Date.now() >= this.deadlineMs) throw new OutOfTime()
    let res: Response
    try {
      res = await quickFetch(`${githubApiBase()}/repos/${this.path}${path}`, {
        method,
        headers: {
          Authorization: `Bearer ${this.token}`,
          Accept: 'application/vnd.github+json',
          'X-GitHub-Api-Version': '2026-03-10',
          'User-Agent': 'tokenscope-feedback',
          ...(body === undefined ? {} : { 'content-type': 'application/json' }),
        },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      })
    } catch {
      throw new GithubProblem('unreachable')
    }
    const wait = this.waitFrom(res)
    if (res.status === 429 || (res.status === 403 && (wait || (await this.saysRateLimit(res))))) {
      throw new GithubProblem('rate-limited', wait ?? new Date(Date.now() + DEFAULT_WAIT_MS))
    }
    // why(provider): the limit is shared by everything the App does, so TokenScope stops while a fifth of it is left.
    this.pausedUntil = wait
    if (res.status === 401) throw new GithubProblem('key-refused')
    if (res.status === 403) throw new GithubProblem('no-permission')
    if (res.status >= 500) throw new GithubProblem('unreachable')
    return res
  }

  private waitFrom(res: Response): Date | null {
    const after = Number(res.headers.get('retry-after') ?? NaN)
    if (Number.isFinite(after)) return new Date(Date.now() + after * 1000)
    const left = Number(res.headers.get('x-ratelimit-remaining') ?? NaN)
    const limit = Number(res.headers.get('x-ratelimit-limit') ?? NaN)
    const reset = Number(res.headers.get('x-ratelimit-reset') ?? NaN)
    return left < limit * KEEP_SHARE && Number.isFinite(reset) ? new Date(reset * 1000) : null
  }

  private async saysRateLimit(res: Response): Promise<boolean> {
    const said = await res.clone().text().catch(() => '') // absent-ok: an answer that cannot be read is not a rate limit, and stays a refusal
    return /rate limit/i.test(said)
  }

  private async read<T>(res: Response, schema: z.ZodType<T>): Promise<T> {
    if (!res.ok) throw new GithubProblem('unreachable')
    const parsed = schema.safeParse(await res.json().catch(() => null)) // absent-ok: null fails the schema on the next line
    if (!parsed.success) throw new GithubProblem('unreachable')
    return parsed.data
  }

  private onIssue(res: Response): Response {
    if (res.status === 404 || res.status === 410) throw new IssueLost('gone')
    if (res.status >= 300 && res.status < 400) throw new IssueLost('moved')
    if (res.status === 422) throw new GithubProblem('item-refused')
    return res
  }

  // why(security): asked anew right before each write that carries text, because the repository may have become public since the last one. Anything GitHub does not call private is refused; internal repositories say private too.
  async takesFeedback(): Promise<void> {
    const repo = await this.repository()
    if (!repo.private || repo.visibility === 'public') throw new GithubProblem('public')
    if (!repo.has_issues || repo.archived) throw new GithubProblem('no-issues')
  }

  private async repository(): Promise<GithubRepository> {
    const res = await this.call('GET', '')
    if (res.status === 404) throw new GithubProblem('not-installed')
    if (res.status >= 300 && res.status < 400) throw new GithubProblem('repository-moved')
    return this.read(res, Repository)
  }

  async ensureLabel(name: string): Promise<void> {
    if ((await this.call('GET', `/labels/${encodeURIComponent(name)}`)).status !== 404) return
    const res = await this.call('POST', '/labels', { name, color: LABEL_COLOURS[name] ?? 'ededed' })
    if (!res.ok && res.status !== 422) throw new GithubProblem('unreachable')
  }

  async createIssue(issue: { title: string; body: string; labels: string[] }): Promise<GithubIssue> {
    await this.takesFeedback()
    const res = await this.call('POST', '/issues', issue)
    if (res.status === 404 || res.status === 410) throw new GithubProblem('no-issues')
    if (res.status >= 300 && res.status < 400) throw new GithubProblem('repository-moved')
    if (res.status === 422) throw new GithubProblem('item-refused')
    return this.read(res, Issue)
  }

  private ask(path: string, query: Record<string, string>, page: number): Promise<Response> {
    return this.call('GET', `${path}?${new URLSearchParams({ ...query, per_page: String(PAGE), page: String(page) })}`)
  }

  private async list<T>(path: string, query: Record<string, string>, page: number, schema: z.ZodType<T>): Promise<T[]> {
    const res = await this.ask(path, query, page)
    if (res.status === 404 || res.status === 410) throw new GithubProblem('no-issues')
    if (res.status >= 300 && res.status < 400) throw new GithubProblem('repository-moved')
    return this.read(res, z.array(schema))
  }

  // why(invariant): the label is not asked for, because somebody may have taken it off; a search that does not reach the end must not say "none".
  async findIssue(marker: string, since: Date): Promise<GithubIssue | null> {
    for (let page = 1; page <= SEARCH_PAGES; page++) {
      const rows = await this.list('/issues', { state: 'all', sort: 'created', direction: 'desc', since: since.toISOString() }, page, Issue)
      const found = rows.find((i) => hasMarker(i.body, marker))
      if (found) return found
      if (rows.length < PAGE || Date.parse(rows.at(-1)!.created_at) < since.getTime()) return null
    }
    throw new GithubProblem('unreachable')
  }

  async findComment(number: number, marker: string, since: Date): Promise<GithubComment | null> {
    for (let page = 1; page <= SEARCH_PAGES; page++) {
      const rows = await this.read(this.onIssue(await this.ask(`/issues/${number}/comments`, { since: since.toISOString() }, page)), z.array(Comment))
      const found = rows.find((c) => hasMarker(c.body, marker))
      if (found || rows.length < PAGE) return found ?? null
    }
    throw new GithubProblem('unreachable')
  }

  async comment(number: number, body: string): Promise<GithubComment> {
    await this.takesFeedback()
    return this.read(this.onIssue(await this.call('POST', `/issues/${number}/comments`, { body })), Comment)
  }

  async reopen(number: number): Promise<GithubIssue> {
    return this.read(this.onIssue(await this.call('PATCH', `/issues/${number}`, { state: 'open' })), Issue)
  }

  async issue(number: number): Promise<GithubIssue> {
    return this.read(this.onIssue(await this.call('GET', `/issues/${number}`)), Issue)
  }

  // why(provider): the comment's own author_association calls a private member of the organisation a stranger, so GitHub is asked for the person's access. Only a clear "no" is no; anything else throws.
  async hasAccess(login: string): Promise<boolean> {
    const known = this.access.get(login)
    if (known !== undefined) return known
    const res = await this.call('GET', `/collaborators/${encodeURIComponent(login)}/permission`)
    const has = res.status !== 404 && (await this.read(res, Access)).permission !== 'none'
    this.access.set(login, has)
    return has
  }

  async whoSetState(number: number): Promise<string | null> {
    const at = async (page: number) => this.onIssue(await this.ask(`/issues/${number}/events`, {}, page))
    const first = await at(1)
    const last = Number(/[?&]page=(\d+)[^>]*>;\s*rel="last"/.exec(first.headers.get('link') ?? '')?.[1] ?? 1)
    const events = await this.read(last > 1 ? await at(last) : first, z.array(IssueEvent))
    return events.findLast((e) => e.event === 'closed' || e.event === 'reopened')?.actor?.login ?? null
  }

  issuesSince = (since: Date, page: number): Promise<GithubIssue[]> =>
    this.list('/issues', { state: 'all', sort: 'updated', direction: 'asc', since: since.toISOString() }, page, Issue)

  commentsSince = (since: Date, page: number): Promise<GithubComment[]> =>
    this.list('/issues/comments', { sort: 'updated', direction: 'asc', since: since.toISOString() }, page, Comment)

  readonly pageSize = PAGE
}
