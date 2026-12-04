import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'

vi.mock('@azure/identity', () => ({
  ManagedIdentityCredential: class {
    constructor(private o?: { clientId?: string }) {}
    async getToken() {
      return { token: `tok-${this.o?.clientId ?? 'default'}` }
    }
  },
}))

const { readSecret, readSecretBound, secretMeta, secretPresence, writeSecret, writerStatus, probeWriter, clearPresenceCache, VaultError } = await import(
  '../../../server/secrets/vault'
)

const VALUE = 'S3cret-value-that-must-never-leak'
type Call = { method: string; url: string; auth: string; body: string | undefined }
let calls: Call[]
let answer: (c: Call) => Response | Promise<Response>

beforeEach(() => {
  calls = []
  clearPresenceCache()
  process.env.AZURE_KEYVAULT_URL = 'https://kv.example.vault.azure.net/'
  process.env.AZURE_CLIENT_ID = 'reader-id'
  process.env.NUXT_SECRET_WRITER_CLIENT_ID = 'writer-id'
  vi.stubGlobal('fetch', async (url: string, init: RequestInit) => {
    const c = { method: String(init.method), url, auth: String((init.headers as Record<string, string>).Authorization), body: init.body as string | undefined }
    calls.push(c)
    return answer(c)
  })
})
afterEach(() => {
  vi.unstubAllGlobals()
  for (const k of ['AZURE_KEYVAULT_URL', 'AZURE_CLIENT_ID', 'NUXT_SECRET_WRITER_CLIENT_ID', 'NUXT_MAIL_SMTP_PASSWORD']) Reflect.deleteProperty(process.env, k)
})

const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } })
const bundle = (extra: Record<string, unknown> = {}) => ({
  value: VALUE,
  id: 'https://kv.example.vault.azure.net/secrets/mail-smtp-password/abc123',
  attributes: { updated: 1_700_000_000, enabled: true },
  tags: { 'tokenscope-set-by': 'admin' },
  ...extra,
})

describe('reading', () => {
  it('reads with the reader identity, one slash between the vault address and the path', async () => {
    answer = () => json(200, bundle())
    expect(await readSecret('mail-smtp-password')).toBe(VALUE)
    expect(calls[0]!.url).toBe('https://kv.example.vault.azure.net/secrets/mail-smtp-password?api-version=7.4')
    expect(calls[0]!.auth).toBe('Bearer tok-reader-id')
  })

  it('the deploy placeholder (tokenscope-state=unset), a 404 and an empty value all count as absent', async () => {
    answer = () => json(200, bundle({ tags: { 'tokenscope-state': 'unset' } }))
    expect(await readSecret('mail-smtp-password')).toBeNull()
    expect(await secretMeta('mail-smtp-password')).toMatchObject({ set: false })
    answer = () => json(404, { error: { code: 'SecretNotFound' } })
    expect(await readSecret('mail-smtp-password')).toBeNull()
    answer = () => json(200, bundle({ value: '' }))
    expect(await readSecret('mail-smtp-password')).toBeNull()
  })

  it('meta carries the version id, the update time and the set-by tag, and no value', async () => {
    answer = () => json(200, bundle())
    const m = await secretMeta('mail-smtp-password')
    expect(m).toEqual({ set: true, versionId: 'abc123', updatedAt: new Date(1_700_000_000_000).toISOString(), setBy: 'admin', boundTo: null })
    expect(JSON.stringify(m)).not.toContain(VALUE)
  })

  it('a refusal and a failure are VaultErrors with a status and code, never the value or the body', async () => {
    answer = () => json(403, { error: { code: 'Forbidden', message: `leaks ${VALUE}` } })
    const e = await readSecret('mail-smtp-password').catch((x) => x)
    expect(e).toBeInstanceOf(VaultError)
    expect(e).toMatchObject({ kind: 'forbidden', status: 403, code: 'Forbidden' })
    expect(String(e.message)).not.toContain(VALUE)
    expect(String(e.message)).not.toContain('leaks')
    answer = () => json(503, {})
    expect(await readSecret('mail-smtp-password').catch((x) => x)).toMatchObject({ kind: 'error', status: 503 })
  })

  it('no answer (network error, timeout) is its own kind: unreachable', async () => {
    answer = () => {
      throw Object.assign(new Error(`connect ECONNREFUSED ${VALUE}`), { name: 'TimeoutError' })
    }
    const e = await readSecret('mail-smtp-password').catch((x) => x)
    expect(e).toMatchObject({ kind: 'unreachable' })
    expect(String(e.message)).not.toContain(VALUE)
  })

  it('a name off the allow-list never reaches the vault', async () => {
    answer = () => json(200, bundle())
    await expect(readSecret('database-password')).rejects.toMatchObject({ kind: 'off-list' })
    await expect(secretMeta('database-password')).rejects.toMatchObject({ kind: 'off-list' })
    await expect(writeSecret('database-password', 'x')).rejects.toMatchObject({ kind: 'off-list' })
    expect(calls).toHaveLength(0)
  })

  it('presence is cached for 60 seconds and is never a value', async () => {
    answer = () => json(200, bundle())
    const t0 = 1_000_000
    expect(await secretPresence('mail-smtp-password', t0)).toBe(true)
    expect(await secretPresence('mail-smtp-password', t0 + 59_000)).toBe(true)
    expect(calls).toHaveLength(1)
    expect(await secretPresence('mail-smtp-password', t0 + 61_000)).toBe(true)
    expect(calls).toHaveLength(2)
  })
})

