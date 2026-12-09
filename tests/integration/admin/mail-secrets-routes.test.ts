// @vitest-environment node
import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach, vi } from 'vitest'
import { createHash } from 'node:crypto'
import { startTestDb, stopTestDb, type TestDb } from '../helpers/db'
import { routeEvent } from '../helpers/route-event'
import * as schema from '../../../drizzle/schema'
import { reportCondition } from '../../../server/alerts'
import type { Session } from '../../../server/utils/auth'

vi.mock('@azure/identity', () => ({
  ManagedIdentityCredential: class {
    constructor(private o?: { clientId?: string }) {}
    async getToken() {
      return { token: `tok-${this.o?.clientId ?? 'default'}` }
    }
  },
}))

const transports: Array<{ pass: string; user: string }> = []
const sentMail: Array<{ to: string; headers: Record<string, string> }> = []
let sendError: unknown = null
vi.mock('nodemailer', () => ({
  createTransport: (o: { auth: { user: string; pass: string } }) => {
    transports.push({ pass: o.auth.pass, user: o.auth.user })
    return {
      sendMail: async (m: { to: string; headers: Record<string, string> }) => {
        if (sendError) throw sendError
        sentMail.push({ to: m.to, headers: m.headers })
        return { messageId: `m-${sentMail.length}` }
      },
      close() {},
    }
  },
}))

const { runAlertMail } = await import('../../../server/alerts/mail/run')
const { resolveMailStatus } = await import('../../../server/alerts/mail/settings')
const { stopToken, verifyStopToken } = await import('../../../server/alerts/mail/stop-link')
const { clearPresenceCache } = await import('../../../server/secrets/vault')
const { default: mailGet } = await import('../../../server/api/v1/admin/mail.get')
const { default: mailPut } = await import('../../../server/api/v1/admin/mail.put')
const { default: mailTest } = await import('../../../server/api/v1/admin/mail/test.post')
const { default: secretsGet } = await import('../../../server/api/v1/admin/secrets.get')
const { default: secretPut } = await import('../../../server/api/v1/admin/secrets/[name].put')
const { default: writerDiag } = await import('../../../server/api/v1/admin/diagnostics/secret-writer.post')
const { default: stopGet } = await import('../../../server/api/v1/mail/stop.get')
const { default: stopPost } = await import('../../../server/api/v1/mail/stop.post')
const { default: prefsGet } = await import('../../../server/api/v1/me/mail-preferences.get')

const PW1 = 'first-Relay-Password-111'
const PW2 = 'second-Relay-Password-222'
const PASTED_STOP = 'pasted-stop-link-key-0123456789-abcdef-XYZ'
const OLD_STOP = 'o'.repeat(40)
const ALL_VALUES = [PW1, PW2, PASTED_STOP, OLD_STOP]

let t: TestDb
const ids = {} as Record<'region' | 'unit' | 'platform' | 'platform2' | 'regionAdmin' | 'member' | 'reader' | 'readerThing', string>

interface Stored { value: string; version: string; updated: number; tags: Record<string, string> }
const vault = new Map<string, Stored>()
let vaultDown = false
let versionCounter = 0
const vaultCalls: Array<{ method: string; name: string; auth: string }> = []

async function clearTestMailRate() {
  await t.client.begin(async (tx) => {
    await tx`ALTER TABLE audit_event DISABLE TRIGGER audit_event_no_update`
    await tx`DELETE FROM audit_event WHERE event_type = 'mail-test-sent'`
    await tx`ALTER TABLE audit_event ENABLE TRIGGER audit_event_no_update`
  })
}

function resetVault() {
  vault.clear()
  versionCounter = 0
  vault.set('mail-stop-link-secret', { value: OLD_STOP, version: 'v0', updated: 1_700_000_000, tags: { 'tokenscope-set-by': 'deploy-generated' } })
  vault.set('mail-smtp-password', { value: '', version: 'p0', updated: 1_700_000_000, tags: { 'tokenscope-state': 'unset' } })
}
function bundle(name: string, s: Stored) {
  return { value: s.value, id: `https://kv.test/secrets/${name}/${s.version}`, attributes: { updated: s.updated, enabled: true }, tags: s.tags }
}

let logged = ''
const restore: Array<() => void> = []
function captureLogs() {
  for (const k of ['log', 'info', 'warn', 'error', 'debug'] as const) {
    const orig: unknown = Reflect.get(console, k)
    Reflect.set(console, k, (...a: unknown[]) => { logged += `${JSON.stringify(a)}\n` })
    restore.push(() => Reflect.set(console, k, orig))
  }
  for (const s of [process.stdout, process.stderr]) {
    const orig = s.write.bind(s)
    s.write = ((c: unknown, ...r: unknown[]) => { logged += String(c); return (orig as (...x: unknown[]) => boolean)(c, ...r) }) as typeof s.write
    restore.push(() => { s.write = orig as typeof s.write })
  }
}

