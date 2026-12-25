// @vitest-environment node
import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from 'vitest'
import { createServer, request, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { createApp, createRouter, eventHandler, toNodeListener, type H3Event } from 'h3'
import { sql } from 'drizzle-orm'
import { startTestDb, stopTestDb, type TestDb } from '../helpers/db'
import { routeEvent } from '../helpers/route-event'
import { injectTestSession } from '../../helpers/auth'
import * as schema from '../../../drizzle/schema'
import type { Session } from '../../../server/utils/auth'
import { enforceBodyLimit } from '../../../server/utils/body-limit'
import { runSoftPurge } from '../../../server/workers/soft-purge'
import { runPersonalFieldRemoval } from '../../../server/identity/personal-removal'
import { sweepOldAlerts } from '../../../server/alerts'
import {
  FEEDBACK_PER_DAY,
  FEEDBACK_PICTURE_MAX_BYTES,
  type AdminFeedbackDetail,
  type AdminFeedbackList,
  type FeedbackSettings,
  type MyFeedback,
  type MyFeedbackList,
} from '../../../shared/schemas/feedback'
import mineGet from '../../../server/api/v1/me/feedback/index.get'
import send from '../../../server/api/v1/me/feedback/index.post'
import mineDelete from '../../../server/api/v1/me/feedback/[id].delete'
import writeBack from '../../../server/api/v1/me/feedback/[id]/messages.post'
import adminList from '../../../server/api/v1/admin/feedback/index.get'
import adminGet from '../../../server/api/v1/admin/feedback/[id].get'
import adminPatch from '../../../server/api/v1/admin/feedback/[id].patch'
import adminIssue from '../../../server/api/v1/admin/feedback/[id]/issue.put'
import adminPicture from '../../../server/api/v1/admin/feedback/[id]/picture.post'
import settingsGet from '../../../server/api/v1/admin/settings/feedback.get'
import settingsPut from '../../../server/api/v1/admin/settings/feedback.put'
import alertCounts from '../../../server/api/v1/me/alert-counts.get'
import inboxGet from '../../../server/api/v1/me/inbox/index.get'
import inboxPatch from '../../../server/api/v1/me/inbox/[id].patch'

vi.mock('nitropack/runtime', () => ({ useRuntimeConfig: () => ({ public: { appVersion: '1.0.15' } }) }))

const REGION = '9a1e0000-0000-4000-8000-0000000fb001'
const UNIT = '9a1e0000-0000-4000-8000-0000000fb002'
const PRIYA = '9a1e0000-0000-4000-8000-0000000fb011'
const LEE = '9a1e0000-0000-4000-8000-0000000fb012'
const LENA = '9a1e0000-0000-4000-8000-0000000fb013'
const RAVI = '9a1e0000-0000-4000-8000-0000000fb014'
const MONA = '9a1e0000-0000-4000-8000-0000000fb015'
const FINN = '9a1e0000-0000-4000-8000-0000000fb016'
const OPAL = '9a1e0000-0000-4000-8000-0000000fb017'
const NOBODY = '9a1e0000-0000-4000-8000-0000000fb0ff'
const REPO = 'https://github.com/Example-Org/tokenscope-feedback'
const DAY = 86_400_000

let t: TestDb

const session = (teammateId: string, role: Session['role'], displayName: string): Session => ({
  teammateId,
  role,
  displayName,
  email: `${displayName.split(' ')[0]!.toLowerCase()}@example.test`,
  regionId: REGION,
  orgPath: 'fb.unit',
  issuedAt: new Date().toISOString(),
})
const priya = session(PRIYA, 'developer', 'Priya Iyer')
const lee = session(LEE, 'developer', 'Lee Tran')
const lena = session(LENA, 'platform-admin', 'Lena Fischer')

const jpeg = (size = 64): Buffer => Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(size - 4, 7)])
const picture = (bytes = jpeg()) => ({ type: 'image/jpeg', base64: bytes.toString('base64') })
const body = (over: Record<string, unknown> = {}) => ({
  kind: 'wrong',
  text: 'My Copilot amount for Monday (1) is lower than what GitHub shows me.',
  page_path: '/usage',
  page_name: 'My usage',
  ...over,
})

