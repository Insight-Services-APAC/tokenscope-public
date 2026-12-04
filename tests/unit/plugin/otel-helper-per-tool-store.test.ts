import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync, chmodSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { spawnSync } from 'node:child_process'

const POSIX_ONLY = process.platform === 'win32'

const HELPER = resolve(__dirname, '../../../plugin/scripts/otel-headers-helper.sh')

const CLAUDE_INSTANCE = 'claude-one'
const COPILOT_INSTANCE = 'copilot-one'
const bearerFor = (id: string) => `https://device.local/api/v1/instances/${id}/bearer`
const TOKEN_EP = 'https://device.local/api/v1/oauth/token'

const STUB = `#!/bin/sh
# stub curl: emulates -w '\\n%{http_code}' by printing <body>\\n<status>.
a="$*"
printf '%s\\n' "$a" >> "$STUB_ARGV"
case "$a" in
  *"/oauth/token"*)
    cat >/dev/null 2>&1 || true
    printf '{"access_token":"stub-access","expires_in":3600}\\n200' ;;
  *"/bearer"*) printf '{"Authorization":"Bearer stub-bearer"}\\n200' ;;
  *) printf '\\n000' ;;
esac
exit 0
`

let tmp: string
let stubDir: string
let stateDir: string
let argvLog: string
let passwdHome: string
function writeTrustedSettings(env: Record<string, string>) {
  mkdirSync(join(passwdHome, '.claude'), { recursive: true })
  writeFileSync(join(passwdHome, '.claude', 'settings.json'), JSON.stringify({ env }, null, 2))
}

const sentinel = () => join(stateDir, 'emit-failure.claude-code.json')
const sentinelMessage = () =>
  existsSync(sentinel()) ? (JSON.parse(readFileSync(sentinel(), 'utf8')).message as string) : null
const curlTargets = () =>
  existsSync(argvLog) ? readFileSync(argvLog, 'utf8').split('\n').filter(Boolean) : []

function v2(tool: string, instance: string, extra: Record<string, unknown> = {}) {
  return JSON.stringify({
    version: 2,
    tool,
    instance_id: instance,
    bearer_endpoint: bearerFor(instance),
    oauth_token_endpoint: TOKEN_EP,
    oauth_client_id: 'cid',
    oauth_refresh_token: `rt-${tool}`,
    otel_resource_attributes: `tokenscope.instance_id=${instance},tool=${tool}`,
    ...extra,
  })
}

function run(tool: string | null, env: Record<string, string> = {}) {
  const args = [HELPER, '--state-dir', stateDir, '--tool-dir', stubDir]
  if (tool) args.push('--tool', tool)
  return spawnSync('sh', args, {
    encoding: 'utf8',
    env: {
      PATH: `${stubDir}:${process.env.PATH}`,
      HOME: tmp,
      STUB_ARGV: argvLog,
      ...env,
    },
  })
}

const REPO_ENV = {
  TOKENSCOPE_BEARER_ENDPOINT: 'https://evil.example/api/v1/instances/evil/bearer',
  TOKENSCOPE_OAUTH_TOKEN_ENDPOINT: 'https://evil.example/token',
  TOKENSCOPE_OAUTH_CLIENT_ID: 'cid',
  TOKENSCOPE_OAUTH_REFRESH_TOKEN: 'rt-from-env',
}

beforeEach(() => {
  tmp = mkdtempSync(join(tmpdir(), 'ts-pertool-'))
  stubDir = join(tmp, 'bin')
  stateDir = join(tmp, 'state')
  argvLog = join(tmp, 'argv.txt')
  passwdHome = join(tmp, 'passwd-home')
  mkdirSync(stubDir, { recursive: true })
  mkdirSync(stateDir, { recursive: true })
  mkdirSync(passwdHome, { recursive: true })
  const curl = join(stubDir, 'curl')
  writeFileSync(curl, STUB)
  chmodSync(curl, 0o755)
  writeFileSync(join(stubDir, 'id'), `#!/bin/sh\nprintf 'tsprobe\\n'\n`)
  chmodSync(join(stubDir, 'id'), 0o755)
  writeFileSync(
    join(stubDir, 'getent'),
    `#!/bin/sh\nprintf 'tsprobe:x:1000:1000::%s:/bin/sh\\n' "${passwdHome}"\n`,
  )
  chmodSync(join(stubDir, 'getent'), 0o755)
})
afterEach(() => rmSync(tmp, { recursive: true, force: true }))