beforeAll(async () => {
  t = await startTestDb()
  process.env.DATABASE_URL = t.url
  const [r] = await t.db.insert(schema.region).values({ code: 'ms', displayName: 'MS' }).returning()
  ids.region = r!.id
  const [u] = await t.db.insert(schema.orgUnit).values({ regionId: r!.id, path: 'ms', code: 'ms-bu', displayName: 'BU', unitType: 'bu', isCostOwningUnit: true }).returning()
  ids.unit = u!.id
  const mk = async (oid: string, role: string) =>
    (await t.db.insert(schema.teammate).values({ entraOid: oid, email: `${oid}@db.test`, displayName: oid, role, regionId: r!.id, orgUnitId: u!.id, signedInAt: new Date() }).returning())[0]!.id
  ids.platform = await mk('ms-platform', 'platform-admin')
  ids.platform2 = await mk('ms-platform2', 'platform-admin')
  ids.regionAdmin = await mk('ms-ra', 'admin')
  ids.member = await mk('ms-member', 'developer')
  ids.reader = await mk('ms-reader', 'manager')
  // why(invariant): a queued summary is sent only if its recorded items are visible to the recipient, so the reader's summaries carry a closed item on a project they manage.
  const [proj] = await t.db.insert(schema.project).values({ code: 'MS-READER', codeHash: 'h-ms-reader', displayName: 'Reader project', type: 'billable', regionId: r!.id, costOwningUnitId: u!.id }).returning()
  await t.client`
    INSERT INTO project_assignment (project_id, teammate_id, effective, role)
    VALUES (${proj!.id}::uuid, ${ids.reader}::uuid, tstzrange(now() - interval '30 days', NULL), 'manager')`
  await reportCondition(t.db, 'over-budget', { key: 'ms-reader-thing', projectId: proj!.id, regionId: r!.id }, { line: 'Reader thing' })
  ids.readerThing = (await t.client<{ id: string }[]>`
    UPDATE alert_condition SET cleared_at = now() WHERE subject_key = 'ms-reader-thing' RETURNING id::text AS id`)[0]!.id
}, 180_000)

afterAll(async () => {
  await stopTestDb(t)
}, 30_000)

beforeEach(async () => {
  resetVault()
  vaultDown = false
  logged = ''
  transports.length = 0
  sentMail.length = 0
  sendError = null
  vaultCalls.length = 0
  clearPresenceCache()
  Object.assign(process.env, {
    AZURE_KEYVAULT_URL: 'https://kv.test/',
    AZURE_CLIENT_ID: 'reader-id',
    NUXT_SECRET_WRITER_CLIENT_ID: 'writer-id',
    APP_PUBLIC_ORIGIN: 'http://localhost:3450',
  })
  vi.stubGlobal('fetch', async (url: string, init: RequestInit) => {
    if (vaultDown) throw new Error('vault down')
    const name = new URL(url).pathname.split('/').pop()!
    const auth = String((init.headers as Record<string, string>).Authorization)
    const method = String(init.method)
    vaultCalls.push({ method, name, auth })
    const j = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } })
    if (method === 'PUT') {
      if (auth !== 'Bearer tok-writer-id' || !vault.has(name)) return j(403, { error: { code: 'Forbidden' } })
      const b = JSON.parse(String(init.body)) as { value: string; tags: Record<string, string> }
      const s: Stored = { value: b.value, version: `v${++versionCounter}`, updated: 1_800_000_000 + versionCounter, tags: b.tags }
      vault.set(name, s)
      return j(200, bundle(name, s))
    }
    if (auth !== 'Bearer tok-reader-id') return j(403, { error: { code: 'Forbidden' } })
    const s = vault.get(name)
    return s ? j(200, bundle(name, s)) : j(404, { error: { code: 'SecretNotFound' } })
  })
})
afterEach(() => {
  vi.unstubAllGlobals()
  while (restore.length) restore.pop()!()
})

const sess = (id: string, role: Session['role'], extra: Partial<Session> = {}): Session =>
  ({ teammateId: id, email: `lying-${id}@session.test`, displayName: id, role, regionId: ids.region, orgPath: 'ms', issuedAt: new Date().toISOString(), ...extra }) as Session
const platform = () => sess(ids.platform, 'platform-admin')

const SETTINGS = {
  route: 'smtp', smtpHost: 'smtp.example.com', smtpPort: 587, smtpUsername: 'relay-acct', acsEndpoint: '',
  fromAddress: 'alerts@example.com', fromName: 'TokenScope', dailyLimit: null, summaryHourUtc: 21, weeklyDay: 0,
}
const saveSettings = (over: Record<string, unknown> = {}) =>
  mailPut(routeEvent({ method: 'PUT', session: platform(), body: { ...SETTINGS, ...over } }) as never) as Promise<Record<string, unknown>>
const putSecret = (name: string, body: unknown, s: Session = platform()) =>
  secretPut(routeEvent({ method: 'PUT', session: s, params: { name }, body }) as never) as Promise<Record<string, unknown>>
const audits = (type: string) =>
  t.client<{ payload: Record<string, unknown>; actor: string | null }[]>`
    SELECT payload, actor_teammate_id::text AS actor FROM audit_event WHERE event_type = ${type} ORDER BY ts_recorded, id`

async function queueSummary(teammateId: string, period: string, key: string) {
  const since = new Date('2026-11-01T00:00:00.123Z')
  await t.client`
    INSERT INTO alert_mail_preference (teammate_id, summary, summary_since) VALUES (${teammateId}::uuid, 'daily', ${since.toISOString()}::timestamptz)
    ON CONFLICT (teammate_id) DO UPDATE SET summary = 'daily', summary_since = EXCLUDED.summary_since`
  const token = stopToken(key, teammateId, 'summary', since, new Date())
  const url = `http://localhost:3450/api/v1/mail/stop?t=${encodeURIComponent(token)}`
  await t.client`
    INSERT INTO alert_mail_outbox (teammate_id, mail, period, subject, body_text, body_html, stop_what, unsubscribe_url, summary_things)
    VALUES (${teammateId}::uuid, 'summary', ${period}, 'S', ${`stop: ${url}`}, ${`<a href="${url}">x</a>`}, 'summary', ${url}, ARRAY[${ids.readerThing}]::text[])`
  return token
}
const clearQueue = async () => {
  await t.client`DELETE FROM alert_mail_outbox`
  await t.client`DELETE FROM alert_mail_preference`
}