type Handler = (e: never) => unknown
async function call<T>(
  handler: Handler,
  s: Session,
  opts: { method?: string; id?: string; body?: unknown; query?: Record<string, string>; ua?: string } = {},
): Promise<{ status: number; data: T; headers: Record<string, string> }> {
  const e = routeEvent({
    method: opts.method ?? 'POST',
    session: s,
    body: opts.body,
    query: opts.query,
    params: opts.id ? { id: opts.id } : {},
  })
  if (opts.ua) {
    const req = e.node.req as unknown as { headers: Record<string, string> }
    const headers = { ...req.headers, 'user-agent': opts.ua }
    Object.defineProperty(req, 'headers', { get: () => headers })
  }
  const res = e.node.res as unknown as { statusCode: number; _headers: Record<string, string> }
  try {
    const data = (await handler(e as never)) as T
    return { status: res.statusCode, data, headers: res._headers }
  } catch (err) {
    const status = (err as { statusCode?: number }).statusCode
    if (status === undefined) throw err
    return { status, data: (err as { data?: T }).data as T, headers: res._headers }
  }
}

async function sent(over: Record<string, unknown> = {}, s: Session = priya): Promise<string> {
  const r = await call<{ feedback: MyFeedback }>(send, s, { body: body(over) })
  expect(r.status).toBe(201)
  return r.data.feedback.id
}
const settings = (s: Partial<FeedbackSettings>) =>
  call<FeedbackSettings>(settingsPut, lena, { method: 'PUT', body: { enabled: true, pictures: false, repository: null, issues: false, app_id: null, ...s } })
const mine = async (s: Session = priya) => (await call<MyFeedbackList>(mineGet, s, { method: 'GET' })).data
const detail = async (id: string) => (await call<AdminFeedbackDetail>(adminGet, lena, { method: 'GET', id })).data
const answer = (id: string, b: { text?: string; state?: string }) =>
  call<AdminFeedbackDetail>(adminPatch, lena, { method: 'PATCH', id, body: b })
const counts = async (s: Session) =>
  (await call<{ entries: Record<string, number>; feedback: string }>(alertCounts, s, { method: 'GET' })).data

interface Item extends Record<string, unknown> {
  id: string
  subject: string
  ack_state: string
  body: Record<string, unknown> & { lines: unknown[] }
}
const items = async (teammateId = PRIYA): Promise<Item[]> => [
  ...(await t.db.execute<Item>(sql`
    SELECT id::text AS id, subject, ack_state, body FROM inbox_item
     WHERE recipient_teammate_id = ${teammateId}::uuid AND category = 'feedback-answered' ORDER BY created_at`)),
]
const audits = async (type: string) => [
  ...(await t.db.execute<{ actor: string | null; subject: string | null; payload: Record<string, unknown> }>(sql`
    SELECT actor_teammate_id::text AS actor, subject_id::text AS subject, payload FROM audit_event
     WHERE event_type = ${type} ORDER BY ts_recorded`)),
]
const count = async (table: string): Promise<number> =>
  Number([...(await t.db.execute<{ n: number }>(sql`SELECT count(*)::int AS n FROM ${sql.identifier(table)}`))][0]!.n)

beforeAll(async () => {
  t = await startTestDb()
  process.env.DATABASE_URL = t.url
  await t.db.insert(schema.region).values({ id: REGION, code: 'fb-r', displayName: 'FB' })
  await t.db.insert(schema.orgUnit).values({ id: UNIT, regionId: REGION, path: 'fb.unit', code: 'fb-unit', displayName: 'Unit', unitType: 'bu' })
  const person = (id: string, role: string, displayName: string) => ({
    id,
    role,
    displayName,
    entraOid: `oid-${id}`,
    email: `${displayName.split(' ')[0]!.toLowerCase()}@example.test`,
    regionId: REGION,
    orgUnitId: UNIT,
    signedInAt: new Date(),
  })
  await t.db.insert(schema.teammate).values([
    person(PRIYA, 'developer', 'Priya Iyer'),
    person(LEE, 'developer', 'Lee Tran'),
    person(LENA, 'platform-admin', 'Lena Fischer'),
    person(RAVI, 'admin', 'Ravi Region'),
    person(MONA, 'manager', 'Mona Manager'),
    person(FINN, 'developer', 'Finn Finance'),
    person(OPAL, 'developer', 'Opal Finops'),
  ])
  await t.db.execute(sql`
    INSERT INTO report_access_grant (teammate_id, permission, granted_by)
    VALUES (${FINN}::uuid, 'finance', ${LENA}::uuid), (${OPAL}::uuid, 'finops', ${LENA}::uuid)`)
}, 180_000)

