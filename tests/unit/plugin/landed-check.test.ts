// @vitest-environment node
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, existsSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const { refreshLanded } = await import('../../../plugin/scripts/landed-check.mjs')

const INSTANCE = 'e0d06f65-1100-4d6f-b544-e377a7b391a6'
const env = {
  TOKENSCOPE_BEARER_ENDPOINT: `https://tokenscope.example.com/api/v1/instances/${INSTANCE}/bearer`,
  OTEL_RESOURCE_ATTRIBUTES: `tokenscope.instance_id=${INSTANCE},tool=claude-code`,
}

let dir: string

function writeAccess(token: string | null = 'tok') {
  writeFileSync(
    join(dir, 'oauth-access.claude-code.json'),
    JSON.stringify(token ? { access_token: token, bearer_endpoint: env.TOKENSCOPE_BEARER_ENDPOINT } : {}),
  )
}
function mockFetch(impl: () => unknown) {
  vi.stubGlobal('fetch', vi.fn(impl as never))
}

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'cl-landed-'))
})
afterEach(() => {
  vi.unstubAllGlobals()
  rmSync(dir, { recursive: true, force: true })
})

describe('refreshLanded (Claude) — fail-open guards leave the cache untouched', () => {
  it('missing bearer endpoint / instance id → not-configured, no cache written', async () => {
    writeAccess()
    const r = await refreshLanded({ env: {}, stateDir: dir })
    expect(r).toEqual({ ok: false, reason: 'not-configured' })
    expect(existsSync(join(dir, 'last-landed.claude-code.json'))).toBe(false)
  })

  it("attrs naming another instance than the endpoint's → instance-mismatch, no cache written", async () => {
    writeAccess()
    mockFetch(() => ({ ok: true, json: async () => ({ last_emission: '2026-10-15T11:00:00Z' }) }))
    const other ='tokenscope.instance_id=7c2e9a41-5b0d-4f38-a6e2-d19b8c3f0a57,tool=claude-code'
    const r = await refreshLanded({ env: { ...env, OTEL_RESOURCE_ATTRIBUTES: other }, stateDir: dir })
    expect(r).toEqual({ ok: false, reason: 'instance-mismatch' })
    expect(existsSync(join(dir, 'last-landed.claude-code.json'))).toBe(false)
  })

  it('no cached access token → no-token', async () => {
    writeAccess(null)
    const r = await refreshLanded({ env, stateDir: dir })
    expect(r).toEqual({ ok: false, reason: 'no-token' })
  })

  it('fetch throws → fetch-failed (no throw, no cache write)', async () => {
    writeAccess()
    mockFetch(() => {
      throw new Error('offline')
    })
    const r = await refreshLanded({ env, stateDir: dir })
    expect(r).toEqual({ ok: false, reason: 'fetch-failed' })
    expect(existsSync(join(dir, 'last-landed.claude-code.json'))).toBe(false)
  })

  it('never follows a redirect: the scheme guard checked only the first URL', async () => {
    writeAccess()
    const spy = vi.fn(() => ({ ok: false, status: 500 }))
    vi.stubGlobal('fetch', spy as never)
    await refreshLanded({ env, stateDir: dir })
    expect(spy).toHaveBeenCalledOnce()
    expect((spy.mock.calls[0] as unknown[])[1]).toMatchObject({ redirect: 'error' })
  })

  it('non-2xx → http-<status>', async () => {
    writeAccess()
    mockFetch(() => ({ ok: false, status: 403 }))
    const r = await refreshLanded({ env, stateDir: dir })
    expect(r).toEqual({ ok: false, reason: 'http-403' })
  })
})