describe('who may call them', () => {
  const calls: Array<[string, (s: Session) => Promise<unknown>]> = [
    ['GET /admin/mail', (s) => mailGet(routeEvent({ method: 'GET', session: s }) as never)],
    ['PUT /admin/mail', (s) => mailPut(routeEvent({ method: 'PUT', session: s, body: SETTINGS }) as never)],
    ['POST /admin/mail/test', (s) => mailTest(routeEvent({ method: 'POST', session: s, body: {} }) as never)],
    ['GET /admin/secrets', (s) => secretsGet(routeEvent({ method: 'GET', session: s }) as never)],
    ['PUT /admin/secrets/:name', (s) => secretPut(routeEvent({ method: 'PUT', session: s, params: { name: 'mail-smtp-password' }, body: { value: PW1 } }) as never)],
    ['POST /admin/diagnostics/secret-writer', (s) => writerDiag(routeEvent({ method: 'POST', session: s, body: {} }) as never)],
  ]

  it('a region admin and a member get 403 on every route, and nothing reaches the vault or the database', async () => {
    for (const [label, call] of calls) {
      await expect(call(sess(ids.regionAdmin, 'admin')), label).rejects.toMatchObject({ statusCode: 403 })
      await expect(call(sess(ids.member, 'developer')), label).rejects.toMatchObject({ statusCode: 403 })
    }
    expect(vaultCalls).toHaveLength(0)
    expect((await t.client`SELECT 1 FROM mail_settings`).length).toBe(0)
  })

  it('every route refuses while a persona override is active, even to a platform admin persona', async () => {
    const acting = sess(ids.platform, 'platform-admin', { impersonatorOid: 'real-admin-oid', impersonatorEmail: 'real@x.test' })
    for (const [label, call] of calls) {
      await expect(call(acting), label).rejects.toMatchObject({ statusCode: 403, data: { reason: 'persona-override' } })
    }
    expect(vaultCalls).toHaveLength(0)
    expect(sentMail).toHaveLength(0)
  })

  it('writes refuse a cross-origin request', async () => {
    const e = routeEvent({ method: 'PUT', session: platform(), body: SETTINGS }) as unknown as { node: { req: { headers: Record<string, string> } } }
    const h = e.node.req.headers
    Object.defineProperty(e.node.req, 'headers', { get: () => ({ ...h, origin: 'https://evil.example' }) })
    await expect(mailPut(e as never)).rejects.toMatchObject({ statusCode: 403 })
  })
})

describe('the Email card', () => {
  afterEach(async () => {
    await t.client`DELETE FROM mail_settings`
    for (const k of Object.keys(process.env).filter((k) => k.startsWith('NUXT_MAIL_'))) Reflect.deleteProperty(process.env, k)
  })

  it('shows the deployment settings until the first save, then the saved ones; the next resolve uses them', async () => {
    Object.assign(process.env, { NUXT_MAIL_ROUTE: 'smtp', NUXT_MAIL_SMTP_HOST: 'env-relay.example.com', NUXT_MAIL_SMTP_USERNAME: 'env-acct', NUXT_MAIL_FROM_ADDRESS: 'env@example.com' })
    const before = (await mailGet(routeEvent({ method: 'GET', session: platform() }) as never)) as Record<string, unknown>
    expect(before).toMatchObject({ source: 'deployment', settings: { smtpHost: 'env-relay.example.com' }, status: { state: 'incomplete', missing: ['password'] }, password: { set: false } })
    expect((await resolveMailStatus(t.db, { values: false })).status).toBe('incomplete')

    const saved = await saveSettings({ smtpHost: 'Saved-Relay.example.com', dailyLimit: 25 })
    expect(saved).toMatchObject({ source: 'admin', settings: { smtpHost: 'saved-relay.example.com', dailyLimit: 25 }, updatedBy: 'ms-platform' })
    await putSecret('mail-smtp-password', { value: PW1 })
    const s = await resolveMailStatus(t.db)
    expect(s).toMatchObject({ status: 'configured', dailyLimit: 25, relay: { host: 'saved-relay.example.com' } })
    const a = (await audits('mail-settings-updated')).at(-1)
    expect(a!.payload.changed).toEqual(expect.arrayContaining(['smtpHost', 'dailyLimit', 'smtpUsername']))
    expect(JSON.stringify(a!.payload)).not.toContain('saved-relay')
  })

  it('refuses a malformed save and saves "off" as a choice', async () => {
    await expect(saveSettings({ smtpPort: 25 })).rejects.toMatchObject({ statusCode: 400 })
    await expect(saveSettings({ smtpHost: 'https://x.example.com' })).rejects.toMatchObject({ statusCode: 400 })
    await expect(saveSettings({ dailyLimit: 0 })).rejects.toMatchObject({ statusCode: 400 })
    await expect(saveSettings({ summaryHourUtc: 24 })).rejects.toMatchObject({ statusCode: 400 })
    await expect(saveSettings({ secret: 'x' })).rejects.toMatchObject({ statusCode: 400 })
    expect((await t.client`SELECT 1 FROM mail_settings`).length).toBe(0)
    process.env.NUXT_MAIL_ROUTE = 'acs'
    expect(await saveSettings({ route: 'off' })).toMatchObject({ status: { state: 'off' } })
    expect((await resolveMailStatus(t.db)).status).toBe('not-configured')
  })

  it('names what is missing and, once complete, says when it last sent', async () => {
    expect(await saveSettings()).toMatchObject({ status: { state: 'incomplete', missing: ['password'] } })
    await putSecret('mail-smtp-password', { value: PW1 })
    expect(await mailGet(routeEvent({ method: 'GET', session: platform() }) as never)).toMatchObject({ status: { state: 'on', lastSentAt: null }, password: { set: true, lastSetBy: 'ms-platform' } })
  })

  it('with email off, a vault that cannot be read does not make the card "vault unreachable"', async () => {
    await saveSettings({ route: 'off' })
    vaultDown = true
    clearPresenceCache()
    expect(await mailGet(routeEvent({ method: 'GET', session: platform() }) as never)).toMatchObject({ status: { state: 'off' }, password: { set: false } })
  })

  it('says so when the vault cannot be reached, not "not configured"', async () => {
    await saveSettings()
    vaultDown = true
    clearPresenceCache()
    expect(await mailGet(routeEvent({ method: 'GET', session: platform() }) as never)).toMatchObject({ status: { state: 'vault-unreachable' } })
  })
})

