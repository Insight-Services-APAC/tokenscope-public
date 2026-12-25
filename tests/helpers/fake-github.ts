import { generateKeyPairSync } from 'node:crypto'

export interface FakeIssue {
  number: number
  title: string
  body: string
  labels: string[]
  state: 'open' | 'closed'
  state_reason: string | null
  created_at: string
  updated_at: string
  events: { event: string; actor: { login: string } }[]
  lost?: 404 | 410 | 301
}
export interface FakeComment {
  id: number
  issue: number
  body: string
  author_association: string
  user: { login: string; type: string }
  performed_via_github_app: unknown
  created_at: string
  updated_at: string
}

export const FAKE_APP_ID = '424242'
export const FAKE_APP_LOGIN = 'tokenscope-feedback[bot]'
export const FAKE_APP_PEM = generateKeyPairSync('rsa', { modulusLength: 2048 }).privateKey.export({ type: 'pkcs1', format: 'pem' }).toString()

const seconds = (ms: number) => new Date(Math.floor(ms / 1000) * 1000).toISOString().replace('.000Z', 'Z')

export class FakeGithub {
  calls: { method: string; path: string; body: Record<string, unknown> | null }[] = []
  issues: FakeIssue[] = []
  comments: FakeComment[] = []
  labels = new Set<string>()
  people = new Map([['dana-dev', 'write']])
  repo: Record<string, unknown> = { private: true, visibility: 'internal', has_issues: true, archived: false }
  installation: Record<string, unknown> | null = { id: 7, app_id: Number(FAKE_APP_ID), permissions: { issues: 'write', contents: 'read', metadata: 'read' }, suspended_at: null }
  limit = { remaining: 4900, limit: 5000, reset: 0 }
  before: ((method: string, path: string) => Response | Promise<Response> | null) | null = null
  after: ((method: string, path: string) => Response | Promise<Response | null> | null) | null = null
  private at = Date.now() - 60_000
  private ids = 9_000

  constructor(readonly repository = 'Example-Org/tokenscope-feedback') {}

  tick(): string {
    this.at = Math.max(this.at + 1000, 0)
    return seconds(this.at)
  }

  json(status: number, body: unknown, headers: Record<string, string> = {}): Response {
    return new Response(JSON.stringify(body), {
      status,
      headers: {
        'content-type': 'application/json',
        'x-ratelimit-remaining': String(this.limit.remaining),
        'x-ratelimit-limit': String(this.limit.limit),
        'x-ratelimit-reset': String(this.limit.reset),
        ...headers,
      },
    })
  }

  fetch = async (input: string | URL | Request, init: RequestInit = {}): Promise<Response> => {
    const url = new URL(String(input))
    if (url.origin !== 'https://api.github.com') throw new Error(`the test reached ${url.origin}`)
    const method = init.method ?? 'GET'
    const path = url.pathname
    const body = init.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : null
    this.calls.push({ method, path, body })
    const early = await this.before?.(method, path)
    if (early) return early
    const res = this.answer(method, path, url.searchParams, body)
    return (await this.after?.(method, path)) ?? res
  }