afterAll(async () => {
  await stopTestDb(t)
}, 30_000)

beforeEach(async () => {
  await t.db.execute(sql`DELETE FROM feedback`)
  await t.db.execute(sql`DELETE FROM feedback_setting`)
  await t.db.execute(sql`DELETE FROM alert_condition`)
  await t.db.execute(sql`DELETE FROM alert_notice`)
  await t.db.execute(sql`DELETE FROM inbox_item`)
})

describe('sending', () => {
  it('stores what was sent with the role, version and browser the server saw', async () => {
    const ua = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/143.0.0.0 Safari/537.36 Edg/143.0.0.0'
    const r = await call<{ feedback: MyFeedback }>(send, priya, { body: body(), ua })
    expect(r.status).toBe(201)
    expect(r.data.feedback).toMatchObject({ state: 'new', kind: 'wrong', page_name: 'My usage', has_picture: false, has_issue: false, messages: [] })
    expect(await detail(r.data.feedback.id)).toMatchObject({
      sender: 'Priya Iyer',
      sender_role: 'developer',
      page_path: '/usage',
      app_version: '1.0.15',
      browser: 'Edge 143',
    })
  })

  it.each([['role', 'platform-admin'], ['browser', 'Other 1'], ['app_version', '9.9.9'], ['state', 'fixed']])(
    'refuses a body that names its own %s',
    async (key, value) => {
      expect((await call(send, priya, { body: body({ [key]: value }) })).status).toBe(400)
    },
  )

  it.each(['/usage?person=lee', '/usage#lee', '//elsewhere.test/x', 'https://elsewhere.test', '/a\u0000b'])('refuses the page address %j', async (page_path) => {
    expect((await call(send, priya, { body: body({ page_path }) })).status).toBe(400)
  })

  it('keeps markup and scripts exactly as typed', async () => {
    const text = '<script>alert(1)</script>\n<b>bold</b> & "quotes" ![x](y) 1 < 2'
    const id = await sent({ text })
    expect((await detail(id)).text).toBe(text)
    expect((await mine()).items[0]!.text).toBe(text)
    expect((await mine()).items[0]!.name).toBe('<script>alert(1)</script>')
  })

  it('refuses the eleventh of a day, and two sent at once cannot both be the tenth', async () => {
    for (let i = 1; i < FEEDBACK_PER_DAY; i++) await sent({ text: `Number ${i}` })
    expect((await mine()).left_today).toBe(1)
    const held = await t.client.reserve()
    // why(invariant): inserts wait on this lock and counts do not, so every send has counted, or waits to, before one can store.
    await held`BEGIN`
    await held`LOCK TABLE feedback IN SHARE MODE`
    const sends = Promise.all([1, 2, 3].map((n) => call(send, priya, { body: body({ text: `At once ${n}` }) })))
    await vi.waitFor(async () => {
      const [w] = await held<{ n: number }[]>`SELECT count(*)::int AS n FROM pg_locks WHERE NOT granted`
      expect(w!.n).toBe(3)
    }, { timeout: 10_000, interval: 20 })
    await held`COMMIT`
    held.release()
    const both = await sends
    expect(both.map((r) => r.status).sort()).toEqual([201, 429, 429])
    expect((await mine()).left_today).toBe(0)
    expect((await call(send, lee, { body: body() })).status).toBe(201)
    await t.db.execute(sql`UPDATE feedback SET created_at = created_at - interval '1 day' WHERE teammate_id = ${PRIYA}::uuid`)
    expect((await call(send, priya, { body: body() })).status).toBe(201)
  })
})