describe('the Secrets card', () => {
  beforeEach(async () => { await saveSettings() })
  afterEach(async () => { await t.client`DELETE FROM mail_settings` })

  it('lists only the allow-listed secrets, with who set them and no value', async () => {
    const r = (await secretsGet(routeEvent({ method: 'GET', session: platform() }) as never)) as { writable: boolean; reason: string | null; secrets: Array<Record<string, unknown>> }
    expect(r).toMatchObject({ writable: true, reason: null })
    expect(r.secrets.map((s) => s.name)).toEqual(['mail-smtp-password', 'mail-stop-link-secret'])
    expect(r.secrets[0]).toMatchObject({ set: false, lastSetAt: null, lastSetBy: null, generatable: false })
    expect(r.secrets[1]).toMatchObject({ set: true, lastSetBy: 'deploy', generatable: true })
    expect(r.secrets[1]!.rotateWarning).toEqual(expect.any(String))
    expect(JSON.stringify(r)).not.toContain(OLD_STOP)
  })

  it('a name off the allow-list is 404 and never reaches the vault', async () => {
    vault.set('database-password', { value: 'db', version: 'd1', updated: 1, tags: {} })
    vaultCalls.length = 0
    await expect(putSecret('database-password', { value: 'x'.repeat(40) })).rejects.toMatchObject({ statusCode: 404 })
    expect(vaultCalls).toHaveLength(0)
    expect(vault.get('database-password')!.value).toBe('db')
  })

  it('set writes a new version with the writer identity, audits who and which version, and answers name and time only', async () => {
    const r = await putSecret('mail-smtp-password', { value: PW1 })
    expect(Object.keys(r).sort()).toEqual(['lastSetAt', 'name'])
    expect(vault.get('mail-smtp-password')).toMatchObject({ value: PW1, tags: { 'tokenscope-set-by': 'admin' } })
    expect(vaultCalls.filter((c) => c.method === 'PUT').every((c) => c.auth === 'Bearer tok-writer-id')).toBe(true)
    expect(vaultCalls.filter((c) => c.method === 'GET').every((c) => c.auth === 'Bearer tok-reader-id')).toBe(true)
    const a = (await audits('secret-set')).at(-1)
    expect(a).toMatchObject({ actor: ids.platform, payload: { name: 'mail-smtp-password', versionId: 'v1' } })
    await putSecret('mail-smtp-password', { value: PW2 })
    expect((await audits('secret-rotated')).at(-1)!.payload).toMatchObject({ versionId: 'v2' })
    const list = (await secretsGet(routeEvent({ method: 'GET', session: platform() }) as never)) as { secrets: Array<Record<string, unknown>> }
    expect(list.secrets[0]).toMatchObject({ set: true, lastSetBy: 'ms-platform' })
  })

  it('a version written outside TokenScope is shown as such', async () => {
    vault.set('mail-smtp-password', { value: PW1, version: 'x9', updated: 1_800_000_000, tags: {} })
    const list = (await secretsGet(routeEvent({ method: 'GET', session: platform() }) as never)) as { secrets: Array<Record<string, unknown>> }
    expect(list.secrets[0]).toMatchObject({ set: true, lastSetBy: 'outside' })
  })

  it('validates the body: stop key at least 32, generate only where the app can make a value, nothing else', async () => {
    await expect(putSecret('mail-stop-link-secret', { value: 'short' })).rejects.toMatchObject({ statusCode: 400 })
    await expect(putSecret('mail-smtp-password', { generate: true })).rejects.toMatchObject({ statusCode: 400 })
    await expect(putSecret('mail-smtp-password', { value: PW1, extra: 1 })).rejects.toMatchObject({ statusCode: 400 })
    await expect(putSecret('mail-smtp-password', {})).rejects.toMatchObject({ statusCode: 400 })
    expect(vaultCalls.filter((c) => c.method === 'PUT')).toHaveLength(0)
  })

  it('generate makes a 48-byte key on the server and never returns it', async () => {
    const r = await putSecret('mail-stop-link-secret', { generate: true })
    expect(Object.keys(r).sort()).toEqual(['lastSetAt', 'name'])
    const made = vault.get('mail-stop-link-secret')!.value
    expect(made).toMatch(/^[A-Za-z0-9_-]{64}$/)
    expect(JSON.stringify(r)).not.toContain(made)
    expect(JSON.stringify(await audits('secret-rotated'))).not.toContain(made)
  })

  it('without a writer identity it says secrets are set at deploy (409) and writes nothing', async () => {
    Reflect.deleteProperty(process.env, 'NUXT_SECRET_WRITER_CLIENT_ID')
    await expect(putSecret('mail-smtp-password', { value: PW1 })).rejects.toMatchObject({ statusCode: 409 })
    const r = (await secretsGet(routeEvent({ method: 'GET', session: platform() }) as never)) as { writable: boolean; reason: string }
    expect(r).toMatchObject({ writable: false, reason: 'no-writer' })
    expect(vaultCalls.filter((c) => c.method === 'PUT')).toHaveLength(0)
  })

  it('a refused write is a 502 naming the secret, rolls back the audit row, and is recorded as secret-write-failed', async () => {
    vault.delete('mail-smtp-password')
    const before = (await audits('secret-set')).length
    await expect(putSecret('mail-smtp-password', { value: PW1 })).rejects.toMatchObject({ statusCode: 502, data: { reason: 'vault-forbidden' } })
    expect((await audits('secret-set')).length).toBe(before)
    expect((await audits('secret-write-failed')).at(-1)!.payload).toMatchObject({ name: 'mail-smtp-password', status: 403 })
    expect((await audits('secret-write-started')).at(-1)!.payload).toEqual({ name: 'mail-smtp-password' })
  })

  it('the audit intent is committed before the write: a failing audit means no write at all', async () => {
    const before = vaultCalls.filter((c) => c.method === 'PUT').length
    await t.client`CREATE OR REPLACE FUNCTION audit_block_started() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN IF NEW.event_type = 'secret-write-started' THEN RAISE EXCEPTION 'blocked'; END IF; RETURN NEW; END $$`
    await t.client`CREATE TRIGGER audit_block_started BEFORE INSERT ON audit_event FOR EACH ROW EXECUTE FUNCTION audit_block_started()`
    try {
      await expect(putSecret('mail-smtp-password', { value: PW1 })).rejects.toBeTruthy()
    } finally {
      await t.client`DROP TRIGGER audit_block_started ON audit_event`
    }
    expect(vaultCalls.filter((c) => c.method === 'PUT').length).toBe(before)
    expect(vault.get('mail-smtp-password')!.value).toBe('')
  })

  it('a written secret whose outcome cannot be recorded still answers 200, recorded: false, with secret-set-unrecorded', async () => {
    await t.client`CREATE OR REPLACE FUNCTION audit_block_set() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN IF NEW.event_type IN ('secret-set','secret-rotated') THEN RAISE EXCEPTION 'blocked'; END IF; RETURN NEW; END $$`
    await t.client`CREATE TRIGGER audit_block_set BEFORE INSERT ON audit_event FOR EACH ROW EXECUTE FUNCTION audit_block_set()`
    try {
      const r = await putSecret('mail-stop-link-secret', { value: PASTED_STOP })
      expect(r).toMatchObject({ name: 'mail-stop-link-secret', recorded: false })
    } finally {
      await t.client`DROP TRIGGER audit_block_set ON audit_event`
    }
    expect(vault.get('mail-stop-link-secret')!.value).toBe(PASTED_STOP)
    expect((await audits('secret-set-unrecorded')).at(-1)!.payload).toMatchObject({ name: 'mail-stop-link-secret' })
    const list = (await secretsGet(routeEvent({ method: 'GET', session: platform() }) as never)) as { secrets: Array<Record<string, unknown>> }
    expect(list.secrets.find((x) => x.name === 'mail-stop-link-secret')).toMatchObject({ lastSetBy: 'ms-platform' })
    expect((await audits('secret-write-failed')).filter((a) => a.payload.name === 'mail-stop-link-secret')).toHaveLength(0)
  })

  it('a vault write that times out is recorded as outcome unknown, not as failed', async () => {
    const orig = globalThis.fetch
    vi.stubGlobal('fetch', (u: string, i: RequestInit) => (i.method === 'PUT' ? Promise.reject(new Error('timeout')) : orig(u, i)))
    await expect(putSecret('mail-stop-link-secret', { value: PASTED_STOP })).rejects.toMatchObject({ statusCode: 504, data: { reason: 'outcome-unknown', detail: 'The vault did not answer in time; the secret may have changed. Check Last set before trying again.' } })
    expect((await audits('secret-write-outcome-unknown')).at(-1)!.payload).toMatchObject({ name: 'mail-stop-link-secret', kind: 'unreachable' })
  })

  it('a refusal while reading what is there is a vault problem that does not blame the writer and records no write failure', async () => {
    const before = (await audits('secret-write-failed')).length
    const startedBefore = (await audits('secret-write-started')).length
    vaultDown = true
    await expect(putSecret('mail-stop-link-secret', { value: PASTED_STOP })).rejects.toMatchObject({ statusCode: 503, data: { reason: 'vault-unreachable' } })
    expect((await audits('secret-write-failed')).length).toBe(before)
    expect((await audits('secret-write-started')).length).toBe(startedBefore)
  })

  it('the writer self-check refuses a cross-origin request', async () => {
    const e = routeEvent({ method: 'POST', session: platform(), body: {} }) as unknown as { node: { req: { headers: Record<string, string> } } }
    const h = e.node.req.headers
    Object.defineProperty(e.node.req, 'headers', { get: () => ({ ...h, origin: 'https://evil.example' }) })
    await expect(writerDiag(e as never)).rejects.toMatchObject({ statusCode: 403 })
  })

  it('the writer self-check passes when the vault refuses the probes', async () => {
    const r = (await writerDiag(routeEvent({ method: 'POST', session: platform(), body: {} }) as never)) as { state: string; checks: unknown[] }
    expect(r.state).toBe('ok')
    expect(r.checks).toHaveLength(2)
  })
})

