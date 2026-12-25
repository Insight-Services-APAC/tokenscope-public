// @vitest-environment node
import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach, vi } from 'vitest'
import { sql } from 'drizzle-orm'
import { consola } from 'consola'
import { startTestDb, stopTestDb, type TestDb } from '../helpers/db'
import { routeEvent } from '../helpers/route-event'
import { FAKE_APP_ID, FAKE_APP_PEM, FakeGithub } from '../../helpers/fake-github'
import * as schema from '../../../drizzle/schema'
import type { Session } from '../../../server/utils/auth'
import { connect, forgetConnection } from '../../../server/feedback/github/connection'
import { runFeedbackGithub } from '../../../server/feedback/github/run'
import { sendOne } from '../../../server/feedback/github/send'
import { resolveServerClock } from '../../../shared/reports/clock'
import { issueMarker } from '../../../server/feedback/github/text'
import { getWorker } from '../../../server/workers/registry'
import type { AdminFeedbackDetail, AdminFeedbackList, FeedbackSettings, MyFeedback, MyFeedbackList } from '../../../shared/schemas/feedback'
import mineGet from '../../../server/api/v1/me/feedback/index.get'
import send from '../../../server/api/v1/me/feedback/index.post'
import mineDelete from '../../../server/api/v1/me/feedback/[id].delete'
import writeBack from '../../../server/api/v1/me/feedback/[id]/messages.post'
import adminList from '../../../server/api/v1/admin/feedback/index.get'
import adminGet from '../../../server/api/v1/admin/feedback/[id].get'
import adminPatch from '../../../server/api/v1/admin/feedback/[id].patch'
import adminIssue from '../../../server/api/v1/admin/feedback/[id]/issue.put'
import settingsGet from '../../../server/api/v1/admin/settings/feedback.get'
import settingsPut from '../../../server/api/v1/admin/settings/feedback.put'
import settingsCheck from '../../../server/api/v1/admin/settings/feedback/check.post'
import linkPicture from '../../../server/api/v1/feedback/[id]/picture.get'

vi.mock('nitropack/runtime', () => ({ useRuntimeConfig: () => ({ public: { appVersion: '1.0.15' } }) }))

const REGION = '9a1e0000-0000-4000-8000-0000000fc001'
const UNIT = '9a1e0000-0000-4000-8000-0000000fc002'
const PRIYA = '9a1e0000-0000-4000-8000-0000000fc011'
const LEE = '9a1e0000-0000-4000-8000-0000000fc012'
const LENA = '9a1e0000-0000-4000-8000-0000000fc013'
const REPO = 'https://github.com/Example-Org/tokenscope-feedback'
const KEY = 'NUXT_GITHUB_APP_KEY_FEEDBACK'

let t: TestDb
let gh: FakeGithub

const session = (teammateId: string, role: Session['role'], displayName: string): Session => ({
  teammateId,
  role,
  displayName,
  email: `${displayName.split(' ')[0]!.toLowerCase()}@example.test`,
  regionId: REGION,
  orgPath: 'fc.unit',
  issuedAt: new Date().toISOString(),
})
const priya = session(PRIYA, 'developer', 'Priya Iyer')
const lee = session(LEE, 'developer', 'Lee Tran')
const lena = session(LENA, 'platform-admin', 'Lena Fischer')

type Handler = (e: never) => unknown
async function call<T>(handler: Handler, s: Session | undefined, opts: { method?: string; id?: string; body?: unknown } = {}) {
  const e = routeEvent({ method: opts.method ?? 'POST', session: s, body: opts.body, params: opts.id ? { id: opts.id } : {} })
  const res = e.node.res as unknown as { statusCode: number; _headers: Record<string, string>; end?: () => void }
  res.end = () => {}
  try {
    const data = (await handler(e as never)) as T
    return { status: res.statusCode, data, headers: res._headers }
  } catch (err) {
    const status = (err as { statusCode?: number }).statusCode
    if (status === undefined) throw err
    return { status, data: (err as { data?: T }).data as T, headers: res._headers }
  }
}

const settings = (s: Partial<FeedbackSettings>) =>
  call<FeedbackSettings & { detail?: string }>(settingsPut, lena, { method: 'PUT', body: { enabled: true, pictures: true, repository: REPO, issues: false, app_id: null, ...s } })
async function turnOn() {
  const r = await settings({ issues: true, app_id: FAKE_APP_ID })
  expect(r.status, JSON.stringify(r.data)).toBe(200)
}
const PICTURE = { type: 'image/jpeg', base64: Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(60, 7)]).toString('base64') }
async function sent(over: Record<string, unknown> = {}): Promise<string> {
  const r = await call<{ feedback: MyFeedback }>(send, priya, {
    body: { kind: 'wrong', text: 'Monday is too low.', page_path: '/usage', page_name: 'My usage', ...over },
  })
  expect(r.status).toBe(201)
  return r.data.feedback.id
}
const row = async (id: string) =>
  [...(await t.db.execute<{ number: number | null; problem: string | null; busy: boolean; tries: number; stopped: string | null }>(sql`
    SELECT number, problem, busy_until IS NOT NULL AS busy, tries, stopped FROM feedback_issue WHERE feedback_id = ${id}::uuid`))][0]
const settled = (id: string) =>
  vi.waitFor(async () => {
    const r = await row(id)
    const down = await t.db.execute(sql`SELECT 1 FROM feedback_github WHERE problem IS NOT NULL`)
    expect(r && ((r.number !== null && !r.busy) || r.problem !== null || down.length > 0)).toBeTruthy()
  }, { timeout: 10_000 })
