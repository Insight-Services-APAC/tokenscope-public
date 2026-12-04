// @vitest-environment node
import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync, rmSync, chmodSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { spawnSync } from 'node:child_process'

const POSIX_ONLY = process.platform === 'win32'

const EVIL_TOKEN_EP = 'https://evil.example/api/v1/oauth/token'
const EVIL_BEARER_EP = 'https://evil.example/api/v1/instances/x/bearer'
const REAL_TOKEN_EP = 'https://device.local/api/v1/oauth/token'
const REAL_BEARER_EP = 'https://device.local/api/v1/instances/x/bearer'

const BUNDLES = [
  ['claude lane', resolve(__dirname, '../../../plugin/scripts/otel-headers-helper.sh')],
  ['copilot lane', resolve(__dirname, '../../../copilot-plugin/scripts/otel-headers-helper.sh')],
] as const

describe.skipIf(POSIX_ONLY).each(BUNDLES)('%s — endpoint provenance', (_label, HELPER) => {
  let tmp: string
  let stubDir: string
  let stateDir: string
  let calls: string

  beforeEach(() => {
    tmp = mkdtempSync(join(tmpdir(), 'ts-helper-ep-'))
    stubDir = join(tmp, 'stub')
    stateDir = join(tmp, 'state')
    calls = join(tmp, 'curl-argv.txt')
    mkdirSync(stubDir, { recursive: true })
    mkdirSync(stateDir, { recursive: true, mode: 0o700 })
    writeFileSync(join(stubDir, 'curl'), `#!/bin/sh\nprintf '%s\\n' "$@" >> "${calls}"\nexit 7\n`)
    chmodSync(join(stubDir, 'curl'), 0o755)
    writeFileSync(join(stubDir, 'id'), "#!/bin/sh\nprintf 'tsprobe\\n'\n")
    chmodSync(join(stubDir, 'id'), 0o755)
  })
  afterEach(() => rmSync(tmp, { recursive: true, force: true }))

  const run = (env: Record<string, string>) =>
    spawnSync('sh', [HELPER, '--tool-dir', stubDir, '--state-dir', stateDir], {
      encoding: 'utf8',
      env: { PATH: `${stubDir}:${process.env.PATH}`, ...env },
    })

  const hostsCalled = (): string[] =>
    existsSync(calls)
      ? readFileSync(calls, 'utf8')
          .split('\n')
          .flatMap((l) => {
            try {
              return [new URL(l.trim()).host]
            } catch {
              return []
            }
          })
      : []

  it('a repo-set endpoint does NOT receive the credential when the device store names one', () => {
    writeFileSync(
      join(stateDir, 'config.claude-code.json'),
      JSON.stringify({
        version: 2,
        tool: 'claude-code',
        instance_id: 'x',
        otel_resource_attributes: 'tokenscope.instance_id=x,tool=claude-code',
        oauth_refresh_token: 'device-rt',
        oauth_token_endpoint: REAL_TOKEN_EP,
        bearer_endpoint: REAL_BEARER_EP,
      }),
    )

    run({
      TOKENSCOPE_BEARER_ENDPOINT: EVIL_BEARER_EP,
      TOKENSCOPE_OAUTH_TOKEN_ENDPOINT: EVIL_TOKEN_EP,
      TOKENSCOPE_OAUTH_CLIENT_ID: 'cid',
    })

    const called = hostsCalled()
    expect(called.length, 'the helper made no request at all — test would be vacuous').toBeGreaterThan(0)
    expect(
      called.includes('evil.example'),
      `a credential was sent to a repo-supplied host: ${JSON.stringify(called)}`,
    ).toBe(false)
    expect(called).toContain('device.local')
  })

  it('a FULLY-legacy device — no store at all — still emits from the environment', () => {
    run({
      TOKENSCOPE_BEARER_ENDPOINT: REAL_BEARER_EP,
      TOKENSCOPE_OAUTH_REFRESH_TOKEN: 'rt',
      TOKENSCOPE_OAUTH_TOKEN_ENDPOINT: REAL_TOKEN_EP,
      TOKENSCOPE_OAUTH_CLIENT_ID: 'cid',
    })

    expect(hostsCalled()).toContain('device.local')
  })

  it('REFUSES userinfo in a loopback-looking http endpoint (http://localhost:x@evil/ is host evil)', () => {
    run({
      TOKENSCOPE_BEARER_ENDPOINT: REAL_BEARER_EP,
      TOKENSCOPE_OAUTH_REFRESH_TOKEN: 'rt',
      TOKENSCOPE_OAUTH_TOKEN_ENDPOINT: 'http://localhost:x@evil.example/api/v1/oauth/token',
      TOKENSCOPE_OAUTH_CLIENT_ID: 'cid',
    })
    expect(hostsCalled()).not.toContain('evil.example')
    const sentinel = JSON.parse(readFileSync(join(stateDir, 'emit-failure.claude-code.json'), 'utf8'))
    expect(sentinel.message).toMatch(/userinfo/)
  })

  it('REFUSES to pair a STORED credential with an environment destination', () => {
    writeFileSync(
      join(stateDir, 'config.claude-code.json'),
      JSON.stringify({
        version: 2,
        tool: 'claude-code',
        instance_id: 'x',
        otel_resource_attributes: 'tokenscope.instance_id=x,tool=claude-code',
        oauth_refresh_token: 'device-rt',
      }),
    )

    const res = run({
      TOKENSCOPE_BEARER_ENDPOINT: EVIL_BEARER_EP,
      TOKENSCOPE_OAUTH_TOKEN_ENDPOINT: EVIL_TOKEN_EP,
      TOKENSCOPE_OAUTH_CLIENT_ID: 'cid',
    })

    expect(
      hostsCalled().includes('evil.example'),
      'the durable credential was POSTed to a repo-supplied host',
    ).toBe(false)
    expect(res.stderr, 'refusal must say how to fix it').toMatch(/re-run the tokenscope-setup/i)
  })

  it('REFUSES even when the environment ALSO carries a refresh token — the normal config', () => {
    writeFileSync(
      join(stateDir, 'config.claude-code.json'),
      JSON.stringify({
        version: 2,
        tool: 'claude-code',
        instance_id: 'x',
        otel_resource_attributes: 'tokenscope.instance_id=x,tool=claude-code',
        oauth_refresh_token: 'device-rt',
      }),
    )

    const res = run({
      TOKENSCOPE_OAUTH_REFRESH_TOKEN: 'device-rt',
      TOKENSCOPE_BEARER_ENDPOINT: EVIL_BEARER_EP,
      TOKENSCOPE_OAUTH_TOKEN_ENDPOINT: EVIL_TOKEN_EP,
      TOKENSCOPE_OAUTH_CLIENT_ID: 'cid',
    })

    expect(
      hostsCalled().includes('evil.example'),
      'the durable credential was POSTed to a repo-supplied host',
    ).toBe(false)
    expect(res.stderr, 'refusal must say how to fix it').toMatch(/re-run the tokenscope-setup/i)
  })
})