describe('no secret value is ever returned or logged', () => {
  it('not in any response, audit row or log line across set, rotate, generate, list, view and test', async () => {
    captureLogs()
    const bodies: unknown[] = []
    bodies.push(await saveSettings())
    bodies.push(await putSecret('mail-smtp-password', { value: PW1 }))
    bodies.push(await putSecret('mail-smtp-password', { value: PW2 }))
    bodies.push(await putSecret('mail-stop-link-secret', { value: PASTED_STOP }))
    bodies.push(await putSecret('mail-stop-link-secret', { generate: true }))
    bodies.push(await secretsGet(routeEvent({ method: 'GET', session: platform() }) as never))
    bodies.push(await mailGet(routeEvent({ method: 'GET', session: platform() }) as never))
    sendError = Object.assign(new Error(`bad login ${PW2}`), { responseCode: 535, command: 'AUTH PLAIN', response: `535 5.7.8 rejected ${PW2} for relay-acct` })
    bodies.push(await mailTest(routeEvent({ method: 'POST', session: platform(), body: {} }) as never))
    vault.delete('mail-smtp-password')
    await putSecret('mail-smtp-password', { value: PW1 }).catch((e) => bodies.push({ status: e.statusCode, message: e.statusMessage, data: e.data }))
    const generated = vault.get('mail-stop-link-secret')!.value
    const everything = JSON.stringify(bodies) + JSON.stringify(await t.client`SELECT payload FROM audit_event`) + logged
    for (const v of [...ALL_VALUES, generated]) expect(everything).not.toContain(v)
  })
})

