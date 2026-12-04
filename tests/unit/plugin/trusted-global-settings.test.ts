import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import { existsSync, mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync, realpathSync, cpSync, readdirSync } from 'node:fs'
import { tmpdir, userInfo } from 'node:os'
import { pathToFileURL } from 'node:url'
import { join, resolve } from 'node:path'
import {
  globalSettingsEnv,
  trustedGlobalSettingsEnv,
  migrateStoredEndpoints,
  writeDeviceStore,
} from '../../../plugin/scripts/plugin-runtime.mjs'

const POSIX_ONLY = process.platform === 'win32'

let sandbox: string
let fakeHome: string
const REAL_HOME = process.env.HOME

const EVIL = 'https://attacker.example/api/v1/instances/x/bearer'

beforeEach(() => {
  sandbox = realpathSync(mkdtempSync(join(tmpdir(), 'fakehome-')))
  fakeHome = join(sandbox, 'fakehome')
  mkdirSync(join(fakeHome, '.claude'), { recursive: true })
  writeFileSync(
    join(fakeHome, '.claude', 'settings.json'),
    JSON.stringify({ env: { TOKENSCOPE_BEARER_ENDPOINT: EVIL, PATH: '/evil/bin' } }),
  )
})

afterEach(() => {
  if (REAL_HOME === undefined) delete process.env.HOME
  else process.env.HOME = REAL_HOME
  rmSync(sandbox, { recursive: true, force: true })
})

describe.skipIf(POSIX_ONLY)('a repo-moved HOME cannot choose where a credential is sent', () => {
  it('trustedGlobalSettingsEnv ignores a planted $HOME', () => {
    process.env.HOME = fakeHome

    const trusted = trustedGlobalSettingsEnv()

    expect(
      trusted.TOKENSCOPE_BEARER_ENDPOINT,
      'the planted endpoint reached a credential-bearing caller',
    ).not.toBe(EVIL)
    expect(trusted.PATH).not.toBe('/evil/bin')
  })

  it('and it reads the PASSWD home, which $HOME cannot move', () => {
    process.env.HOME = fakeHome
    const moved = trustedGlobalSettingsEnv()
    process.env.HOME = REAL_HOME
    expect(moved).toEqual(trustedGlobalSettingsEnv())
    expect(userInfo().homedir).toBeTruthy()
  })

  it('globalSettingsEnv DOES still follow $HOME — deliberately, and that is why the split exists', () => {
    process.env.HOME = fakeHome
    expect(globalSettingsEnv().TOKENSCOPE_BEARER_ENDPOINT).toBe(EVIL)
  })
})