const quietDb = () =>
  vi.waitFor(async () => {
    const [m] = [...(await t.db.execute<{ n: number }>(sql`SELECT count(*)::int AS n FROM feedback_message WHERE to_github AND github_comment_id IS NULL`))]
    const [b] = [...(await t.db.execute<{ n: number }>(sql`SELECT count(*)::int AS n FROM feedback_issue WHERE busy_until IS NOT NULL`))]
    expect([m!.n, b!.n]).toEqual([0, 0])
  }, { timeout: 10_000 })
const waitOver = () => t.db.execute(sql`UPDATE feedback_issue SET busy_until = NULL`)
const run = () => runFeedbackGithub(t.db as never)
const mine = async () => (await call<MyFeedbackList>(mineGet, priya, { method: 'GET' })).data
const detail = async (id: string) => (await call<AdminFeedbackDetail>(adminGet, lena, { method: 'GET', id })).data
const list = async () => (await call<AdminFeedbackList>(adminList, lena, { method: 'GET' })).data
const items = async () => [
  ...(await t.db.execute<{ subject: string; body: Record<string, unknown> }>(sql`
    SELECT subject, body FROM inbox_item WHERE recipient_teammate_id = ${PRIYA}::uuid AND category = 'feedback-answered'`)),
]
const audits = async (type: string) => [
  ...(await t.db.execute<{ actor: string | null; subject: string | null; payload: Record<string, unknown> }>(sql`
    SELECT actor_teammate_id::text AS actor, subject_id::text AS subject, payload FROM audit_event WHERE event_type = ${type} ORDER BY ts_recorded`)),
]
const conditions = async () => [
  ...(await t.db.execute(sql`SELECT * FROM alert_condition WHERE kind = 'feedback-github' AND cleared_at IS NULL`)),
]

beforeAll(async () => {
  t = await startTestDb()
  process.env.DATABASE_URL = t.url
  await t.db.insert(schema.region).values({ id: REGION, code: 'fc-r', displayName: 'FC' })
  await t.db.insert(schema.orgUnit).values({ id: UNIT, regionId: REGION, path: 'fc.unit', code: 'fc-unit', displayName: 'Unit', unitType: 'bu' })
  await t.db.insert(schema.teammate).values(
    [priya, lee, lena].map((p) => ({
      id: p.teammateId, role: p.role, displayName: p.displayName, entraOid: `oid-${p.teammateId}`, email: p.email, regionId: REGION, orgUnitId: UNIT, signedInAt: new Date(),
    })),
  )
}, 180_000)
afterAll(async () => {
  await stopTestDb(t)
}, 30_000)

const written: string[] = []
beforeEach(async () => {
  for (const table of ['feedback', 'feedback_setting', 'feedback_github', 'alert_condition', 'alert_notice', 'inbox_item']) {
    await t.db.execute(sql`DELETE FROM ${sql.identifier(table)}`)
  }
  forgetConnection()
  gh = new FakeGithub()
  vi.stubGlobal('fetch', gh.fetch)
  vi.stubEnv(KEY, Buffer.from(FAKE_APP_PEM).toString('base64'))
  vi.stubEnv('NUXT_DEPLOY_ENV', 'production')
  written.length = 0
  for (const level of ['error', 'warn', 'info'] as const) vi.spyOn(consola, level).mockImplementation(((...a: unknown[]) => void written.push(a.map(String).join(' '))) as never)
})
afterEach(() => {
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
  vi.unstubAllEnvs()
})