describe('pictures', () => {
  it('is refused while pictures are off, and nothing is stored', async () => {
    expect((await call(send, priya, { body: body({ picture: picture() }) })).status).toBe(403)
    expect(await count('feedback')).toBe(0)
  })

  it.each([
    ['a PNG called a JPEG', { type: 'image/jpeg', base64: Buffer.from('89504e470d0a1a0a0000000d', 'hex').toString('base64') }],
    ['a JPEG called WebP', { type: 'image/webp', base64: jpeg().toString('base64') }],
    ['a type that is not a picture', { type: 'text/html', base64: jpeg().toString('base64') }],
    ['text that is not base64', { type: 'image/jpeg', base64: `${jpeg().toString('base64')}!!` }],
    ['one byte too many', { type: 'image/jpeg', base64: jpeg(FEEDBACK_PICTURE_MAX_BYTES + 1).toString('base64') }],
  ])('refuses %s', async (_what, p) => {
    await settings({ pictures: true })
    expect((await call(send, priya, { body: body({ picture: p }) })).status).toBe(400)
    expect(await count('feedback')).toBe(0)
  })

  it('shows the admin the stored bytes, and writes one audit row each time', async () => {
    await settings({ pictures: true })
    const bytes = jpeg(500)
    const id = await sent({ picture: picture(bytes) })
    const before = (await audits('feedback-picture-shown')).length
    for (const n of [1, 2]) {
      const r = await call<Buffer>(adminPicture, lena, { id })
      expect(r.status).toBe(200)
      expect(Buffer.compare(r.data, bytes)).toBe(0)
      expect(r.headers).toMatchObject({ 'content-type': 'image/jpeg', 'cache-control': 'no-store', 'x-content-type-options': 'nosniff' })
      const rows = await audits('feedback-picture-shown')
      expect(rows).toHaveLength(before + n)
      expect(rows.at(-1)).toEqual({ actor: LENA, subject: id, payload: {} })
    }
  })

  it('answers 404 and writes no audit row when there is none', async () => {
    const id = await sent()
    const before = (await audits('feedback-picture-shown')).length
    expect((await call(adminPicture, lena, { id })).status).toBe(404)
    expect(await audits('feedback-picture-shown')).toHaveLength(before)
  })

  it('takes a 1 MB picture over HTTP, under the request limit every route has', async () => {
    await settings({ pictures: true })
    const app = createApp()
    app.use(eventHandler((event: H3Event) => enforceBodyLimit(event)))
    app.use(eventHandler((event: H3Event) => injectTestSession(event, priya)))
    app.use(createRouter().post('/api/v1/me/feedback', send))
    const server: Server = createServer(toNodeListener(app))
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r))
    try {
      const payload = JSON.stringify(body({ text: '\u0901'.repeat(2000), picture: picture(jpeg(FEEDBACK_PICTURE_MAX_BYTES)) }))
      const status = await new Promise<number>((resolve, reject) => {
        const req = request(
          {
            host: '127.0.0.1',
            port: (server.address() as AddressInfo).port,
            method: 'POST',
            path: '/api/v1/me/feedback',
            headers: { 'content-type': 'application/json', 'content-length': Buffer.byteLength(payload) },
          },
          (res) => {
            res.resume()
            res.on('end', () => resolve(res.statusCode!))
          },
        )
        req.on('error', reject)
        req.end(payload)
      })
      expect(status).toBe(201)
      expect(await count('feedback_picture')).toBe(1)
    } finally {
      await new Promise<void>((r) => server.close(() => r()))
    }
  })
})