describe('without a vault address (local development)', () => {
  it('falls back to the environment, shows it as set at deploy, and cannot be written', async () => {
    Reflect.deleteProperty(process.env, 'AZURE_KEYVAULT_URL')
    process.env.NUXT_MAIL_SMTP_PASSWORD = VALUE
    expect(await readSecret('mail-smtp-password')).toBe(VALUE)
    expect(await secretMeta('mail-smtp-password')).toEqual({ set: true, versionId: null, updatedAt: null, setBy: 'deploy', boundTo: null })
    expect(writerStatus()).toEqual({ writable: false, reason: 'no-vault' })
    await expect(writeSecret('mail-smtp-password', 'x')).rejects.toMatchObject({ kind: 'not-writable' })
    expect(calls).toHaveLength(0)
  })
})

describe('writing', () => {
  it('uses the writer identity, tags the version as set by an admin, and returns only the version and time', async () => {
    answer = () => json(200, bundle({ id: 'https://kv.example.vault.azure.net/secrets/mail-smtp-password/v2' }))
    const r = await writeSecret('mail-smtp-password', VALUE)
    expect(r).toEqual({ versionId: 'v2', updatedAt: new Date(1_700_000_000_000).toISOString() })
    expect(JSON.stringify(r)).not.toContain(VALUE)
    expect(calls).toHaveLength(1)
    expect(calls[0]).toMatchObject({ method: 'PUT', auth: 'Bearer tok-writer-id' })
    expect(JSON.parse(calls[0]!.body!)).toEqual({ value: VALUE, tags: { 'tokenscope-set-by': 'admin' } })
  })

  it('the writer is selected for PUT only: every read uses the reader', async () => {
    answer = () => json(200, bundle())
    await readSecret('mail-stop-link-secret')
    await secretMeta('mail-stop-link-secret')
    await secretPresence('mail-stop-link-secret')
    expect(calls.every((c) => c.method === 'GET' && c.auth === 'Bearer tok-reader-id')).toBe(true)
  })

  it('without a writer identity nothing is written', async () => {
    Reflect.deleteProperty(process.env, 'NUXT_SECRET_WRITER_CLIENT_ID')
    expect(writerStatus()).toEqual({ writable: false, reason: 'no-writer' })
    await expect(writeSecret('mail-smtp-password', 'x')).rejects.toMatchObject({ kind: 'not-writable' })
    expect(calls).toHaveLength(0)
  })

  it('a refused write is a VaultError with status and code only; the request value is nowhere in it', async () => {
    answer = () => json(403, { error: { code: 'Forbidden', message: `denied for ${VALUE}` } })
    const e = await writeSecret('mail-smtp-password', VALUE).catch((x) => x)
    expect(e).toMatchObject({ kind: 'forbidden', status: 403, code: 'Forbidden' })
    expect(JSON.stringify({ m: e.message, s: e.status, c: e.code })).not.toContain(VALUE)
  })

  it('a write forgets the cached presence', async () => {
    answer = () => json(404, {})
    expect(await secretPresence('mail-smtp-password', 5)).toBe(false)
    answer = () => json(200, bundle())
    await writeSecret('mail-smtp-password', VALUE)
    expect(await secretPresence('mail-smtp-password', 6)).toBe(true)
  })
})