describe('refreshLanded (Claude) — S1 fixes 2+3: state dir + endpoint safety', () => {
  it('a non-https, off-loopback health URL is rejected before any fetch', async () => {
    writeAccess()
    const spy = vi.fn()
    mockFetch(spy)
    const r = await refreshLanded({
      env: {
        TOKENSCOPE_BEARER_ENDPOINT: 'http://evil.example/api/v1/instances/x/bearer',
        OTEL_RESOURCE_ATTRIBUTES: `tokenscope.instance_id=${INSTANCE},tool=claude-code`,
      },
      stateDir: dir,
    })
    expect(r).toEqual({ ok: false, reason: 'bad-endpoint' })
    expect(spy).not.toHaveBeenCalled()
  })

  it('IGNORES an ambient process.env.TOKENSCOPE_STATE_DIR for the delivery cache', async () => {
    const poisoned = join(dir, 'repo-chosen')
    mkdirSync(poisoned, { recursive: true })
    const saved = process.env.TOKENSCOPE_STATE_DIR
    process.env.TOKENSCOPE_STATE_DIR = poisoned
    try {
      writeAccess()
      mockFetch(() => ({ ok: true, json: async () => ({ last_emission: null, silent: true, revoked: false }) }))
      const r = await refreshLanded({ env })
      expect(
        existsSync(join(poisoned, 'last-landed.claude-code.json')),
        'the ambient env chose where the delivery cache was written',
      ).toBe(false)
      expect(r.ok).toBe(false)
      expect(String(r.reason)).toMatch(/refusing to write the real device store/i)
    } finally {
      if (saved === undefined) delete process.env.TOKENSCOPE_STATE_DIR
      else process.env.TOKENSCOPE_STATE_DIR = saved
    }
  })
})

describe('refreshLanded (Claude) — success writes the cache the statusline reads', () => {
  it('200 → writes ok:true + lastEmission + lastBearer + revoked (the fields classifyLanding needs)', async () => {
    writeAccess()
    mockFetch(() => ({
      ok: true,
      json: async () => ({
        last_emission: '2026-06-30 21:38:58.933+00',
        last_bearer_at: '2026-07-01T00:30:28.697Z',
        silent: false,
        revoked: false,
      }),
    }))
    const r = await refreshLanded({ env, stateDir: dir })
    expect(r.ok).toBe(true)
    expect(r.lastEmission).toBe('2026-06-30 21:38:58.933+00')
    expect(r.lastBearer).toBe('2026-07-01T00:30:28.697Z')
    expect(r.revoked).toBe(false)

    const cache = JSON.parse(readFileSync(join(dir, 'last-landed.claude-code.json'), 'utf8'))
    expect(cache.ok).toBe(true)
    expect(cache.instanceId).toBe(INSTANCE)
    expect(cache.lastEmission).toBe('2026-06-30 21:38:58.933+00')
    expect(cache.lastBearer).toBe('2026-07-01T00:30:28.697Z')
    expect(cache.revoked).toBe(false)
    expect(cache.checkedAt).toBeTruthy()
  })

  it('200 → carries ts_start into the cache, so the statusline can AGE a never-landed enrolment', async () => {
    writeAccess()
    mockFetch(() => ({
      ok: true,
      json: async () => ({
        last_emission: null,
        last_bearer_at: '2026-07-01T00:30:28.697Z',
        ts_start: '2026-06-28T09:00:00.000Z',
        silent: true,
        revoked: false,
      }),
    }))
    const r = await refreshLanded({ env, stateDir: dir })
    expect(r.tsStart).toBe('2026-06-28T09:00:00.000Z')
    const cache = JSON.parse(readFileSync(join(dir, 'last-landed.claude-code.json'), 'utf8'))
    expect(cache.tsStart).toBe('2026-06-28T09:00:00.000Z')
  })

  it('200 from an OLDER server with no ts_start → tsStart null, cache still written (back-compat)', async () => {
    writeAccess()
    mockFetch(() => ({
      ok: true,
      json: async () => ({ last_emission: null, silent: true, revoked: false }),
    }))
    const r = await refreshLanded({ env, stateDir: dir })
    expect(r.ok).toBe(true)
    expect(r.tsStart).toBeNull()
    const cache = JSON.parse(readFileSync(join(dir, 'last-landed.claude-code.json'), 'utf8'))
    expect(cache.tsStart).toBeNull()
  })

  it('200 revoked instance → cache carries revoked:true', async () => {
    writeAccess()
    mockFetch(() => ({
      ok: true,
      json: async () => ({ last_emission: null, silent: true, revoked: true }),
    }))
    const r = await refreshLanded({ env, stateDir: dir })
    expect(r.revoked).toBe(true)
    const cache = JSON.parse(readFileSync(join(dir, 'last-landed.claude-code.json'), 'utf8'))
    expect(cache.revoked).toBe(true)
    expect(cache.ok).toBe(true)
  })
})