describe('who may', () => {
  const others: Array<[string, Session]> = [
    ['a region admin', session(RAVI, 'admin', 'Ravi Region')],
    ['a finance grant holder', session(FINN, 'developer', 'Finn Finance')],
    ['a FinOps grant holder', session(OPAL, 'developer', 'Opal Finops')],
    ['a manager', session(MONA, 'manager', 'Mona Manager')],
    ['a teammate, the sender', priya],
  ]
  it.each(others)('%s gets 403 from every admin route, and nothing changes', async (_who, s) => {
    await settings({ pictures: true, repository: REPO })
    const id = await sent({ picture: picture() })
    const shown = (await audits('feedback-picture-shown')).length
    const results = await Promise.all([
      call(adminList, s, { method: 'GET' }),
      call(adminGet, s, { method: 'GET', id }),
      call(adminPatch, s, { method: 'PATCH', id, body: { state: 'fixed' } }),
      call(adminIssue, s, { method: 'PUT', id, body: { url: `${REPO}/issues/1` } }),
      call(adminPicture, s, { id }),
      call(settingsGet, s, { method: 'GET' }),
      call(settingsPut, s, { method: 'PUT', body: { enabled: false, pictures: false, repository: null } }),
    ])
    expect(results.map((r) => r.status)).toEqual([403, 403, 403, 403, 403, 403, 403])
    expect(await detail(id)).toMatchObject({ state: 'new', issue_url: null })
    expect(await audits('feedback-picture-shown')).toHaveLength(shown)
  })

  it("nobody reads, writes under or deletes another person's feedback by its id", async () => {
    const id = await sent()
    expect((await mine(lee)).items).toEqual([])
    expect((await call(writeBack, lee, { id, body: { text: 'Mine now' } })).status).toBe(404)
    expect((await call(mineDelete, lee, { method: 'DELETE', id })).status).toBe(404)
    expect((await detail(id)).messages).toEqual([])
  })

  it('an unknown id is a 404 and a malformed one a 400', async () => {
    expect((await call(adminGet, lena, { method: 'GET', id: NOBODY })).status).toBe(404)
    expect((await call(adminGet, lena, { method: 'GET', id: 'x' })).status).toBe(400)
  })

  it('while acting as somebody else every sender route refuses and there is no button', async () => {
    const id = await sent()
    const acting: Session = { ...priya, impersonatorOid: 'oid-of-the-real-person', impersonatorEmail: 'real@example.test' }
    expect((await call(send, acting, { body: body() })).status).toBe(403)
    expect((await call(writeBack, acting, { id, body: { text: 'x' } })).status).toBe(403)
    expect((await call(mineDelete, acting, { method: 'DELETE', id })).status).toBe(403)
    expect((await call(mineGet, acting, { method: 'GET' })).status).toBe(403)
    expect(await count('feedback')).toBe(1)
    expect((await counts(acting)).feedback).toBe('none')
    expect((await counts(priya)).feedback).toBe('send')
  })

  it('a request from another site is refused', async () => {
    const e = routeEvent({ method: 'POST', session: priya, body: body() })
    const req = e.node.req as unknown as { headers: Record<string, string> }
    const headers = { ...req.headers, origin: 'https://elsewhere.test' }
    Object.defineProperty(req, 'headers', { get: () => headers })
    await expect(send(e as never)).rejects.toMatchObject({ statusCode: 403 })
    expect(await count('feedback')).toBe(0)
  })
})