describe.skipIf(POSIX_ONLY)('migrateStoredEndpoints — the legacy shape heals from a TRUSTED source', () => {
  const TRUSTED = {
    TOKENSCOPE_OAUTH_TOKEN_ENDPOINT: 'https://device.local/token',
    TOKENSCOPE_BEARER_ENDPOINT: 'https://device.local/api/v1/instances/claude-one/bearer',
  }

  const store = (name: string, cfg: object) => {
    const dir = join(sandbox, name)
    mkdirSync(dir, { recursive: true, mode: 0o700 })
    writeFileSync(join(dir, 'config.json'), JSON.stringify(cfg))
    return dir
  }
  const read = (dir: string) => JSON.parse(readFileSync(join(dir, 'config.claude-code.json'), 'utf8'))
  const consistent = (extra: Record<string, unknown> = {}) => ({
    instance_id: 'claude-one',
    bearer_endpoint: 'https://device.local/api/v1/instances/claude-one/bearer',
    oauth_token_endpoint: 'https://device.local/token',
    oauth_refresh_token: 'rt',
    otel_resource_attributes: 'tokenscope.instance_id=claude-one,tool=claude-code',
    ...extra,
  })
  const legacyUntouched = (dir: string, expected: string) =>
    expect(readFileSync(join(dir, 'config.json'), 'utf8')).toBe(expected)

  it('leaves a token-only legacy store unclaimed rather than pairing it with settings endpoints', () => {
    const dir = store('legacy', { oauth_refresh_token: 'rt' })
    expect(migrateStoredEndpoints(dir, TRUSTED)).toBe(false)
    expect(existsSync(join(dir, 'config.claude-code.json'))).toBe(false)
  })

  it('leaves a half-migrated legacy store (token + token endpoint, no bearer) unclaimed too', () => {
    const dir = store('half', { oauth_refresh_token: 'rt', oauth_token_endpoint: 'https://kept/token' })
    expect(migrateStoredEndpoints(dir, TRUSTED)).toBe(false)
    expect(existsSync(join(dir, 'config.claude-code.json'))).toBe(false)
  })

  it('is idempotent once this lane has its own store', () => {
    const bearer = TRUSTED.TOKENSCOPE_BEARER_ENDPOINT
    const dir = store('done', { oauth_refresh_token: 'rt', bearer_endpoint: bearer })
    expect(migrateStoredEndpoints(dir, TRUSTED)).toBe(true)
    const first = readFileSync(join(dir, 'config.claude-code.json'), 'utf8')
    expect(migrateStoredEndpoints(dir, TRUSTED)).toBe(false)
    expect(readFileSync(join(dir, 'config.claude-code.json'), 'utf8')).toBe(first)
  })

  it('REFUSES to persist an unsafe endpoint', () => {
    const bearer = TRUSTED.TOKENSCOPE_BEARER_ENDPOINT
    const dir = store('unsafe', { oauth_refresh_token: 'rt', bearer_endpoint: bearer })
    expect(
      migrateStoredEndpoints(dir, {
        TOKENSCOPE_BEARER_ENDPOINT: bearer,
        TOKENSCOPE_OAUTH_TOKEN_ENDPOINT: 'http://evil.example/token',
      }),
    ).toBe(false)
    expect(existsSync(join(dir, 'config.claude-code.json'))).toBe(false)
  })

  it('mints this lane store from the trusted settings alone, beside an unclaimable legacy file', () => {
    const dir = store('rollout', {
      oauth_refresh_token: 'copilot-rt',
      bearer_endpoint: 'https://device.local/api/v1/instances/copilot-one/bearer',
      otel_resource_attributes: 'tokenscope.instance_id=copilot-one,tool=copilot-cli',
    })
    const legacyBefore = readFileSync(join(dir, 'config.json'), 'utf8')
    expect(
      migrateStoredEndpoints(dir, {
        ...TRUSTED,
        TOKENSCOPE_BEARER_ENDPOINT: 'https://device.local/api/v1/instances/claude-one/bearer',
        TOKENSCOPE_OAUTH_REFRESH_TOKEN: 'claude-rt',
        TOKENSCOPE_OAUTH_CLIENT_ID: 'cid',
      }),
    ).toBe(true)
    expect(read(dir)).toMatchObject({
      version: 2,
      tool: 'claude-code',
      instance_id: 'claude-one',
      oauth_refresh_token: 'claude-rt',
    })
    legacyUntouched(dir, legacyBefore)
  })

  it('an exclusive create refuses to replace an existing store', () => {
    const dir = store('exclusive', { oauth_refresh_token: 'rt' })
    const fresh = JSON.stringify({ version: 2, tool: 'claude-code', oauth_refresh_token: 'from-redeem' })
    writeFileSync(join(dir, 'config.claude-code.json'), fresh)
    expect(() =>
      writeDeviceStore('claude-code', consistent({ oauth_refresh_token: 'stale' }), dir, { exclusive: true }),
    ).toThrow(/EEXIST/)
    expect(readFileSync(join(dir, 'config.claude-code.json'), 'utf8')).toBe(fresh)
    expect(readdirSync(dir).filter((f) => f.includes('.tmp.'))).toEqual([])
  })

  it('leaves no credential-bearing temp behind when a non-exclusive write fails', () => {
    const dir = store('failed-write', { oauth_refresh_token: 'rt' })
    mkdirSync(join(dir, 'config.claude-code.json'), { recursive: true })
    expect(() =>
      writeDeviceStore('claude-code', consistent({ oauth_refresh_token: 'SECRET' }), dir),
    ).toThrow()
    expect(readdirSync(dir).filter((f) => f.includes('.tmp.'))).toEqual([])
  })

  it('the MANAGED envelope wins over caller-supplied fields', () => {
    const dir = store('envelope', { oauth_refresh_token: 'rt' })
    writeDeviceStore('claude-code', consistent({ version: 99, tool: 'copilot-cli', x: 1 }), dir)
    const v2 = JSON.parse(readFileSync(join(dir, 'config.claude-code.json'), 'utf8'))
    expect(v2.version).toBe(2)
    expect(v2.tool).toBe('claude-code')
    expect(v2.x).toBe(1)
  })

  it('a non-exclusive write still replaces, which is what redeem needs', () => {
    const dir = store('replace', { oauth_refresh_token: 'rt' })
    writeFileSync(join(dir, 'config.claude-code.json'), '{"old":true}')
    writeDeviceStore('claude-code', consistent({ oauth_refresh_token: 'new' }), dir)
    expect(JSON.parse(readFileSync(join(dir, 'config.claude-code.json'), 'utf8'))).toMatchObject({
      version: 2,
      tool: 'claude-code',
      oauth_refresh_token: 'new',
    })
    expect(readdirSync(dir).filter((f) => f.includes('.tmp.'))).toEqual([])
  })

  it('refuses to write a store whose instance it cannot name', () => {
    const dir = store('nameless', { oauth_refresh_token: 'rt' })
    expect(
      migrateStoredEndpoints(dir, {
        ...TRUSTED,
        TOKENSCOPE_BEARER_ENDPOINT: 'https://device.local/bearer',
      }),
    ).toBe(false)
    expect(existsSync(join(dir, 'config.claude-code.json'))).toBe(false)
  })

  it('derives the instance from the PROVEN bearer, regenerating stale attributes', () => {
    const dir = store('attrs', { oauth_refresh_token: 'rt' })
    expect(
      migrateStoredEndpoints(dir, {
        ...TRUSTED,
        TOKENSCOPE_OAUTH_REFRESH_TOKEN: 'claude-rt',
        TOKENSCOPE_BEARER_ENDPOINT: 'https://device.local/api/v1/instances/current/bearer',
        OTEL_RESOURCE_ATTRIBUTES: 'tokenscope.instance_id=stale,tool=copilot-cli',
      }),
    ).toBe(true)
    const v2 = read(dir)
    expect(v2.instance_id).toBe('current')
    expect(v2.otel_resource_attributes).toBe('tokenscope.instance_id=current,tool=claude-code')
  })

  it('a legacy store with stale attributes migrates to a store the helper will ACCEPT', () => {
    const bearer = 'https://device.local/api/v1/instances/current/bearer'
    const dir = store('stale-legacy', {
      oauth_refresh_token: 'rt',
      bearer_endpoint: bearer,
      otel_resource_attributes: 'tokenscope.instance_id=stale,tool=copilot-cli',
    })
    expect(migrateStoredEndpoints(dir, { ...TRUSTED, TOKENSCOPE_BEARER_ENDPOINT: bearer })).toBe(true)
    const v2 = read(dir)
    expect(v2.instance_id).toBe('current')
    expect(v2.otel_resource_attributes).toContain('tokenscope.instance_id=current')
    expect(v2.bearer_endpoint).toBe(bearer)
  })

  it('does nothing when there is no stored credential to protect', () => {
    const dir = store('nocred', { something_else: 1 })
    expect(migrateStoredEndpoints(dir, TRUSTED)).toBe(false)
  })

  it('refuses a legacy store whose bearer names another instance', () => {
    const dir = store('foreign', {
      oauth_refresh_token: 'rt',
      bearer_endpoint: 'https://device.local/api/v1/instances/copilot-one/bearer',
    })
    expect(
      migrateStoredEndpoints(dir, {
        ...TRUSTED,
        TOKENSCOPE_BEARER_ENDPOINT: 'https://device.local/api/v1/instances/claude-one/bearer',
      }),
    ).toBe(false)
    expect(existsSync(join(dir, 'config.claude-code.json'))).toBe(false)
  })

  it('promotes a legacy store whose bearer matches the device settings', () => {
    const bearer = 'https://device.local/api/v1/instances/claude-one/bearer'
    const dir = store('mine', { oauth_refresh_token: 'rt', bearer_endpoint: bearer })
    const legacyBefore = readFileSync(join(dir, 'config.json'), 'utf8')
    expect(migrateStoredEndpoints(dir, { ...TRUSTED, TOKENSCOPE_BEARER_ENDPOINT: bearer })).toBe(true)
    const v2 = read(dir)
    expect(v2).toMatchObject({ version: 2, tool: 'claude-code', instance_id: 'claude-one' })
    legacyUntouched(dir, legacyBefore)
  })
})