describe('binding, credentials and deadlines (issue 737 review)', () => {
  it('writes the relay binding tag, and reads it back as boundTo', async () => {
    answer = (c) => json(200, c.method === 'PUT' ? bundle({ tags: JSON.parse(c.body!).tags }) : bundle({ tags: { 'tokenscope-for': 'smtp.example.com|acct' } }))
    await writeSecret('mail-smtp-password', VALUE, { boundTo: 'smtp.example.com|acct' })
    expect(JSON.parse(calls[0]!.body!).tags).toEqual({ 'tokenscope-set-by': 'admin', 'tokenscope-for': 'smtp.example.com|acct' })
    expect((await secretMeta('mail-smtp-password')).boundTo).toBe('smtp.example.com|acct')
    expect(await readSecretBound('mail-smtp-password')).toEqual({ value: VALUE, boundTo: 'smtp.example.com|acct' })
  })

  it('the stop key counts as present only when it is at least 32 characters; the value is not cached', async () => {
    answer = () => json(200, bundle({ value: 'short-key' }))
    expect(await secretPresence('mail-stop-link-secret', 10)).toBe(false)
    answer = () => json(200, bundle({ value: 'k'.repeat(32) }))
    clearPresenceCache()
    expect(await secretPresence('mail-stop-link-secret', 10)).toBe(true)
  })

  it('a stalled identity endpoint is "unreachable" once the 5 s deadline passes, covering getToken too', async () => {
    vi.resetModules()
    vi.doMock('@azure/identity', () => ({ ManagedIdentityCredential: class { getToken() { return new Promise(() => {}) } } }))
    vi.useFakeTimers()
    try {
      const fresh = await import('../../../server/secrets/vault')
      answer = () => json(200, bundle())
      const p = fresh.readSecret('mail-smtp-password').catch((e) => e)
      await vi.advanceTimersByTimeAsync(5_100)
      expect(await p).toMatchObject({ kind: 'unreachable' })
      expect(calls).toHaveLength(0)
    } finally {
      vi.useRealTimers()
      vi.doUnmock('@azure/identity')
    }
  })

  it('one credential per client id is reused', async () => {
    let made = 0
    vi.resetModules()
    vi.doMock('@azure/identity', () => ({ ManagedIdentityCredential: class { constructor() { made += 1 } async getToken() { return { token: 't' } } } }))
    try {
      const fresh = await import('../../../server/secrets/vault')
      answer = () => json(200, bundle())
      await fresh.readSecret('mail-smtp-password')
      await fresh.readSecret('mail-stop-link-secret')
      expect(made).toBe(1)
    } finally {
      vi.doUnmock('@azure/identity')
    }
  })
})

describe('a write that answers 200 without a usable result', () => {
  it('an unreadable body, or one with no version id, is "unreachable" (outcome unknown), never success', async () => {
    answer = () => new Response('{"id": "trunc', { status: 200 })
    await expect(writeSecret('mail-smtp-password', VALUE)).rejects.toMatchObject({ kind: 'unreachable' })
    answer = () => json(200, bundle({ id: undefined }))
    await expect(writeSecret('mail-smtp-password', VALUE)).rejects.toMatchObject({ kind: 'unreachable' })
    answer = () => json(200, bundle({ id: 'https://kv.example.vault.azure.net/secrets/mail-smtp-password' }))
    await expect(writeSecret('mail-smtp-password', VALUE)).rejects.toMatchObject({ kind: 'unreachable' })
  })
})

describe('one deadline for the token and the vault request', () => {
  it('a token that takes 3 s leaves the request only the rest of the 5 s', async () => {
    vi.resetModules()
    vi.doMock('@azure/identity', () => ({ ManagedIdentityCredential: class { getToken() { return new Promise((r) => setTimeout(() => r({ token: 't' }), 3000)) } } }))
    vi.useFakeTimers()
    vi.stubGlobal('fetch', (_u: string, init: RequestInit) => new Promise((_r, reject) => {
      ;(init.signal as AbortSignal).addEventListener('abort', () => reject(new Error('aborted')))
    }))
    try {
      const fresh = await import('../../../server/secrets/vault')
      let settled = false
      const p = fresh.readSecret('mail-smtp-password').catch((e) => e).finally(() => { settled = true })
      await vi.advanceTimersByTimeAsync(4_900)
      expect(settled).toBe(false)
      await vi.advanceTimersByTimeAsync(200)
      expect(settled).toBe(true)
      expect(await p).toMatchObject({ kind: 'unreachable' })
    } finally {
      vi.useRealTimers()
      vi.doUnmock('@azure/identity')
    }
  })
})

describe('the writer self-check', () => {
  it('passes when the vault refuses both probes, fails as too-broad when it allows one', async () => {
    answer = () => json(403, { error: { code: 'Forbidden' } })
    expect(await probeWriter()).toMatchObject({ state: 'ok' })
    expect(calls.every((c) => c.auth === 'Bearer tok-writer-id')).toBe(true)
    answer = (c) => (c.method === 'PUT' ? json(200, bundle()) : json(403, {}))
    expect(await probeWriter()).toMatchObject({ state: 'too-broad' })
    answer = () => json(500, {})
    expect(await probeWriter()).toMatchObject({ state: 'error' })
  })

  it('a 401 is "could not sign in" (an error), only a 403 is the denial we want', async () => {
    answer = () => json(401, {})
    const r = await probeWriter()
    expect(r.state).toBe('error')
    expect(r.checks.every((c) => !c.ok && c.detail.includes('could not sign in'))).toBe(true)
  })

  it('is not configured without a writer', async () => {
    Reflect.deleteProperty(process.env, 'NUXT_SECRET_WRITER_CLIENT_ID')
    expect(await probeWriter()).toEqual({ state: 'not-configured', checks: [] })
  })
})