describe('answers, states and the Inbox', () => {
  it('an answer and a state in one step reach the sender in one notice, and leave the admins count', async () => {
    const id = await sent()
    expect((await counts(lena)).entries['admin-feedback']).toBe(1)
    expect((await counts(session(RAVI, 'admin', 'Ravi Region'))).entries['admin-feedback']).toBeUndefined()

    const r = await answer(id, { text: 'GitHub sends the last two days late.', state: 'noted' })
    expect(r.data).toMatchObject({ state: 'noted', messages: [{ from: 'admin', author: 'Lena Fischer', text: 'GitHub sends the last two days late.' }] })
    expect((await counts(lena)).entries['admin-feedback']).toBeUndefined()
    const [item, ...more] = await items()
    expect(more).toEqual([])
    expect(item).toMatchObject({
      subject: 'Lena answered your feedback',
      ack_state: 'unread',
      body: { href: `/?feedback=${id}`, answer: 'GitHub sends the last two days late.', state: 'noted', relatedEntityId: id },
    })
    expect((await call<{ items: unknown[] }>(inboxGet, priya, { method: 'GET', query: {} })).data.items).toHaveLength(1)
    expect((await audits('feedback-answered')).at(-1)).toEqual({ actor: LENA, subject: id, payload: {} })
    expect((await audits('feedback-state-set')).at(-1)).toEqual({ actor: LENA, subject: id, payload: { from: 'new', to: 'noted' } })
  })

  it('a later answer or state replaces the notice and makes it unread, also after the person closed it', async () => {
    const id = await sent()
    await answer(id, { text: 'First answer' })
    for (const ack_state of ['read', 'dismissed']) {
      const [item] = await items()
      await call(inboxPatch, priya, { method: 'PATCH', id: item!.id, body: { ack_state } })
      await answer(id, { text: `After ${ack_state}` })
      const now = await items()
      expect(now.map((i) => [i.ack_state, i.body.answer, i.body.lines.length])).toEqual([['unread', `After ${ack_state}`, 1]])
    }
    await answer(id, { state: 'fixed' })
    expect((await items()).map((i) => i.subject)).toEqual(['Lena set your feedback to Fixed'])
  })

  it('an id in capitals is the same feedback: its messages show, and it leaves the admins count', async () => {
    const id = await sent()
    const r = await call<AdminFeedbackDetail>(adminPatch, lena, { method: 'PATCH', id: id.toUpperCase(), body: { text: 'Complete now.', state: 'noted' } })
    expect(r.status).toBe(200)
    expect(r.data.messages.map((m) => m.text)).toEqual(['Complete now.'])
    const [open] = await t.db.execute<{ n: number }>(sql`
      SELECT count(*)::int AS n FROM alert_condition WHERE kind = 'feedback-new' AND subject_key = ${`feedback:${id}`} AND cleared_at IS NULL`)
    expect(open!.n).toBe(0)
  })

  it('two pieces of feedback are two lines, and deleting one leaves the other', async () => {
    const a = await sent({ text: 'About apples' })
    const b = await sent({ text: 'About pears' })
    await answer(a, { text: 'Apples answered' })
    await answer(b, { text: 'Pears answered' })
    expect((await items()).map((i) => [i.subject, i.body.lines.length])).toEqual([['2 answers to your feedback', 2]])
    await call(mineDelete, priya, { method: 'DELETE', id: a })
    const left = await items()
    expect(left).toHaveLength(1)
    expect(left[0]!.subject).toBe('Lena answered your feedback')
    expect(JSON.stringify(left[0]!.body)).toContain('Pears answered')
    expect(JSON.stringify(left[0]!.body)).not.toMatch(/apples/i)
  })

  it('setting the state it has already says nothing to anybody', async () => {
    const id = await sent()
    const before = (await audits('feedback-state-set')).length
    expect((await answer(id, { state: 'new' })).status).toBe(200)
    expect(await items()).toEqual([])
    expect(await audits('feedback-state-set')).toHaveLength(before)
  })

  it.each(['noted', 'fixed', 'not-planned'])('writing back on a %s one opens it as New and counts it again', async (state) => {
    const id = await sent()
    await answer(id, { state })
    const r = await call<{ feedback: MyFeedback }>(writeBack, priya, { id, body: { text: 'It is back' } })
    expect(r.status).toBe(201)
    expect(r.data.feedback).toMatchObject({ state: 'new', messages: [{ from: 'me', author: 'Priya Iyer', text: 'It is back' }] })
    expect((await detail(id)).messages[0]!.from).toBe('sender')
    expect((await counts(lena)).entries['admin-feedback']).toBe(1)
  })

  it('sending and writing back write an audit row each, without the text', async () => {
    const id = await sent({ text: 'nobody should read this in a log' })
    expect((await audits('feedback-sent')).at(-1)).toEqual({ actor: PRIYA, subject: id, payload: { kind: 'wrong', picture: false } })
    await call(writeBack, priya, { id, body: { text: 'nor this' } })
    expect((await audits('feedback-written-back')).at(-1)).toEqual({ actor: PRIYA, subject: id, payload: { from: 'new' } })
  })

  it('lists New first, by state, with the count of New ones', async () => {
    const a = await sent({ text: 'A' })
    const b = await sent({ text: 'B' })
    const c = await sent({ text: 'C' })
    await answer(b, { state: 'noted' })
    await answer(c, { state: 'not-planned' })
    const list = async (state: string) => (await call<AdminFeedbackList>(adminList, lena, { method: 'GET', query: { state } })).data
    expect((await list('all')).items.map((i) => i.id)).toEqual([a, c, b])
    expect(await list('closed')).toMatchObject({ total: 1, new_count: 1, items: [{ id: c, state: 'not-planned' }] })
    expect((await list('new')).items.map((i) => i.id)).toEqual([a])
    expect((await list('noted')).items.map((i) => i.id)).toEqual([b])
  })
})