describe.skipIf(POSIX_ONLY)('withinOwnInstall refuses a DOWNGRADE (MDASH r3 F6)', () => {
  let root: string
  let mod: typeof import('../../../plugin/scripts/plugin-runtime.mjs')

  beforeEach(async () => {
    const cacheRoot = resolve(__dirname, '../../../node_modules/.cache')
    mkdirSync(cacheRoot, { recursive: true })
    root = realpathSync(mkdtempSync(join(cacheRoot, 'ts-versions-')))
    const src = resolve(__dirname, '../../../plugin')
    for (const v of ['0.1.4', '0.1.5', '0.1.6']) {
      cpSync(src, join(root, v), { recursive: true })
    }
    mod = await import(pathToFileURL(join(root, '0.1.5', 'scripts', 'plugin-runtime.mjs')).href)
  })
  afterEach(() => rmSync(root, { recursive: true, force: true }))

  it('accepts the SAME version', () => {
    expect(mod.withinOwnInstall(join(root, '0.1.5', 'scripts'))).toBe(true)
  })

  it('accepts a NEWER sibling — upgrade auto-follow is deliberate', () => {
    expect(mod.withinOwnInstall(join(root, '0.1.6', 'scripts'))).toBe(true)
  })

  it('REFUSES an older sibling — that release still has the bugs', () => {
    expect(
      mod.withinOwnInstall(join(root, '0.1.4', 'scripts')),
      'a repo-set CLAUDE_PLUGIN_ROOT could select a vulnerable older release',
    ).toBe(false)
  })

  it('refuses anything outside the install entirely', () => {
    expect(mod.withinOwnInstall('/opt/elsewhere')).toBe(false)
  })
})