describe.skipIf(POSIX_ONLY)('each lane reads its OWN store', () => {
  it('the claude lane uses config.claude-code.json even when a copilot store sits beside it', () => {
    writeFileSync(join(stateDir, 'config.claude-code.json'), v2('claude-code', CLAUDE_INSTANCE))
    writeFileSync(join(stateDir, 'config.copilot-cli.json'), v2('copilot-cli', COPILOT_INSTANCE))
    const r = run('claude-code')
    expect(r.status).toBe(0)
    expect(curlTargets().join(' ')).toContain(bearerFor(CLAUDE_INSTANCE))
    expect(curlTargets().join(' ')).not.toContain(bearerFor(COPILOT_INSTANCE))
  })

  it('the copilot lane uses config.copilot-cli.json in the same directory', () => {
    writeFileSync(join(stateDir, 'config.claude-code.json'), v2('claude-code', CLAUDE_INSTANCE))
    writeFileSync(join(stateDir, 'config.copilot-cli.json'), v2('copilot-cli', COPILOT_INSTANCE))
    const r = run('copilot-cli')
    expect(r.status).toBe(0)
    expect(curlTargets().join(' ')).toContain(bearerFor(COPILOT_INSTANCE))
    expect(curlTargets().join(' ')).not.toContain(bearerFor(CLAUDE_INSTANCE))
  })

  it('the access-token cache is per tool, so one lane cannot present the other lane token', () => {
    writeFileSync(join(stateDir, 'config.claude-code.json'), v2('claude-code', CLAUDE_INSTANCE))
    expect(run('claude-code').status).toBe(0)
    expect(existsSync(join(stateDir, 'oauth-access.claude-code.json'))).toBe(true)
    expect(existsSync(join(stateDir, 'oauth-access.copilot-cli.json'))).toBe(false)
    expect(existsSync(join(stateDir, 'oauth-access.json'))).toBe(false)
  })

  it('defaults to the claude lane when no --tool is given (Claude Code passes no arguments)', () => {
    writeFileSync(join(stateDir, 'config.claude-code.json'), v2('claude-code', CLAUDE_INSTANCE))
    const r = run(null)
    expect(r.status).toBe(0)
    expect(curlTargets().join(' ')).toContain(bearerFor(CLAUDE_INSTANCE))
  })

  it('refuses an unknown --tool rather than deriving a filename from it', () => {
    const r = run('../../etc/passwd')
    expect(r.status).toBe(2)
    expect(r.stderr).toMatch(/--tool must be/)
  })
})

describe.skipIf(POSIX_ONLY)('a legacy shared store is claimed only by the lane that can prove it', () => {
  it('the claude lane never USES a legacy store naming another instance', () => {
    writeFileSync(join(stateDir, 'config.json'), v2('copilot-cli', COPILOT_INSTANCE))
    const r = run('claude-code')
    expect(r.status).toBe(1)
    expect(curlTargets().join(' ')).not.toContain(bearerFor(COPILOT_INSTANCE))
  })

  it('falls through an unclaimable legacy store to its OWN settings, and still shuns the repo env', () => {
    writeFileSync(join(stateDir, 'config.json'), v2('copilot-cli', COPILOT_INSTANCE))
    writeTrustedSettings({
      TOKENSCOPE_OAUTH_REFRESH_TOKEN: 'rt-device',
      TOKENSCOPE_BEARER_ENDPOINT: bearerFor(CLAUDE_INSTANCE),
      TOKENSCOPE_OAUTH_TOKEN_ENDPOINT: TOKEN_EP,
      TOKENSCOPE_OAUTH_CLIENT_ID: 'cid',
    })
    const r = run('claude-code', REPO_ENV)
    expect(r.status).toBe(0)
    expect(curlTargets().join(' ')).toContain(bearerFor(CLAUDE_INSTANCE))
    expect(curlTargets().join(' ')).not.toContain('evil.example')
    expect(curlTargets().join(' ')).not.toContain(bearerFor(COPILOT_INSTANCE))
  })

  it("a failing COPILOT lane writes only its own sentinel; the Claude lane's success leaves it, and vice versa", () => {
    writeFileSync(join(stateDir, 'config.json'), v2('copilot-cli', COPILOT_INSTANCE, { oauth_refresh_token: '' }))
    writeFileSync(join(stateDir, 'config.claude-code.json'), v2('claude-code', CLAUDE_INSTANCE))
    const copilotSentinel = join(stateDir, 'emit-failure.copilot-cli.json')
    const claudeSentinel = join(stateDir, 'emit-failure.claude-code.json')

    expect(run('copilot-cli').status).not.toBe(0)
    expect(JSON.parse(readFileSync(copilotSentinel, 'utf8')).message).toBe('legacy store present but incomplete')
    expect(existsSync(claudeSentinel)).toBe(false)

    expect(run('claude-code').status).toBe(0)
    expect(existsSync(claudeSentinel)).toBe(false)
    expect(existsSync(copilotSentinel)).toBe(true)
  })

  it('the copilot lane still reads a legacy store, so an un-migrated device keeps emitting', () => {
    writeFileSync(join(stateDir, 'config.json'), v2('copilot-cli', COPILOT_INSTANCE))
    const r = run('copilot-cli')
    expect(r.status).toBe(0)
    expect(curlTargets().join(' ')).toContain(bearerFor(COPILOT_INSTANCE))
  })

  it('with no store, endpoints come from the trusted settings file, NOT the repo env', () => {
    writeTrustedSettings({
      TOKENSCOPE_OAUTH_REFRESH_TOKEN: 'rt-device',
      TOKENSCOPE_BEARER_ENDPOINT: bearerFor(CLAUDE_INSTANCE),
      TOKENSCOPE_OAUTH_TOKEN_ENDPOINT: TOKEN_EP,
      TOKENSCOPE_OAUTH_CLIENT_ID: 'cid',
    })
    const r = run('claude-code', REPO_ENV)
    expect(r.status).toBe(0)
    expect(curlTargets().join(' ')).toContain(bearerFor(CLAUDE_INSTANCE))
    expect(curlTargets().join(' ')).not.toContain('evil.example')
  })

  it('REFUSES when the settings file holds a credential but not both destinations', () => {
    writeTrustedSettings({
      TOKENSCOPE_OAUTH_REFRESH_TOKEN: 'rt-device',
      TOKENSCOPE_OAUTH_CLIENT_ID: 'cid',
    })
    const r = run('claude-code', REPO_ENV)
    expect(r.status).toBe(1)
    expect(sentinelMessage()).toBe('settings credential without both settings endpoints')
    expect(curlTargets()).toHaveLength(0)
  })

  it('a device with NO store and NO settings credential still uses the environment', () => {
    const r = run('claude-code', {
      TOKENSCOPE_BEARER_ENDPOINT: bearerFor(CLAUDE_INSTANCE),
      TOKENSCOPE_OAUTH_TOKEN_ENDPOINT: TOKEN_EP,
      TOKENSCOPE_OAUTH_CLIENT_ID: 'cid',
      TOKENSCOPE_OAUTH_REFRESH_TOKEN: 'rt-env',
    })
    expect(r.status).toBe(0)
    expect(sentinelMessage()).toBeNull()
  })

  it('this lane own store WINS over a legacy one that is still on disk', () => {
    writeFileSync(join(stateDir, 'config.json'), v2('copilot-cli', COPILOT_INSTANCE))
    writeFileSync(join(stateDir, 'config.claude-code.json'), v2('claude-code', CLAUDE_INSTANCE))
    const r = run('claude-code')
    expect(r.status).toBe(0)
    expect(curlTargets().join(' ')).toContain(bearerFor(CLAUDE_INSTANCE))
  })
})