describe('the GitHub issue', () => {
  it('has no draft without a repository; with one it leaves out the picture, the name and every address', async () => {
    await settings({ pictures: true })
    const p = picture()
    const id = await sent({
      text: 'Priya Iyer (priya.iyer@example.test) sees\na wrong amount, ask PRIYA  IYER or lee@example.test',
      page_name: 'Priya Iyer usage',
      picture: p,
    })
    expect((await detail(id)).issue_draft).toBeNull()
    await settings({ pictures: true, repository: REPO })
    const draft = (await detail(id)).issue_draft!
    expect(draft.repository).toBe(REPO)
    expect(draft.title).toBe('[removed] ([removed]) sees')
    const all = `${draft.title}\n${draft.body}`
    expect(all).not.toMatch(/priya|iyer|@/i)
    expect(all).not.toContain(p.base64)
    expect(draft.body).toContain('Something is wrong')
    expect(draft.body).toContain('/usage')
    expect(draft.body).toContain('version 1.0.15')
    expect(draft.body).toContain(`http://localhost:3450/admin/feedback?feedback=${id}`)
  })

  it('takes an issue of the set repository only; the sender learns that there is one, not where', async () => {
    const id = await sent()
    const set = (url: string | null) => call<AdminFeedbackDetail>(adminIssue, lena, { method: 'PUT', id, body: { url } })
    expect((await set(`${REPO}/issues/1`)).status).toBe(400)
    await settings({ repository: REPO })
    for (const bad of [
      'https://github.com/other-org/tokenscope-feedback/issues/1',
      'https://github.example.test/Example-Org/tokenscope-feedback/issues/1',
      `${REPO}/pull/1`,
    ]) {
      expect((await set(bad)).status, bad).toBe(400)
    }
    expect((await detail(id)).issue_url).toBeNull()
    expect((await set('https://github.com/example-org/TokenScope-Feedback/issues/12')).data.issue_url).toBe(`${REPO}/issues/12`)
    expect((await audits('feedback-issue-set')).at(-1)).toMatchObject({ actor: LENA, subject: id, payload: { set: true } })
    const own = (await mine()).items[0]!
    expect(own.has_issue).toBe(true)
    expect(JSON.stringify(own)).not.toContain('github.com')
    expect((await set(null)).data.issue_url).toBeNull()
  })
})

describe('settings', () => {
  it('starts with sending on, pictures off and no repository, and records each change', async () => {
    expect((await call(settingsGet, lena, { method: 'GET' })).data).toEqual({ enabled: true, pictures: false, repository: null, issues: false, app_id: null })
    await settings({ pictures: true, repository: `${REPO}.git` })
    expect((await call(settingsGet, lena, { method: 'GET' })).data).toEqual({ enabled: true, pictures: true, repository: REPO, issues: false, app_id: null })
    expect((await audits('feedback-settings-updated')).at(-1)!.payload).toEqual({
      before: { enabled: true, pictures: false, repository: null, issues: false, app_id: null },
      after: { enabled: true, pictures: true, repository: REPO, issues: false, app_id: null },
    })
  })

  it.each(['https://github.com/../x', 'http://github.com/a/b', 'https://github.com/a', 'https://github.com/a/b/issues', 'https://u:p@github.com/a/b'])(
    'refuses the repository %s',
    async (repository) => {
      expect((await settings({ repository })).status).toBe(400)
    },
  )

  it('when off, nothing new is taken, and who sent some can still read and delete it', async () => {
    const id = await sent()
    await settings({ enabled: false })
    expect((await call(send, priya, { body: body() })).status).toBe(403)
    expect((await call(writeBack, priya, { id, body: { text: 'x' } })).status).toBe(403)
    expect((await counts(priya)).feedback).toBe('read')
    expect((await counts(lee)).feedback).toBe('none')
    expect(await mine()).toMatchObject({ can_send: false, items: [{ id }] })
    expect((await call(mineDelete, priya, { method: 'DELETE', id })).status).toBe(204)
    expect((await counts(priya)).feedback).toBe('none')
  })
})

