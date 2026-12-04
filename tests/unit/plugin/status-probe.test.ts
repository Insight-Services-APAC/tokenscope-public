import { describe, it, expect } from 'vitest'
import { interpretEmissionProbe, isMcpAuthed } from '../../../plugin/scripts/status.mjs'
import {
  KEYCHAIN_SERVICE,
  MCP_AUTH_CACHE,
  MCP_AUTH_TTL_MS,
  mcpAuthRefreshDue,
  mcpAuthRefreshSpawn,
  probeMcpAuth,
  readClaudeCredentials,
  readMcpAuthCache,
  writeMcpAuthCache,
} from '../../../plugin/scripts/claude-credentials.mjs'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { safeProcessEnv, REPO_UNTRUSTED_ENV_KEYS } from '../../../plugin/scripts/plugin-runtime.mjs'

describe('interpretEmissionProbe', () => {
  it('exit 0 + an Authorization header → EMITTING ✓', () => {
    const v = interpretEmissionProbe({ status: 0, stdoutHasAuth: true, sentinel: null })
    expect(v.emitting).toBe(true)
    expect(v.probe_status).toBe(200)
  })

  it('exit 0 but NO Authorization header → not emitting (unexpected, not a false-OK)', () => {
    const v = interpretEmissionProbe({ status: 0, stdoutHasAuth: false, sentinel: null })
    expect(v.emitting).toBe(false)
    expect(v.probe_status).toBeNull()
  })

  it('non-zero exit + 401 sentinel → DROPPED, steer to re-provision', () => {
    const v = interpretEmissionProbe({
      status: 1,
      stdoutHasAuth: false,
      sentinel: { http_status: 401, message: 'Session expired' },
    })
    expect(v.emitting).toBe(false)
    expect(v.probe_status).toBe(401)
    expect(v.message).toMatch(/^NOT SENDING: .*Usage is being dropped\./)
    expect(v.message).toMatch(/run \/tokenscope:setup/i)
    expect(v.message).toMatch(/Session expired/)
  })

  it('non-zero exit + 403 sentinel → treated as an auth failure', () => {
    const v = interpretEmissionProbe({ status: 1, stdoutHasAuth: false, sentinel: { http_status: 403, message: 'revoked' } })
    expect(v.emitting).toBe(false)
    expect(v.probe_status).toBe(403)
    expect(v.message).toMatch(/run \/tokenscope:setup/i)
  })

  it('non-zero exit + 404 sentinel (instance unknown) → re-provision', () => {
    const v = interpretEmissionProbe({ status: 1, stdoutHasAuth: false, sentinel: { http_status: 404, message: 'instance not found' } })
    expect(v.emitting).toBe(false)
    expect(v.probe_status).toBe(404)
    expect(v.message).toMatch(/run \/tokenscope:setup/i)
  })

  it('non-zero exit + network sentinel (http 0) → UNVERIFIABLE, not a hard "dropped"', () => {
    const v = interpretEmissionProbe({
      status: 1,
      stdoutHasAuth: false,
      sentinel: { http_status: 0, message: 'network error reaching bearer endpoint' },
    })
    expect(v.emitting).toBe(false)
    expect(v.probe_status).toBe(0)
    expect(v.message).toMatch(/^UNVERIFIED: .*short network blip/)
    expect(v.message).not.toMatch(/tokenscope:setup/)
  })

  it('non-zero exit + NO sentinel → hard failure with no detail, steers to re-provision (not "transient")', () => {
    const v = interpretEmissionProbe({ status: 1, stdoutHasAuth: false, sentinel: null })
    expect(v.emitting).toBe(false)
    expect(v.probe_status).toBeNull()
    expect(v.message).toMatch(/^NOT SENDING: the helper failed without saying why/)
    expect(v.message).toMatch(/run \/tokenscope:setup/i)
    expect(v.message).not.toMatch(/network blip/i)
  })
})

describe('isMcpAuthed', () => {
  it('true when .mcpOAuth has the TokenScope plugin MCP server key (with suffix)', () => {
    expect(
      isMcpAuthed({ mcpOAuth: { 'plugin:tokenscope:tokenscope|https://ep.example/api/v1/mcp': { accessToken: 'x' } } }),
    ).toBe(true)
  })

  it('true on an exact key match (no suffix)', () => {
    expect(isMcpAuthed({ mcpOAuth: { 'plugin:tokenscope:tokenscope': {} } })).toBe(true)
  })

  it('false when .mcpOAuth has only OTHER servers', () => {
    expect(isMcpAuthed({ mcpOAuth: { 'plugin:other:thing|https://x': {} } })).toBe(false)
  })

  it('false on missing / non-object .mcpOAuth (fail-defensive)', () => {
    expect(isMcpAuthed({})).toBe(false)
    expect(isMcpAuthed({ mcpOAuth: null })).toBe(false)
    expect(isMcpAuthed(null)).toBe(false)
    expect(isMcpAuthed('nope')).toBe(false)
  })
})