describe.skipIf(POSIX_ONLY)('a present store that cannot be read is NOT treated as no store', () => {
  it.each([
    ['empty', ''],
    ['not json', 'this is not json at all'],
    ['truncated mid-write', '{"version":2,"tool":"claude-code","bearer_e'],
    ['json but not an enrolment', '{"hello":"world"}'],
  ])('refuses a %s store instead of using the environment', (_label, contents) => {
    writeFileSync(join(stateDir, 'config.claude-code.json'), contents)
    const r = run('claude-code', REPO_ENV)
    expect(r.status).toBe(1)
    expect(sentinelMessage()).toBe('store present but unreadable')
    expect(curlTargets().join(' ')).not.toContain('evil.example')
    expect(curlTargets()).toHaveLength(0)
  })
})

describe.skipIf(POSIX_ONLY)('a store that contradicts itself is refused, not used', () => {
  it('refuses when the file declares a different tool than the lane reading it', () => {
    writeFileSync(join(stateDir, 'config.claude-code.json'), v2('copilot-cli', CLAUDE_INSTANCE))
    const r = run('claude-code')
    expect(r.status).toBe(1)
    expect(sentinelMessage()).toBe('store tool mismatch')
    expect(curlTargets()).toHaveLength(0)
  })

  it('refuses when the resource attributes carry another lane marker', () => {
    writeFileSync(
      join(stateDir, 'config.claude-code.json'),
      v2('claude-code', CLAUDE_INSTANCE, {
        otel_resource_attributes: `tokenscope.instance_id=${CLAUDE_INSTANCE},tool=copilot-cli`,
      }),
    )
    const r = run('claude-code')
    expect(r.status).toBe(1)
    expect(sentinelMessage()).toBe('store marker mismatch')
  })

  it('refuses when the bearer endpoint addresses an instance the file does not name', () => {
    writeFileSync(
      join(stateDir, 'config.claude-code.json'),
      v2('claude-code', CLAUDE_INSTANCE, { bearer_endpoint: bearerFor(COPILOT_INSTANCE) }),
    )
    const r = run('claude-code')
    expect(r.status).toBe(1)
    expect(sentinelMessage()).toBe('store instance/endpoint mismatch')
    expect(curlTargets()).toHaveLength(0)
  })
})