describe('keeping and deleting', () => {
  const nothingLeft = async () => {
    expect(await count('feedback')).toBe(0)
    expect(await count('feedback_message')).toBe(0)
    expect(await count('feedback_picture')).toBe(0)
    expect(await count('alert_notice')).toBe(0)
    expect(await items()).toEqual([])
    expect((await counts(lena)).entries['admin-feedback']).toBeUndefined()
  }

  it('deleting takes the text, messages, picture, notice and count, and says so in the audit log without the text', async () => {
    await settings({ pictures: true })
    const id = await sent({ picture: picture(), text: 'A sentence nobody should find again' })
    await answer(id, { text: 'An answer nobody should find again' })
    expect((await call(mineDelete, priya, { method: 'DELETE', id })).status).toBe(204)
    await nothingLeft()
    expect((await audits('feedback-deleted')).at(-1)).toEqual({ actor: PRIYA, subject: id, payload: { state: 'new' } })
    const traces = await t.db.execute(sql`
      SELECT 1 FROM audit_event WHERE payload::text LIKE '%nobody should find%'
      UNION ALL SELECT 1 FROM alert_condition WHERE facts::text LIKE '%nobody should find%'`)
    expect([...traces]).toEqual([])
  })

  it('the notice is gone too when the person had closed it and the notice itself was already swept', async () => {
    const id = await sent()
    await answer(id, { text: 'Kept in a closed item' })
    await call(inboxPatch, priya, { method: 'PATCH', id: (await items())[0]!.id, body: { ack_state: 'dismissed' } })
    await t.db.execute(sql`UPDATE alert_notice SET gone_at = now() - interval '100 days'`)
    await sweepOldAlerts(t.db)
    expect(await count('alert_notice')).toBe(0)
    expect(JSON.stringify(await items())).toContain('Kept in a closed item')
    await call(mineDelete, priya, { method: 'DELETE', id })
    await nothingLeft()
  })

  it('by age: pictures after 90 days, closed feedback 90 days after it closed, Noted feedback stays', async () => {
    await settings({ pictures: true })
    const noted = await sent({ text: 'Noted', picture: picture() })
    const fixed = await sent({ text: 'Fixed' })
    const dropped = await sent({ text: 'Not planned' })
    const reopened = await sent({ text: 'Reopened' })
    await answer(noted, { state: 'noted' })
    await answer(fixed, { state: 'fixed', text: 'Done' })
    await answer(dropped, { state: 'not-planned' })
    await answer(reopened, { state: 'fixed' })
    await call(writeBack, priya, { id: reopened, body: { text: 'Again' } })
    const ids = async () => (await mine()).items.map((i) => i.id).sort()
    const purge = (days: number) =>
      runSoftPurge(t.db, new Date(Date.now() + days * DAY), {
        run: async () => ({ enabled: false, retentionMonths: 13, refused: null, cutoff: null, eligible: 0, removed: 0 }),
      })
    const rows = (await audits('feedback-purged')).length

    await t.db.execute(sql`UPDATE feedback SET created_at = created_at - interval '60 days' WHERE id IN (${fixed}::uuid, ${dropped}::uuid)`)
    expect(await purge(89)).toMatchObject({ feedbackPicturesDeleted: 0, feedbackDeleted: 0 })
    expect(await ids()).toEqual([noted, fixed, dropped, reopened].sort())
    expect(await count('feedback_picture')).toBe(1)
    expect(await audits('feedback-purged')).toHaveLength(rows)

    expect(await purge(91)).toMatchObject({ feedbackPicturesDeleted: 1, feedbackDeleted: 2 })
    expect(await ids()).toEqual([noted, reopened].sort())
    expect((await detail(noted)).has_picture).toBe(false)
    expect(JSON.stringify(await items())).not.toMatch(new RegExp(`${fixed}|${dropped}`))
    expect((await audits('feedback-purged')).at(-1)).toMatchObject({ actor: null, payload: { pictures: 1, feedback: 2 } })
    expect(await purge(91)).toMatchObject({ feedbackPicturesDeleted: 0, feedbackDeleted: 0 })
  })

  it('with the person: their feedback, messages, picture and notice go', async () => {
    await settings({ pictures: true })
    const gone = '9a1e0000-0000-4000-8000-0000000fb021'
    await t.db.insert(schema.teammate).values({
      id: gone, entraOid: 'oid-gone', email: 'gone@example.test', displayName: 'Gone Person', role: 'developer', regionId: REGION, orgUnitId: UNIT,
    })
    const s = session(gone, 'developer', 'Gone Person')
    const id = await sent({ picture: picture() }, s)
    await answer(id, { text: 'Hello' })
    await t.db.execute(sql`UPDATE inbox_item SET ack_state = 'resolved' WHERE recipient_teammate_id = ${gone}::uuid`)
    await t.db.execute(sql`UPDATE alert_notice SET gone_at = now()`)
    await t.db.execute(sql`UPDATE teammate SET signed_in_at = NULL, joined_at = now() - interval '3 years' WHERE id = ${gone}::uuid`)
    await t.db.execute(sql`INSERT INTO directory_roster_read (singleton, read_at) VALUES (true, now()) ON CONFLICT (singleton) DO UPDATE SET read_at = now()`)
    const run = await runPersonalFieldRemoval(t.db, { enabled: true, retentionMonths: 13, emailKeyFor: (e) => `key-${e}` })
    expect(run.removed).toBe(1)
    await nothingLeft()
    expect(await items(gone)).toEqual([])
  })
})