describe('the password stays with the relay it was set for', () => {
  afterEach(async () => {
    await t.client`DELETE FROM mail_settings`
    for (const k of Object.keys(process.env).filter((k) => k.startsWith('NUXT_MAIL_'))) Reflect.deleteProperty(process.env, k)
  })

  it('is stored tagged with a hash of host, port and user, and sent only to that relay', async () => {
    await saveSettings()
    await putSecret('mail-smtp-password', { value: PW1 })
    const tag = vault.get('mail-smtp-password')!.tags['tokenscope-for']!
    expect(tag).toBe(createHash('sha256').update('smtp.example.com|587|relay-acct').digest('hex'))
    expect(tag).not.toContain('relay-acct')
    expect(await resolveMailStatus(t.db)).toMatchObject({ status: 'configured' })
    const view = await saveSettings({ smtpHost: 'attacker.example.net' })
    expect(view).toMatchObject({ status: { state: 'incomplete', missing: ['passwordForOtherRelay'] }, password: { set: true, forOtherRelay: true } })
    expect(await resolveMailStatus(t.db)).toMatchObject({ status: 'incomplete', missing: ['passwordForOtherRelay'] })
    expect(await resolveMailStatus(t.db, { values: false })).toMatchObject({ status: 'incomplete', missing: ['passwordForOtherRelay'] })
    const r = await mailTest(routeEvent({ method: 'POST', session: platform(), body: {} }) as never)
    expect(r).toMatchObject({ ok: false })
    expect(transports).toHaveLength(0)
    await saveSettings({ smtpUsername: 'someone-else' })
    expect(await resolveMailStatus(t.db)).toMatchObject({ status: 'incomplete', missing: ['passwordForOtherRelay'] })
    await saveSettings()
    expect(await resolveMailStatus(t.db)).toMatchObject({ status: 'configured' })
    await clearTestMailRate()
  })

  it('an untagged password (seeded at deploy) is usable only while the relay is the deployment\'s own', async () => {
    vault.set('mail-smtp-password', { value: PW1, version: 'd1', updated: 1_700_000_000, tags: { 'tokenscope-set-by': 'deploy' } })
    Object.assign(process.env, { NUXT_MAIL_SMTP_HOST: 'Smtp.Example.com', NUXT_MAIL_SMTP_USERNAME: 'relay-acct' })
    await saveSettings()
    expect(await resolveMailStatus(t.db)).toMatchObject({ status: 'configured' })
    await saveSettings({ smtpHost: 'attacker.example.net' })
    expect(await resolveMailStatus(t.db)).toMatchObject({ status: 'incomplete', missing: ['passwordForOtherRelay'] })
  })

  it('refuses to store a password before the relay host and user name are saved', async () => {
    await saveSettings({ smtpHost: '', smtpUsername: '' })
    await expect(putSecret('mail-smtp-password', { value: PW1 })).rejects.toMatchObject({ statusCode: 409, data: { reason: 'relay-not-set' } })
    expect(vaultCalls.filter((c) => c.method === 'PUT')).toHaveLength(0)
  })

  it('the Communication Services endpoint must be an azure.com address with no path', async () => {
    for (const bad of ['https://attacker.example.net', 'http://x.communication.azure.com', 'https://x.communication.azure.com/path', 'https://x.communication.azure.com.evil.net', 'https://x.communication.azure.com:8443']) {
      await expect(saveSettings({ route: 'acs', acsEndpoint: bad }), bad).rejects.toMatchObject({ statusCode: 400 })
    }
    const ok = (await saveSettings({ route: 'acs', acsEndpoint: 'https://x.communication.azure.com/' })) as { settings: { acsEndpoint: string } }
    expect(ok.settings.acsEndpoint).toBe('https://x.communication.azure.com')
    const regional = (await saveSettings({ route: 'acs', acsEndpoint: 'https://contoso.unitedstates.communication.azure.com' })) as { settings: { acsEndpoint: string } }
    expect(regional.settings.acsEndpoint).toBe('https://contoso.unitedstates.communication.azure.com')
  })
})