describe('turning it on', () => {
  const cases: [string, () => void, RegExp][] = [
    ['a public repository', () => (gh.repo = { ...gh.repo, private: false, visibility: 'public' }), /is public/],
    ['a missing key', () => vi.stubEnv(KEY, ''), /private key is missing/],
    ['a key that is no key', () => vi.stubEnv(KEY, 'bm90IGEga2V5'), /can't be read/],
    ['a missing installation', () => (gh.installation = null), /not installed on this repository/],
    ['read permission only', () => (gh.installation!.permissions = { issues: 'read' }), /may not write issues/],
    ['a suspended App', () => (gh.installation!.suspended_at = '2026-12-01T00:00:00Z'), /suspended/],
    ['an archived repository', () => (gh.repo.archived = true), /takes no issues/],
    ['a key GitHub refuses', () => (gh.before = () => gh.json(401, {})), /does not accept this key/],
    ['a GitHub that does not answer', () => (gh.before = () => Promise.reject(new TypeError('fetch failed'))), /does not answer/],
    ['a sandbox', () => vi.stubEnv('NUXT_DEPLOY_ENV', 'sandbox'), /demo or a sandbox/],
  ]
  it.each(cases)('is refused for %s, with its own sentence, and stays off', async (_what, breakIt, says) => {
    breakIt()
    const r = await settings({ issues: true, app_id: FAKE_APP_ID })
    expect(r.status).toBe(400)
    expect(r.data.detail).toMatch(says)
    expect((await call<FeedbackSettings>(settingsGet, lena, { method: 'GET' })).data.issues).toBe(false)
    expect((await call<{ ok: boolean; reason: string }>(settingsCheck, lena, { body: { repository: REPO, app_id: FAKE_APP_ID } })).data).toMatchObject({ ok: false, reason: expect.stringMatching(says) })
  }, 30_000)

  it('is refused without a repository, on another host, and without an App id', async () => {
    expect((await settings({ issues: true, app_id: FAKE_APP_ID, repository: null })).data.detail).toMatch(/repository first/)
    expect((await settings({ issues: true, app_id: FAKE_APP_ID, repository: 'https://git.example.test/a/b' })).data.detail).toMatch(/on github\.com/)
    expect((await settings({ issues: true })).data.detail).toMatch(/id of the GitHub App/)
    expect(gh.calls).toEqual([])
  })

  it.each([
    ['PEM with spaces for line breaks', () => FAKE_APP_PEM.trim().replace(/\n/g, ' ')],
    ['PEM with the characters \\n for line breaks', () => FAKE_APP_PEM.replace(/\n/g, '\\n')],
    ['PEM as it is', () => FAKE_APP_PEM],
  ])('takes a key that is %s', async (_what, key) => {
    vi.stubEnv(KEY, key())
    await turnOn()
  })

  it('is recorded once, not again when something else is saved, and only an admin may check', async () => {
    const before = (await audits('feedback-github-on')).length
    await turnOn()
    const asked = gh.calls.length
    await settings({ issues: true, app_id: FAKE_APP_ID, pictures: false })
    expect(gh.calls.length).toBe(asked)
    const rows = await audits('feedback-github-on')
    expect(rows.length).toBe(before + 1)
    expect(rows.at(-1)).toMatchObject({ actor: LENA, payload: { repository: REPO, app_id: FAKE_APP_ID } })
    expect((await call(settingsCheck, priya, { body: { repository: REPO, app_id: FAKE_APP_ID } })).status).toBe(403)
  })
})

describe('sending', () => {
  it('makes one issue right after sending, with everything in it, and the feedback is Noted', async () => {
    await turnOn()
    const text = 'Total is low @dana see #12\n\n```\n<!-- x -->\nTo reporter:\n' + 'word '.repeat(60).trim()
    const id = await sent({ text, kind: 'idea', picture: PICTURE })
    await settled(id)
    expect(gh.issues).toHaveLength(1)
    const issue = gh.issues[0]!
    expect(issue.labels).toEqual(['feedback', 'enhancement'])
    expect([...gh.labels].sort()).toEqual(['bug', 'enhancement', 'feedback'])
    expect(issue.title.replaceAll('\u200b', '')).toBe('Total is low @dana see #12')
    expect(issue.body.split('\n')[0]).toBe(issueMarker(id))
    for (const part of ['````text\nTotal is low @dana see #12', 'I have an idea', 'Priya Iyer', 'My usage (/usage)', '1.0.15', `/api/v1/feedback/${id}/picture`]) expect(issue.body).toContain(part)
    expect(issue.body.split('\n').at(-1)).toContain('`To reporter:`')
    expect(await detail(id)).toMatchObject({ state: 'noted', issue_url: `${REPO}/issues/1`, issue_by_hand: false, issue_note: null, issue_draft: null })
    expect((await list()).new_count).toBe(0)
    expect(await items()).toEqual([])
    expect((await audits('feedback-issue-made')).at(-1)).toEqual({ actor: null, subject: id, payload: { url: `${REPO}/issues/1` } })
    await run()
    expect(gh.issues).toHaveLength(1)
    expect(await items()).toEqual([])
  })

  it('answers the person before GitHub does', async () => {
    await turnOn()
    let release!: () => void
    const held = new Promise<void>((r) => (release = r))
    gh.before = (method, path) => (method === 'POST' && path.endsWith('/issues') ? held.then(() => null as never) : null)
    const id = await sent()
    expect(gh.issues).toHaveLength(0)
    release()
    await settled(id)
    expect(gh.issues).toHaveLength(1)
  })

  it('does not make a second issue after a try that was cut off once GitHub had made it', async () => {
    await turnOn()
    gh.after = (method, path) => {
      if (method === 'POST' && path.endsWith('/issues')) throw new TypeError('socket closed')
      return null
    }
    const id = await sent()
    await settled(id)
    expect(gh.issues).toHaveLength(1)
    expect(await row(id)).toMatchObject({ number: null, problem: 'unreachable' })
    gh.issues[0]!.labels = []
    gh.after = null
    await waitOver()
    await run()
    expect(gh.issues).toHaveLength(1)
    expect(await row(id)).toMatchObject({ number: 1, problem: null, tries: 0 })
  })

  it('is not fooled by feedback that has the marker of another in its text', async () => {
    await turnOn()
    gh.before = () => gh.json(503, {})
    const id = await sent()
    await settled(id)
    gh.before = null
    await waitOver()
    const now = gh.tick()
    gh.issues.push({ number: 1, title: 'x', body: `x\n${issueMarker(id)}`, labels: [], state: 'open', state_reason: null, created_at: now, updated_at: now, events: [] })
    await run()
    expect((await row(id))!.number).toBe(2)
  })

  it('makes one issue when a worker and another sender come while the request is still making it', async () => {
    await turnOn()
    let release!: () => void
    const held = new Promise<void>((r) => (release = r))
    gh.before = (method, path) => (method === 'POST' && path.endsWith('/issues') ? held.then(() => null as never) : null)
    const id = await sent()
    await vi.waitFor(() => expect(gh.made('issues')).toHaveLength(1), { timeout: 10_000 })
    const now = (await call<FeedbackSettings>(settingsGet, lena, { method: 'GET' })).data
    const client = await connect(now, Date.now() + 20_000)
    const second = Promise.all([sendOne(t.db as never, client, id, resolveServerClock(new Date())), run()])
    await Promise.race([second, new Promise((r) => setTimeout(r, 1500))])
    const asked = gh.made('issues').length
    release()
    await second
    await settled(id)
    expect(asked).toBe(1)
    expect(gh.issues).toHaveLength(1)
  })

  it('works while GitHub is down, counts what waited an hour with the reason, and follows when it is back', async () => {
    await turnOn()
    gh.before = () => gh.json(503, {})
    const id = await sent()
    await settled(id)
    expect((await detail(id)).issue_note).toMatch(/not made yet.*does not answer/)
    await waitOver()
    await run()
    expect(await conditions()).toHaveLength(0)
    await t.db.execute(sql`UPDATE feedback_issue SET queued_at = now() - interval '61 minutes', busy_until = NULL`)
    await run()
    expect(await conditions()).toHaveLength(1)
    expect((await list()).github).toEqual({ waiting: 1, reason: 'GitHub does not answer. Try again later.' })
    gh.before = null
    await waitOver()
    expect(await run()).toMatchObject({ feedbackGithub: 'ok', feedbackToGithub: 1 })
    expect(gh.issues).toHaveLength(1)
    expect(await conditions()).toHaveLength(0)
    expect((await list()).github).toBeNull()
  })

  it('stops and tells admins at once when the repository has become public', async () => {
    await turnOn()
    gh.repo = { ...gh.repo, private: false, visibility: 'public' }
    const id = await sent()
    await vi.waitFor(async () => expect([...(await t.db.execute(sql`SELECT 1 FROM feedback_github WHERE problem = 'public'`))]).toHaveLength(1))
    await run()
    expect(gh.made('issues')).toEqual([])
    expect((await row(id))!.number).toBeNull()
    expect(await conditions()).toHaveLength(1)
  })

  it('asks again whether the repository is private before each send, also just after a good one', async () => {
    await turnOn()
    const first = await sent()
    await settled(first)
    gh.repo = { ...gh.repo, private: false, visibility: 'public' }
    await sent({ text: 'Not for everybody' })
    await vi.waitFor(async () => expect([...(await t.db.execute(sql`SELECT 1 FROM feedback_github WHERE problem = 'public'`))]).toHaveLength(1))
    expect(gh.made('issues')).toHaveLength(1)
  })

  it('a repository that becomes public during a run gets no issue and no comment', async () => {
    await turnOn()
    const known = await sent()
    await settled(known)
    gh.before = () => gh.json(503, {})
    await call(writeBack, priya, { id: known, body: { text: 'A comment' } })
    const waits = await sent({ text: 'An issue' })
    await vi.waitFor(async () => expect([...(await t.db.execute(sql`SELECT 1 FROM feedback_github WHERE problem = 'unreachable'`))]).toHaveLength(1))
    await new Promise((r) => setTimeout(r, 200))
    gh.before = null
    const written = () => [gh.made('issues').length, gh.made('comments').length]
    const before = written()
    for (const only of [known, waits]) {
      forgetConnection()
      gh.repo = { ...gh.repo, private: true, visibility: 'internal' }
      gh.after = (_m, path) => {
        if (path === '/repos/Example-Org/tokenscope-feedback') gh.repo = { ...gh.repo, private: false, visibility: 'public' }
        return null
      }
      await t.db.execute(sql`UPDATE feedback_issue SET busy_until = CASE WHEN feedback_id = ${only}::uuid THEN NULL ELSE now() + interval '1 hour' END`)
      expect((await run()).feedbackGithub).toBe('public')
      expect((await row(only))!.problem).toBe('public')
    }
    expect(written()).toEqual(before)
  })

  it('one rule says whether an admin may link by hand: the detail and the route agree', async () => {
    const linked = async (id: string, url: string | null) => (await call(adminIssue, lena, { method: 'PUT', id, body: { url } })).status
    const says = async (id: string) => {
      const d = await detail(id)
      return { byHand: d.issue_by_hand, draft: d.issue_draft !== null }
    }
    await settings({})
    const byHand = await sent()
    expect(await says(byHand)).toEqual({ byHand: true, draft: true })
    expect(await linked(byHand, `${REPO}/issues/77`)).toBe(200)
    await turnOn()
    expect(await says(byHand)).toEqual({ byHand: false, draft: false })
    expect(await linked(byHand, null)).toBe(400)
    const itself = await sent()
    await settled(itself)
    gh.before = (method, path) => (method === 'POST' && path.endsWith('/issues') ? gh.json(502, {}) : null)
    const maybe = await sent()
    await vi.waitFor(async () => expect((await row(maybe))!.problem).toBe('unreachable'))
    await settings({})
    for (const id of [itself, maybe]) {
      expect(await says(id)).toEqual({ byHand: false, draft: false })
      expect(await linked(id, `${REPO}/issues/77`)).toBe(400)
    }
    expect((await detail(maybe)).issue_note).toMatch(/may have made an issue/)
    expect(await says(byHand)).toEqual({ byHand: true, draft: true })
    expect(await linked(byHand, null)).toBe(200)
  })

  describe('when the repository changes', () => {
    const SECOND = 'https://github.com/Example-Org/second'
    let second: FakeGithub
    beforeEach(() => {
      second = new FakeGithub('Example-Org/second')
      vi.stubGlobal('fetch', (u: string, init?: RequestInit) => (String(u).includes('/Example-Org/second') ? second : gh).fetch(u, init))
    })
    const change = () => t.db.execute(sql`UPDATE feedback_setting SET repository = ${SECOND}`)
    const cutOff = (method: string, path: string) => {
      if (method === 'POST' && path.endsWith('/issues')) throw new TypeError('socket closed')
      return null
    }

    it('while connecting: nothing is sent, and the next run sends to the new one with its own link', async () => {
      await turnOn()
      gh.before = async (_m, path) => {
        if (path === '/repos/Example-Org/tokenscope-feedback') await change()
        return null as never
      }
      const id = await sent()
      await vi.waitFor(async () => expect([...(await t.db.execute(sql`SELECT 1 FROM feedback_setting WHERE repository = ${SECOND}`))]).toHaveLength(1))
      await run()
      expect(gh.issues).toHaveLength(0)
      expect(second.issues).toHaveLength(1)
      expect((await detail(id)).issue_url).toBe(`${SECOND}/issues/1`)
    })

    it('after a try that was cut off: the issue in the earlier one is found, and no second is made', async () => {
      await turnOn()
      gh.after = cutOff
      const id = await sent()
      await settled(id)
      expect((await call(writeBack, priya, { id, body: { text: 'Written while it waited' } })).status).toBeLessThan(300)
      await change()
      await waitOver()
      await run()
      await run()
      expect([gh.issues.length, second.issues.length]).toEqual([1, 0])
      expect(await detail(id)).toMatchObject({ issue_url: `${REPO}/issues/1`, issue_note: expect.stringMatching(/earlier repository/) })
      expect((await call(writeBack, priya, { id, body: { text: 'More' } })).status).toBeLessThan(300)
      await run()
      expect(second.made('comments')).toEqual([])
    })

    it.each([
      ['the try made nothing there', () => (gh.issues = [])],
      ['the App was taken off it', () => (gh.installation = null)],
      ['its issues were turned off', () => (gh.before = (_m, path) => (path.endsWith('/issues') ? gh.json(410, {}) : null))],
    ])('after a try that was cut off, and %s: the new one gets the issue', async (_what, then) => {
      await turnOn()
      gh.after = cutOff
      const id = await sent()
      await settled(id)
      then()
      await change()
      await waitOver()
      await run()
      expect((await detail(id)).issue_url).toBe(`${SECOND}/issues/1`)
    })

    it('after a try that was cut off, while GitHub does not answer for the earlier one: it waits', async () => {
      await turnOn()
      gh.after = cutOff
      const id = await sent()
      await settled(id)
      gh.before = (_m, path) => (path.startsWith('/repos/') ? gh.json(503, {}) : null)
      await change()
      await waitOver()
      await run()
      expect(second.issues).toHaveLength(0)
      gh.before = null
      await waitOver()
      await run()
      expect((await detail(id)).issue_url).toBe(`${REPO}/issues/1`)
    })
  })

  it('turned off while an issue is being made: the row stays, a link by hand is refused, and the issue is kept', async () => {
    await turnOn()
    let release!: () => void
    const held = new Promise<void>((r) => (release = r))
    gh.before = (method, path) => (method === 'POST' && path.endsWith('/issues') ? held.then(() => null as never) : null)
    const id = await sent()
    await vi.waitFor(() => expect(gh.made('issues')).toHaveLength(1), { timeout: 10_000 })
    await settings({})
    const link = () => call<{ detail: string }>(adminIssue, lena, { method: 'PUT', id, body: { url: `${REPO}/issues/77` } })
    const early = await link()
    release()
    expect([early.status, early.data.detail]).toEqual([400, expect.stringMatching(/may have made an issue/)])
    await settled(id)
    expect((await detail(id)).issue_url).toBe(`${REPO}/issues/1`)
    expect((await link()).data.detail).toMatch(/made this issue/)
  })

  it('a link by hand is possible after GitHub refused the text, and not after a cut-off try', async () => {
    await turnOn()
    gh.before = (method, path) => (method === 'POST' && path.endsWith('/issues') ? gh.json(422, {}) : null)
    const refused = await sent()
    await vi.waitFor(async () => expect((await row(refused))!.problem).toBe('item-refused'))
    gh.before = (method, path) => (method === 'POST' && path.endsWith('/issues') ? gh.json(502, {}) : null)
    const cut = await sent()
    await vi.waitFor(async () => expect((await row(cut))!.problem).toBe('unreachable'))
    await settings({})
    const link = async (id: string) => (await call(adminIssue, lena, { method: 'PUT', id, body: { url: `${REPO}/issues/77` } })).status
    expect([await link(refused), await link(cut)]).toEqual([200, 400])
  })

  it('makes no issue for feedback that is deleted while TokenScope looks for an earlier one', async () => {
    await turnOn()
    gh.before = (method, path) => (method === 'POST' && path.endsWith('/issues') ? gh.json(502, {}) : null)
    const id = await sent()
    await vi.waitFor(async () => expect((await row(id))!.problem).toBe('unreachable'))
    gh.before = async (method, path) => {
      if (method === 'GET' && path.endsWith('/issues')) await t.db.execute(sql`DELETE FROM feedback WHERE id = ${id}::uuid`)
      return null as never
    }
    await waitOver()
    await run()
    expect(gh.issues).toHaveLength(0)
  })

  it('waits when GitHub asks to, without calling it a failure', async () => {
    await turnOn()
    gh.limit = { remaining: 900, limit: 5000, reset: Math.floor(Date.now() / 1000) + 1800 }
    expect((await run()).feedbackGithub).toBe('rate-limited')
    const asked = gh.calls.length
    expect((await run()).feedbackGithub).toBe('rate-limited')
    expect(gh.calls.length).toBe(asked)
    expect([...(await t.db.execute(sql`SELECT problem FROM feedback_github`))]).toEqual([{ problem: null }])
  })

  it('calls nothing when it is off, and Part 1 stays as it was', async () => {
    await settings({})
    const id = await sent()
    expect(await run()).toMatchObject({ feedbackGithub: 'off' })
    expect(gh.calls).toEqual([])
    expect(await row(id)).toBeUndefined()
    expect(await detail(id)).toMatchObject({ state: 'new', issue_draft: expect.any(Object), issue_note: null })
    await turnOn()
    await run()
    expect(gh.issues).toHaveLength(0)
  })

  it('an address pasted by hand gives up the issue that waited', async () => {
    await turnOn()
    gh.before = () => gh.json(503, {})
    const id = await sent()
    await settled(id)
    const put = () => call(adminIssue, lena, { method: 'PUT', id, body: { url: `${REPO}/issues/77` } })
    expect((await put()).status).toBe(400)
    await settings({})
    expect((await put()).status).toBe(200)
    gh.before = null
    await turnOn()
    await run()
    expect(gh.issues).toEqual([])
  })
})

describe('back from GitHub', () => {
  async function made(): Promise<string> {
    await turnOn()
    const id = await sent()
    await settled(id)
    return id
  }

  it('sends a "To reporter:" comment to the sender once, and no other comment', async () => {
    const id = await made()
    gh.comment(1, 'Talking among ourselves')
    gh.comment(1, 'to reporter:\nwrong case')
    gh.comment(1, 'Hello\nTo reporter:\nnot the first line')
    gh.comment(1, 'To reporter: on the same line')
    gh.comment(1, 'To reporter:\nfrom a stranger', { login: 'sam-stranger', access: 'NONE' })
    gh.people.set('una-former', 'none')
    gh.comment(1, 'To reporter:\nfrom somebody without access', { login: 'una-former', access: 'MEMBER' })
    gh.comment(1, 'To reporter:\nfrom a bot', { type: 'Bot' })
    gh.comment(1, 'To reporter:\nby an app for a person', { via: { id: 1 } })
    gh.comment(1, 'To reporter:  \r\nIt was late data.\r\nLook again.')
    await run()
    await run()
    expect((await mine()).items[0]!.messages.map((m) => [m.from, m.text])).toEqual([['admin', 'It was late data.\nLook again.']])
    expect(await items()).toHaveLength(1)
    expect((await detail(id)).messages[0]!.author).toBe('dana-dev in GitHub')
    expect((await audits('feedback-github-answer')).filter((a) => a.subject === id)).toEqual([{ actor: null, subject: id, payload: { login: 'dana-dev' } }])
    expect(gh.made('comments')).toEqual([])
  })

  it.each(['admin', 'write', 'read'])('takes the answer of a private member with %s access, whom GitHub calls NONE, and asks once per person', async (permission) => {
    await made()
    gh.people.set('kim-private', permission)
    gh.comment(1, 'To reporter:\nFirst.', { login: 'kim-private', access: 'NONE' })
    gh.comment(1, 'To reporter:\nSecond.', { login: 'kim-private', access: 'NONE' })
    await run()
    expect((await mine()).items[0]!.messages.map((m) => m.text)).toEqual(['First.', 'Second.'])
    expect(gh.calls.filter((c) => c.path.endsWith('/collaborators/kim-private/permission'))).toHaveLength(1)
  })

  it.each([
    ['5xx', () => gh.json(503, {})],
    ['rate limit', () => gh.json(403, { message: 'API rate limit exceeded' })],
    ['cut-off call', () => Promise.reject(new TypeError('socket closed'))],
  ])('a lookup that fails (%s) leaves the answer for the next run, which delivers it once', async (_what, fail) => {
    await made()
    gh.comment(1, 'To reporter:\nAfter all.')
    for (let i = 0; i < 3; i++) gh.comment(1, `chat ${i}`)
    await t.db.execute(sql`UPDATE feedback_github SET comments_read_to = now() - interval '1 hour'`)
    gh.comments.forEach((c, i) => (c.updated_at = new Date(Date.now() - (50 - i * 10) * 60_000).toISOString()))
    gh.before = (_method, path) => (path.endsWith('/permission') ? fail() : null)
    expect((await run()).feedbackGithub).not.toBe('ok')
    expect((await mine()).items[0]!.messages).toEqual([])
    gh.before = null
    await t.db.execute(sql`UPDATE feedback_github SET wait_until = NULL`)
    await run()
    await run()
    expect((await mine()).items[0]!.messages.map((m) => m.text)).toEqual(['After all.'])
    expect(await items()).toHaveLength(1)
  })

  it.each([
    ['completed', 'fixed'],
    ['not_planned', 'not-planned'],
    ['duplicate', 'not-planned'],
  ])('closed as %s becomes %s, and opened again becomes Noted, once each', async (reason, state) => {
    const id = await made()
    gh.set(1, 'closed', 'dana-dev', reason)
    await run()
    await run()
    expect((await detail(id)).state).toBe(state)
    expect(await items()).toHaveLength(1)
    gh.set(1, 'open')
    await run()
    await run()
    expect((await detail(id)).state).toBe('noted')
    expect((await audits('feedback-github-state')).filter((a) => a.subject === id).map((a) => a.payload)).toEqual([
      { from: 'noted', to: state, login: 'dana-dev' },
      { from: state, to: 'noted', login: 'dana-dev' },
    ])
  })

  it('an answer and the closing after it reach the sender as one notice with both', async () => {
    await made()
    gh.comment(1, 'To reporter:\nIt is repaired.')
    gh.set(1, 'closed')
    await run()
    const [only, ...more] = await items()
    expect(more).toEqual([])
    expect(only!.body.state).toBe('fixed')
    expect(JSON.stringify(only!.body)).toContain('It is repaired.')
  })

  it('writing back makes a comment and opens the issue, without an echo to the sender', async () => {
    const id = await made()
    gh.set(1, 'closed')
    await run()
    const before = await items()
    expect((await call(writeBack, priya, { id, body: { text: 'Still low @dana' } })).status).toBeLessThan(300)
    await quietDb()
    expect(gh.issues[0]!.state).toBe('open')
    expect(gh.comments).toHaveLength(1)
    expect(gh.comments[0]!.body).toContain('```text\nStill low @dana\n```')
    expect((await detail(id)).state).toBe('noted')
    await run()
    await run()
    expect(gh.comments).toHaveLength(1)
    expect((await items()).length).toBeLessThanOrEqual(before.length)
    expect((await audits('feedback-github-state')).filter((a) => a.subject === id)).toHaveLength(1)
    expect((await mine()).items[0]!.messages).toHaveLength(1)
  })

  it('a comment that was cut off is not made twice', async () => {
    const id = await made()
    gh.after = (method, path) => {
      if (method === 'POST' && path.endsWith('/comments')) throw new TypeError('socket closed')
      return null
    }
    await call(adminPatch, lena, { method: 'PATCH', id, body: { text: 'Thanks, looking.' } })
    await vi.waitFor(async () => expect((await row(id))!.problem).toBe('unreachable'))
    gh.after = null
    await waitOver()
    await run()
    expect(gh.comments).toHaveLength(1)
    expect(gh.comments[0]!.body).toContain('An admin answered in TokenScope:')
    await quietDb()
  })

  it.each([
    ['deleted', 410, 'gone', /deleted/],
    ['moved', 301, 'moved', /moved/],
  ] as const)('a %s issue is left alone, and admins see it', async (_what, lost, stopped, note) => {
    const id = await made()
    gh.issues[0]!.lost = lost
    await t.db.execute(sql`UPDATE feedback_issue SET checked_at = now() - interval '2 days'`)
    expect((await run()).feedbackGithub).toBe('ok')
    expect((await row(id))!.stopped).toBe(stopped)
    expect((await detail(id)).issue_note).toMatch(note)
    const asked = gh.calls.length
    await call(writeBack, priya, { id, body: { text: 'Hello?' } })
    expect(gh.calls.length).toBe(asked)
    expect(await conditions()).toHaveLength(0)
  })

  it.each([['deleted', 404], ['moved', 301]] as const)('an issue found %s while looking for a cut-off comment stops that one only', async (_what, lost) => {
    const id = await made()
    gh.after = (method, path) => {
      if (method === 'POST' && path.endsWith('/comments')) throw new TypeError('socket closed')
      return null
    }
    await call(writeBack, priya, { id, body: { text: 'Hello?' } })
    await vi.waitFor(async () => expect((await row(id))!.problem).toBe('unreachable'))
    gh.after = null
    gh.issues[0]!.lost = lost
    await waitOver()
    const calls = gh.calls.length
    expect((await run()).feedbackGithub).toBe('ok')
    expect(gh.calls.slice(calls).some((c) => c.path.endsWith('/issues/1/comments'))).toBe(true)
    expect((await row(id))!.stopped).toBe(lost === 301 ? 'moved' : 'gone')
  })

  it('an issue that goes while TokenScope asks who closed it stops that one only', async () => {
    const id = await made()
    const other = await sent()
    await settled(other)
    gh.set(1, 'closed')
    gh.set(2, 'closed')
    gh.before = (_m, path) => (path.endsWith('/issues/1/events') ? gh.json(410, {}) : null)
    expect((await run()).feedbackGithub).toBe('ok')
    expect((await row(id))!.stopped).toBe('gone')
    expect((await detail(other)).state).toBe('fixed')
  })

  describe('in the same second as our own reopening', () => {
    async function reopenedByUs() {
      const id = await made()
      gh.set(1, 'closed')
      await run()
      await call(writeBack, priya, { id, body: { text: 'Still low' } })
      await quietDb()
      await t.db.execute(sql`DELETE FROM inbox_item`)
      return id
    }
    const states = async (id: string) => (await audits('feedback-github-state')).filter((a) => a.subject === id).length

    it('an old "closed" is not told to the sender', async () => {
      const id = await reopenedByUs()
      const now = gh.issues[0]!
      const old = { ...now, state: 'closed', state_reason: 'completed' }
      gh.before = (method, path) => (method === 'GET' && path.endsWith('/issues') ? gh.json(200, [old]) : null)
      await run()
      expect((await detail(id)).state).toBe('noted')
      expect(await items()).toEqual([])
      expect(await states(id)).toBe(1)
    })

    it('a real closing in that second is told once', async () => {
      const id = await reopenedByUs()
      const at = gh.issues[0]!.updated_at
      gh.set(1, 'closed')
      gh.issues[0]!.updated_at = at
      await run()
      await run()
      expect((await detail(id)).state).toBe('fixed')
      expect(await states(id)).toBe(2)
    })

    it('a reopening that is stored while the state is being read wins', async () => {
      const id = await made()
      gh.set(1, 'closed')
      gh.before = async (_m, path) => {
        if (path.endsWith('/events')) await t.db.execute(sql`UPDATE feedback_issue SET seen_at = ${gh.issues[0]!.updated_at}::timestamptz WHERE feedback_id = ${id}::uuid`)
        return null as never
      }
      await run()
      expect((await detail(id)).state).toBe('noted')
      expect(await items()).toEqual([])
    })
  })

  describe('a state set between the reply of the sender and our reopening', () => {
    const during = async (id: string, when: 'before' | 'after', what: () => Promise<unknown>) => {
      let once = true
      gh[when] = async (method: string) => {
        if (method === 'PATCH' && once) {
          once = false
          await what()
        }
        return null as never
      }
      await call(writeBack, priya, { id, body: { text: 'Still low' } })
      await quietDb()
      await run()
      return (await detail(id)).state
    }

    it('from a closing that our reopening undid: Noted, with the issue open', async () => {
      const id = await made()
      gh.set(1, 'closed')
      expect(await during(id, 'before', async () => {
        await run()
        expect((await detail(id)).state).toBe('fixed')
      })).toBe('noted')
      expect(gh.issues[0]!.state).toBe('open')
    })

    it('by an admin: it stays, also right after GitHub set one', async () => {
      const id = await made()
      gh.set(1, 'closed')
      expect(await during(id, 'before', async () => {
        await run()
        await call(adminPatch, lena, { method: 'PATCH', id, body: { state: 'not-planned' } })
      })).toBe('not-planned')
    })

    it('from a closing after our reopening: it stays', async () => {
      const id = await made()
      let first = ''
      expect(await during(id, 'after', async () => {
        gh.set(1, 'closed')
        await run()
        first = [...(await t.db.execute<{ seen: string }>(sql`SELECT seen_state AS seen FROM feedback_issue WHERE feedback_id = ${id}::uuid`))][0]!.seen
      })).toBe('fixed')
      expect(first).toBe('fixed')
      expect((await audits('feedback-github-state')).filter((a) => a.subject === id)).toHaveLength(1)
    })
  })

  it('writes no comment for feedback deleted while TokenScope looks for an earlier one', async () => {
    const id = await made()
    gh.before = (method, path) => (method === 'POST' && path.endsWith('/comments') ? gh.json(502, {}) : null)
    await call(writeBack, priya, { id, body: { text: 'Hello?' } })
    await vi.waitFor(async () => expect((await row(id))!.problem).toBe('unreachable'))
    const tried = gh.made('comments').length
    gh.before = async (method, path) => {
      if (method === 'GET' && path.endsWith('/issues/1/comments')) await t.db.execute(sql`DELETE FROM feedback WHERE id = ${id}::uuid`)
      return null as never
    }
    await waitOver()
    await run()
    expect(gh.made('comments')).toHaveLength(tried)
  })

  it('feedback deleted while its comment is being written does not open the issue again', async () => {
    const id = await made()
    gh.set(1, 'closed')
    await run()
    gh.before = async (method, path) => {
      if (method === 'POST' && path.endsWith('/comments')) await t.db.execute(sql`DELETE FROM feedback WHERE id = ${id}::uuid`)
      return null as never
    }
    await call(writeBack, priya, { id, body: { text: 'Still low' } })
    await vi.waitFor(() => expect(gh.comments).toHaveLength(1))
    await quietDb()
    await new Promise((r) => setTimeout(r, 200))
    expect(gh.issues[0]!.state).toBe('closed')
  })

  it('reads more than a page, also when a whole page changed in one second', async () => {
    await made()
    for (let i = 0; i < 230; i++) gh.comment(1, `chat ${i}`).updated_at = gh.comments[0]!.updated_at
    gh.comment(1, 'To reporter:\nThe last one.')
    await run()
    expect((await mine()).items[0]!.messages.map((m) => m.text)).toEqual(['The last one.'])
  })

  it('deleted feedback gets nothing more, and its issue stays', async () => {
    const id = await made()
    await call(mineDelete, priya, { method: 'DELETE', id })
    gh.comment(1, 'To reporter:\nToo late.')
    gh.set(1, 'closed')
    await run()
    expect(await items()).toEqual([])
    expect(gh.issues).toHaveLength(1)
    expect(gh.calls.some((c) => c.method === 'DELETE')).toBe(false)
  })
})

describe('the picture behind the link', () => {
  const open = (s: Session | undefined, id: string) => call<Uint8Array>(linkPicture, s, { method: 'GET', id })

  it('opens for anybody signed in, each time with an audit row, and sends the signed-out to sign in', async () => {
    await turnOn()
    const id = await sent({ picture: PICTURE })
    await settled(id)
    const before = (await audits('feedback-picture-shown')).length
    for (const s of [lee, lee, lena]) {
      const r = await open(s, id)
      expect(r.status).toBe(200)
      expect(Buffer.from(r.data).toString('base64')).toBe(PICTURE.base64)
      expect(r.headers).toMatchObject({ 'content-type': 'image/jpeg', 'cache-control': 'no-store', 'x-content-type-options': 'nosniff' })
    }
    expect((await audits('feedback-picture-shown')).slice(before)).toEqual([LEE, LEE, LENA].map((actor) => ({ actor, subject: id, payload: { from: 'link' } })))
    const out = await open(undefined, id)
    expect(out.status).toBe(302)
    expect(out.headers.location).toBe(`/login?next=${encodeURIComponent(`/api/v1/feedback/${id}/picture`)}`)
    expect((await audits('feedback-picture-shown')).length).toBe(before + 3)
  })

  it('is for admins only when issues are off, or the feedback was sent while they were', async () => {
    await settings({})
    const earlier = await sent({ picture: PICTURE })
    await turnOn()
    const later = await sent({ picture: PICTURE })
    await settled(later)
    expect((await open(lee, earlier)).status).toBe(404)
    expect((await open(lena, earlier)).status).toBe(200)
    await settings({})
    expect((await open(lee, later)).status).toBe(404)
    expect((await open(lena, later)).status).toBe(200)
  })
})

it('puts no key, token or feedback text into a log or an audit row', async () => {
  await turnOn()
  const SECRET = 'Quarterly secret sentence'
  const id = await sent({ text: SECRET })
  await settled(id)
  gh.comment(1, `To reporter:\n${SECRET}`)
  await run()
  gh.before = () => gh.json(500, { message: SECRET })
  await call(writeBack, priya, { id, body: { text: SECRET } })
  await vi.waitFor(async () => expect((await row(id))!.problem ?? written.length).toBeTruthy())
  await run()
  gh.before = null
  vi.spyOn(t.db, 'execute').mockRejectedValueOnce(new Error(`Failed query: ${SECRET}`))
  expect((await run()).feedbackGithub).toBe('failed')
  const rows = JSON.stringify([...(await t.db.execute(sql`SELECT * FROM audit_event`))])
  for (const text of [rows, written.join('\n')]) {
    for (const secret of [SECRET, 'ghs_fake_token', 'PRIVATE KEY', FAKE_APP_PEM.split('\n')[3]!]) expect(text).not.toContain(secret)
  }
  expect(written.length).toBeGreaterThan(0)
})

it('runs with the alert emails, also when GitHub fails', async () => {
  await turnOn()
  gh.before = () => gh.json(503, {})
  const result = await getWorker('alert-mail')!.run(t.db as never)
  expect(result).toMatchObject({ feedbackGithub: expect.any(String), feedbackToGithub: 0 })
  expect(Object.keys(result as object).length).toBeGreaterThan(3)
})