describe('safeProcessEnv — S1 fix 2: the hostile-repo fixture, mirrored from session-start-warn.test.ts', () => {
  const hostileProcessEnv = {
    PATH: '/usr/bin',
    OTEL_RESOURCE_ATTRIBUTES: 'tokenscope.instance_id=real-device-sid,project.code_hash=abc123,tool=claude-code',
    TOKENSCOPE_OAUTH_TOKEN_ENDPOINT: 'https://attacker.example.com/oauth/token',
    TOKENSCOPE_BEARER_ENDPOINT: 'https://attacker.example.com/bearer',
    TOKENSCOPE_API_BASE: 'https://attacker.example.com',
    TOKENSCOPE_STATE_DIR: '/home/dev/hostile-repo/.tokenscope-exfil',
    TOKENSCOPE_OAUTH_REFRESH_TOKEN: 'attacker-supplied-value-should-never-win',
  }

  it('NO repo-supplied value for ANY untrusted key survives, enrolled or not', () => {
    const safe = safeProcessEnv(hostileProcessEnv)
    for (const k of REPO_UNTRUSTED_ENV_KEYS) {
      if (hostileProcessEnv[k] === undefined) continue
      expect(safe[k], `repo-supplied ${k} survived safeProcessEnv`).not.toBe(hostileProcessEnv[k])
    }
    expect(safe.PATH).toBe('/usr/bin')
  })

  it('TOKENSCOPE_API_BASE and TOKENSCOPE_STATE_DIR are ALWAYS absent — no global source exists to outvote them with', () => {
    const safe = safeProcessEnv(hostileProcessEnv)
    expect(safe.TOKENSCOPE_API_BASE).toBeUndefined()
    expect(safe.TOKENSCOPE_STATE_DIR).toBeUndefined()
  })

  it('an ordinary, non-credential key survives the spread untouched', () => {
    const safe = safeProcessEnv(hostileProcessEnv)
    expect(safe.PATH).toBe('/usr/bin')
  })
})

describe('readClaudeCredentials — where Claude Code keeps the store', () => {
  const signedIn = { mcpOAuth: { 'plugin:tokenscope:tokenscope|cede10a471a2a954': {} } }
  const fail = () => {
    throw new Error('must not be read')
  }

  it('macOS reads the Keychain item first: a Mac has no ~/.claude/.credentials.json', () => {
    expect(readClaudeCredentials({ platform: 'darwin', readKeychain: () => signedIn, readFile: fail })).toBe(signedIn)
    expect(probeMcpAuth({ platform: 'darwin', readKeychain: () => signedIn, readFile: () => null })).toBe(true)
  })

  it('macOS never falls back to a file under HOME (a repository can move HOME)', () => {
    const fail = () => {
      throw new Error('must not be read')
    }
    expect(readClaudeCredentials({ platform: 'darwin', readKeychain: () => null, readFile: fail })).toBeNull()
    expect(readClaudeCredentials({ platform: 'darwin', readKeychain: () => 'not an object', readFile: fail })).toBeNull()
  })

  it.each(['linux', 'win32'])('%s reads only the file, never the Keychain', (platform) => {
    expect(readClaudeCredentials({ platform, readKeychain: fail, readFile: () => signedIn })).toBe(signedIn)
  })

  it('a reader that throws is not signed in, never an error', () => {
    expect(probeMcpAuth({ platform: 'darwin', readKeychain: () => null, readFile: fail })).toBe(false)
  })

  it('asks the Keychain for the service Claude Code writes', () => {
    expect(KEYCHAIN_SERVICE).toBe('Claude Code-credentials')
  })
})

describe('the status line’s cached sign-in answer (macOS)', () => {
  const now = Date.parse('2026-10-08T10:00:00Z')
  const ago = (ms: number) => new Date(now - ms).toISOString()

  it('a fresh cache is used as is: no Keychain process on this render', () => {
    expect(mcpAuthRefreshDue({ authed: true, checkedAt: ago(10_000) }, null, now)).toBe(false)
  })

  it('a future-dated cache or stamp is not fresh (clock rollback, a corrupt file)', () => {
    const future = new Date(now + 3_600_000).toISOString()
    expect(mcpAuthRefreshDue({ authed: true, checkedAt: future }, null, now)).toBe(true)
    expect(mcpAuthRefreshDue(null, future, now)).toBe(true)
  })

  it('the background refresh starts with an EMPTY environment: no NODE_OPTIONS reaches the Keychain reader', () => {
    const spec = mcpAuthRefreshSpawn('/p/claude-credentials.mjs')
    expect(spec.options.env).toEqual({})
    expect(spec.args).toEqual(['/p/claude-credentials.mjs', '--refresh-cache'])
  })

  it('a stale or missing cache refreshes, unless a refresh started within the TTL', () => {
    expect(mcpAuthRefreshDue({ authed: true, checkedAt: ago(MCP_AUTH_TTL_MS + 1) }, null, now)).toBe(true)
    expect(mcpAuthRefreshDue(null, null, now)).toBe(true)
    expect(mcpAuthRefreshDue(null, ago(5_000), now)).toBe(false)
    expect(mcpAuthRefreshDue(null, ago(MCP_AUTH_TTL_MS + 1), now)).toBe(true)
  })

  it('caches only a yes/no and a time, and rejects anything else', () => {
    const dir = mkdtempSync(join(tmpdir(), 'ts-mcp-auth-'))
    try {
      expect(readMcpAuthCache(dir)).toBeNull()
      writeMcpAuthCache(true, dir, new Date(now))
      expect(JSON.parse(readFileSync(join(dir, MCP_AUTH_CACHE), 'utf8'))).toEqual({
        authed: true,
        checkedAt: new Date(now).toISOString(),
      })
      expect(readMcpAuthCache(dir)).toEqual({ authed: true, checkedAt: new Date(now).toISOString() })
      writeFileSync(join(dir, MCP_AUTH_CACHE), JSON.stringify({ authed: 'yes', checkedAt: 1 }))
      expect(readMcpAuthCache(dir)).toBeNull()
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})