describe('the test email', () => {
  beforeEach(async () => {
    await saveSettings()
    await putSecret('mail-smtp-password', { value: PW1 })
  })
  afterEach(async () => {
    await t.client`DELETE FROM mail_settings`
    await clearTestMailRate()
  })

  it('goes only to the signed-in admin, at the address in the database, whatever the request or session says', async () => {
    const r = await mailTest(routeEvent({ method: 'POST', session: sess(ids.platform2, 'platform-admin'), body: { to: 'victim@elsewhere.test', recipient: 'victim@elsewhere.test' } }) as never)
    expect(r).toEqual({ ok: true, to: 'ms-platform2@db.test' })
    expect(sentMail.map((m) => m.to)).toEqual(['ms-platform2@db.test'])
    expect((await audits('mail-test-sent')).at(-1)!.actor).toBe(ids.platform2)
  })

  it('shows only the reply code and our own meaning, never the account or password', async () => {
    sendError = Object.assign(new Error('x'), { responseCode: 535, command: 'AUTH PLAIN', response: `535 5.7.8 Username and Password not accepted for relay-acct ${PW1}` })
    const r = (await mailTest(routeEvent({ method: 'POST', session: platform(), body: {} }) as never)) as { ok: boolean; error: string }
    expect(r.ok).toBe(false)
    expect(r.error).toBe('535 5.7.8: the relay refused the account or password')
    expect(r.error).not.toContain(PW1)
    expect(r.error).not.toContain('relay-acct')
    expect(r.error).not.toContain('not accepted')
  })

  it('never returns the relay\'s reply text, even when it echoes the base64 AUTH payload', async () => {
    const payload = Buffer.from(`\0relay-acct\0${PW1}`).toString('base64')
    sendError = Object.assign(new Error(`bad ${payload}`), { responseCode: 535, command: 'AUTH PLAIN', response: `535 5.7.8 ${payload}` })
    const r = (await mailTest(routeEvent({ method: 'POST', session: platform(), body: {} }) as never)) as { ok: boolean; error: string }
    expect(r.error).not.toContain(payload)
    expect(r.error).toContain('535 5.7.8')
  })

  it('names a password set for another relay in words', async () => {
    await saveSettings({ smtpHost: 'other.example.net' })
    const r = (await mailTest(routeEvent({ method: 'POST', session: platform(), body: {} }) as never)) as { ok: boolean; error: string }
    expect(r.ok).toBe(false)
    expect(r.error).toContain('set for a different relay host, port or user name; set it again in Secrets')
    expect(r.error).not.toContain('passwordForOtherRelay')
  })

  it('says what is missing instead of sending when mail is not set up', async () => {
    vault.set('mail-smtp-password', { value: '', version: 'p0', updated: 1, tags: { 'tokenscope-state': 'unset' } })
    const r = (await mailTest(routeEvent({ method: 'POST', session: platform(), body: {} }) as never)) as { ok: boolean; error: string }
    expect(r.ok).toBe(false)
    expect(r.error).toContain('password')
    expect(sentMail).toHaveLength(0)
  })

  it('allows 3 a minute per administrator, then 429; another administrator is not held back', async () => {
    const me = sess(ids.platform, 'platform-admin')
    for (let i = 0; i < 3; i++) await mailTest(routeEvent({ method: 'POST', session: me, body: {} }) as never)
    await expect(mailTest(routeEvent({ method: 'POST', session: me, body: {} }) as never)).rejects.toMatchObject({ statusCode: 429 })
    expect(sentMail).toHaveLength(3)
    await expect(mailTest(routeEvent({ method: 'POST', session: sess(ids.platform2, 'platform-admin'), body: {} }) as never)).resolves.toMatchObject({ ok: true })
  })
})