  private answer(method: string, path: string, q: URLSearchParams, body: Record<string, unknown> | null): Response {
    if (/^\/app\/installations\/\d+\/access_tokens$/.test(path)) {
      return this.json(201, { token: 'ghs_fake_token', expires_at: new Date(Date.now() + 3_600_000).toISOString() })
    }
    const base = `/repos/${this.repository}`
    if (!path.startsWith(base)) return this.json(404, {})
    const rest = path.slice(base.length)
    if (rest === '/installation') return this.installation ? this.json(200, this.installation) : this.json(404, {})
    if (rest === '') return this.json(200, this.repo)
    const person = /^\/collaborators\/(.+)\/permission$/.exec(rest)
    if (person) {
      const permission = this.people.get(decodeURIComponent(person[1]!))
      return permission === undefined ? this.json(404, {}) : this.json(200, { permission, role_name: permission })
    }
    const label = /^\/labels\/(.+)$/.exec(rest)
    if (label) return this.json(this.labels.has(decodeURIComponent(label[1]!)) ? 200 : 404, {})
    if (rest === '/labels') {
      this.labels.add(String(body!.name))
      return this.json(201, {})
    }
    if (rest === '/issues' && method === 'POST') {
      const now = this.tick()
      const issue: FakeIssue = {
        number: this.issues.length + 1,
        title: String(body!.title),
        body: String(body!.body),
        labels: body!.labels as string[],
        state: 'open',
        state_reason: null,
        created_at: now,
        updated_at: now,
        events: [],
      }
      this.issues.push(issue)
      return this.json(201, issue)
    }
    if (rest === '/issues') {
      const key = q.get('sort') === 'created' ? 'created_at' : 'updated_at'
      return this.page(this.issues.filter((i) => !i.lost), q, key)
    }
    if (rest === '/issues/comments') return this.page(this.comments.map((c) => this.shown(c)), q, 'updated_at')
    const one = /^\/issues\/(\d+)(\/comments|\/events)?$/.exec(rest)
    const issue = one && this.issues.find((i) => i.number === Number(one[1]))
    if (!one || !issue) return this.json(404, {})
    if (issue.lost) return this.json(issue.lost, {})
    if (one[2] === '/events') return this.json(200, issue.events)
    if (one[2] === '/comments') {
      if (method === 'POST') return this.json(201, this.shown(this.comment(issue.number, String(body!.body), { app: true })))
      return this.page(this.comments.filter((c) => c.issue === issue.number).map((c) => this.shown(c)), q, 'updated_at')
    }
    if (method === 'PATCH' && issue.state === 'closed') this.set(issue.number, 'open', FAKE_APP_LOGIN)
    return this.json(200, issue)
  }

  private shown = (c: FakeComment) => ({ ...c, issue_url: `https://api.github.com/repos/${this.repository}/issues/${c.issue}` })

  private page<T extends { updated_at: string; created_at: string }>(rows: T[], q: URLSearchParams, key: 'created_at' | 'updated_at'): Response {
    const since = q.get('since')
    const kept = rows.filter((r) => !since || Date.parse(r.updated_at) >= Math.floor(Date.parse(since) / 1000) * 1000)
    kept.sort((a, b) => a[key].localeCompare(b[key]) * (q.get('direction') === 'desc' ? -1 : 1))
    const size = Number(q.get('per_page') ?? 30)
    const from = (Number(q.get('page') ?? 1) - 1) * size
    return this.json(200, kept.slice(from, from + size))
  }

  comment(issue: number, body: string, by: { login?: string; access?: string; type?: string; app?: boolean; via?: unknown } = {}): FakeComment {
    const now = this.tick()
    const c: FakeComment = {
      id: ++this.ids,
      issue,
      body,
      author_association: by.access ?? (by.app ? 'NONE' : 'MEMBER'),
      user: { login: by.login ?? (by.app ? FAKE_APP_LOGIN : 'dana-dev'), type: by.type ?? (by.app ? 'Bot' : 'User') },
      performed_via_github_app: by.via ?? null,
      created_at: now,
      updated_at: now,
    }
    this.comments.push(c)
    this.issues.find((i) => i.number === issue)!.updated_at = now
    return c
  }

  set(number: number, state: 'open' | 'closed', login = 'dana-dev', reason: string | null = null): void {
    const issue = this.issues.find((i) => i.number === number)!
    issue.state = state
    issue.state_reason = state === 'open' ? 'reopened' : (reason ?? 'completed')
    issue.updated_at = this.tick()
    issue.events.push({ event: state === 'open' ? 'reopened' : 'closed', actor: { login } })
  }

  made = (what: 'issues' | 'comments') =>
    this.calls.filter((c) => c.method === 'POST' && (what === 'issues' ? c.path.endsWith('/issues') : c.path.endsWith('/comments')))
}