describe('what the mail run uses', () => {
  beforeEach(async () => {
    await clearQueue()
    await saveSettings({ dailyLimit: null })
    await putSecret('mail-smtp-password', { value: PW1 })
    await putSecret('mail-stop-link-secret', { value: PASTED_STOP })
  })
  afterEach(async () => {
    await clearQueue()
    await t.client`DELETE FROM mail_settings`
  })

  it('a rotated password is used by the next send, with no restart', async () => {
    await queueSummary(ids.reader, '2026-11-20', PASTED_STOP)
    expect(await runAlertMail(t.db)).toMatchObject({ mail: 'configured', sent: 1 })
    expect(transports.at(-1)).toEqual({ pass: PW1, user: 'relay-acct' })
    await putSecret('mail-smtp-password', { value: PW2 })
    await queueSummary(ids.reader, '2026-11-21', PASTED_STOP)
    expect(await runAlertMail(t.db)).toMatchObject({ sent: 1 })
    expect(transports.at(-1)!.pass).toBe(PW2)
  })

  it('a settings change (the relay user name) is used by the next send', async () => {
    await saveSettings({ smtpUsername: 'other-acct' })
    await putSecret('mail-smtp-password', { value: PW1 })
    await queueSummary(ids.reader, '2026-11-20', PASTED_STOP)
    await runAlertMail(t.db)
    expect(transports.at(-1)!.user).toBe('other-acct')
  })

  it('mail waiting in the queue gets stop links signed with the key in the vault NOW; links in delivered mail keep the old key', async () => {
    const queuedToken = await queueSummary(ids.reader, '2026-11-20', PASTED_STOP)
    const rotated = 'r'.repeat(40)
    await putSecret('mail-stop-link-secret', { value: rotated })
    expect(await runAlertMail(t.db)).toMatchObject({ sent: 1 })
    const unsub = sentMail.at(-1)!.headers['List-Unsubscribe']!.replace(/^<|>$/g, '')
    const fresh = new URL(unsub).searchParams.get('t')!
    expect(fresh).not.toBe(queuedToken)
    expect(verifyStopToken(rotated, fresh, new Date())).toMatchObject({ ok: true, teammateId: ids.reader, what: 'summary' })
    expect(verifyStopToken(rotated, queuedToken, new Date())).toMatchObject({ ok: false })
  })

  it('the daily limit holds: 2 go, the rest wait, and a later run the same day sends none', async () => {
    await saveSettings({ dailyLimit: 2 })
    for (const p of ['2026-11-18', '2026-11-19', '2026-11-20']) await queueSummary(ids.reader, p, PASTED_STOP)
    const first = await runAlertMail(t.db)
    expect(first).toMatchObject({ sent: 2, heldByDailyLimit: 1 })
    const second = await runAlertMail(t.db)
    expect(second).toMatchObject({ sent: 0, heldByDailyLimit: 1 })
    expect(sentMail).toHaveLength(2)
    await saveSettings({ dailyLimit: 3 })
    expect(await runAlertMail(t.db)).toMatchObject({ sent: 1 })
  })

  it('mail waiting to retry after a failed try is not in flight: bounces do not stall the limit', async () => {
    await saveSettings({ dailyLimit: 2 })
    await queueSummary(ids.reader, '2026-11-18', PASTED_STOP)
    await queueSummary(ids.reader, '2026-11-19', PASTED_STOP)
    sendError = new Error('mailbox busy')
    expect(await runAlertMail(t.db)).toMatchObject({ sent: 0 })
    const waiting = await t.client<{ claimed_until: Date | null; retry_after: Date | null }[]>`SELECT claimed_until, retry_after FROM alert_mail_outbox WHERE sent_at IS NULL`
    expect(waiting.every((r) => r.claimed_until === null && r.retry_after !== null)).toBe(true)
    sendError = null
    expect(await runAlertMail(t.db)).toMatchObject({ sent: 0 })
    await t.client`UPDATE alert_mail_outbox SET retry_after = now() - interval '1 minute'`
    expect(await runAlertMail(t.db)).toMatchObject({ sent: 2 })
  })

  it('reports what the limit holds back when the limit is used up', async () => {
    await saveSettings({ dailyLimit: 2 })
    for (const p of ['2026-11-17', '2026-11-18', '2026-11-19']) await queueSummary(ids.reader, p, PASTED_STOP)
    expect(await runAlertMail(t.db)).toMatchObject({ sent: 2, heldByDailyLimit: 1 })
  })

  it('test emails do not count against the daily limit', async () => {
    await saveSettings({ dailyLimit: 1 })
    await mailTest(routeEvent({ method: 'POST', session: platform(), body: {} }) as never)
    await queueSummary(ids.reader, '2026-11-20', PASTED_STOP)
    expect(await runAlertMail(t.db)).toMatchObject({ sent: 1 })
    await clearTestMailRate()
  })

  it('a vault that cannot be reached stops the run before anything is sent, and leaves the queue alone', async () => {
    await queueSummary(ids.reader, '2026-11-20', PASTED_STOP)
    vaultDown = true
    const r = await runAlertMail(t.db)
    expect(r).toMatchObject({ mail: 'vault-unreachable', sent: 0 })
    expect(sentMail).toHaveLength(0)
    vaultDown = false
    expect(await runAlertMail(t.db)).toMatchObject({ sent: 1 })
  })
})

describe('the stop routes and the pages', () => {
  const since = new Date('2026-11-01T00:00:00Z')
  beforeEach(async () => {
    await saveSettings()
    await putSecret('mail-smtp-password', { value: PW1 })
  })
  afterEach(async () => {
    await t.client`DELETE FROM mail_settings`
  })

  it('check a link against the key in the vault; a rotated key makes the old link invalid', async () => {
    const link = stopToken(OLD_STOP, ids.reader, 'summary', since, new Date())
    expect(await stopGet(routeEvent({ method: 'GET', session: sess(ids.reader, 'manager'), query: { t: link } }) as never)).toMatchObject({ state: 'valid' })
    await putSecret('mail-stop-link-secret', { value: PASTED_STOP })
    expect(await stopGet(routeEvent({ method: 'GET', session: sess(ids.reader, 'manager'), query: { t: link } }) as never)).toEqual({ state: 'invalid', mail: true })
    await expect(stopPost(routeEvent({ method: 'POST', session: sess(ids.reader, 'manager'), query: { t: link } }) as never)).rejects.toMatchObject({ statusCode: 404 })
  })

  it('a vault that is down is "try-again" (GET) and 503 (POST), never "invalid"', async () => {
    const link = stopToken(OLD_STOP, ids.reader, 'summary', since, new Date())
    vaultDown = true
    expect(await stopGet(routeEvent({ method: 'GET', session: sess(ids.reader, 'manager'), query: { t: link } }) as never)).toEqual({ state: 'try-again' })
    await expect(stopPost(routeEvent({ method: 'POST', session: sess(ids.reader, 'manager'), query: { t: link } }) as never)).rejects.toMatchObject({ statusCode: 503 })
  })

  it('the preferences page offers email only while settings are complete and both secrets are set', async () => {
    const read = async () => (await prefsGet(routeEvent({ method: 'GET', session: sess(ids.reader, 'manager') }) as never)) as { available: boolean }
    expect((await read()).available).toBe(true)
    vault.set('mail-smtp-password', { value: '', version: 'p9', updated: 1, tags: { 'tokenscope-state': 'unset' } })
    clearPresenceCache()
    expect((await read()).available).toBe(false)
    vaultDown = true
    clearPresenceCache()
    expect((await read()).available).toBe(false)
  })
})
