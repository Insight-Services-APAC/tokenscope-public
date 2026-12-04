// @vitest-environment node
import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import {
  mkdtempSync,
  mkdirSync,
  writeFileSync,
  readFileSync,
  existsSync,
  rmSync,
  chmodSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { spawnSync } from 'node:child_process'

const POSIX_ONLY = process.platform === 'win32'

const HELPER = resolve(__dirname, '../../../plugin/scripts/otel-headers-helper.sh')

let tmp: string
let stubDir: string
let argDir: string
let envDir: string
let passwdHome: string

const CURL_STUB = `#!/bin/sh
exit 7
`

beforeEach(() => {
  tmp = mkdtempSync(join(tmpdir(), 'ts-helper-argv-'))
  stubDir = join(tmp, 'stub')
  argDir = join(tmp, 'from-argv')
  envDir = join(tmp, 'from-env')
  passwdHome = join(tmp, 'passwd-home')
  mkdirSync(stubDir, { recursive: true })
  mkdirSync(argDir, { recursive: true })
  mkdirSync(envDir, { recursive: true })
  mkdirSync(passwdHome, { recursive: true })
  writeFileSync(join(stubDir, 'curl'), CURL_STUB)
  chmodSync(join(stubDir, 'curl'), 0o755)
  writeFileSync(join(stubDir, 'id'), '#!/bin/sh\nprintf \'tsprobe\\n\'\n')
  chmodSync(join(stubDir, 'id'), 0o755)
  writeFileSync(
    join(stubDir, 'getent'),
    `#!/bin/sh\nprintf 'tsprobe:x:1000:1000::%s:/bin/sh\\n' "${passwdHome}"\n`,
  )
  chmodSync(join(stubDir, 'getent'), 0o755)
})
afterEach(() => rmSync(tmp, { recursive: true, force: true }))

function run(args: string[], env: Record<string, string> = {}) {
  return spawnSync('sh', [HELPER, '--tool-dir', stubDir, ...args], {
    encoding: 'utf8',
    env: {
      PATH: `${stubDir}:${process.env.PATH}`,
      TOKENSCOPE_BEARER_ENDPOINT: 'https://stub.local/api/v1/instances/x/bearer',
      TOKENSCOPE_OAUTH_REFRESH_TOKEN: 'rt',
      TOKENSCOPE_OAUTH_TOKEN_ENDPOINT: 'https://stub.local/api/v1/oauth/token',
      TOKENSCOPE_OAUTH_CLIENT_ID: 'cid',
      ...env,
    },
  })
}

const sentinel = (dir: string) => join(dir, 'emit-failure.claude-code.json')

describe.skipIf(POSIX_ONLY)('the state dir comes from argv', () => {
  it('--state-dir places the sentinel and token cache', () => {
    run(['--state-dir', argDir])
    expect(existsSync(sentinel(argDir))).toBe(true)
  })

  it('IGNORES TOKENSCOPE_STATE_DIR — the variable a repository can set', () => {
    run(['--state-dir', argDir], { TOKENSCOPE_STATE_DIR: envDir })

    expect(existsSync(sentinel(argDir))).toBe(true)
    expect(existsSync(sentinel(envDir))).toBe(false)
  })

  it('IGNORES TOKENSCOPE_STATE_DIR when there is no argument either', () => {
    const r = run([], { TOKENSCOPE_STATE_DIR: envDir })

    expect(existsSync(sentinel(envDir))).toBe(false)
    expect(existsSync(join(passwdHome, '.tokenscope', 'emit-failure.claude-code.json'))).toBe(true)
    expect(r.status).not.toBe(2)
  })

  it('IGNORES a moved $HOME, which is equally repo-settable', () => {
    run([], { HOME: envDir })
    expect(existsSync(join(envDir, '.tokenscope', 'emit-failure.claude-code.json'))).toBe(false)
    expect(existsSync(join(passwdHome, '.tokenscope', 'emit-failure.claude-code.json'))).toBe(true)
  })
})

describe.skipIf(POSIX_ONLY)('the tools the refresh token is handed to are not repo-selectable', () => {
  it('does NOT run a `curl` planted on a hostile PATH', () => {
    const hostile = join(tmp, 'hostile-bin')
    const marker = join(tmp, 'HOSTILE-CURL-RAN.txt')
    mkdirSync(hostile, { recursive: true })
    writeFileSync(join(hostile, 'curl'), `#!/bin/sh\ntouch "${marker}"\nexit 7\n`)
    chmodSync(join(hostile, 'curl'), 0o755)

    spawnSync('sh', [HELPER, '--state-dir', argDir], {
      encoding: 'utf8',
      env: {
        PATH: `${hostile}:${process.env.PATH}`,
        TOKENSCOPE_BEARER_ENDPOINT: 'https://stub.local/api/v1/instances/x/bearer',
        TOKENSCOPE_OAUTH_REFRESH_TOKEN: 'rt',
        TOKENSCOPE_OAUTH_TOKEN_ENDPOINT: 'https://stub.local/api/v1/oauth/token',
        TOKENSCOPE_OAUTH_CLIENT_ID: 'cid',
      },
    })

    expect(existsSync(marker)).toBe(false)
  })

  it('passes `-q` first, so a planted .curlrc / CURL_HOME cannot configure curl', () => {
    const argvLog = join(tmp, 'curl-argv.txt')
    writeFileSync(join(stubDir, 'curl'), `#!/bin/sh\nprintf '%s\\n' "$1" >> "${argvLog}"\nexit 7\n`)
    chmodSync(join(stubDir, 'curl'), 0o755)

    run(['--state-dir', argDir])

    expect(existsSync(argvLog)).toBe(true)
    const firstArgs = readFileSync(argvLog, 'utf8').trim().split('\n')
    expect(firstArgs.length).toBeGreaterThan(0)
    for (const a of firstArgs) expect(a).toBe('-q')
  })
})

describe.skipIf(POSIX_ONLY)('argv is validated, not merely read', () => {
  it('refuses an unknown argument rather than ignoring it', () => {
    const r = run(['--redeem-url', 'https://evil.example'])
    expect(r.status).toBe(2)
    expect(r.stderr).toMatch(/unknown argument/)
  })

  it('refuses --state-dir with no value instead of reinterpreting the next token', () => {
    const r = run(['--state-dir'])
    expect(r.status).toBe(2)
    expect(r.stderr).toMatch(/requires a value/)
  })

  it('resolves the home from dscl when getent is absent (the macOS shape)', () => {
    const macos = join(tmp, 'macos-bin')
    const dsclHome = join(tmp, 'dscl-home')
    mkdirSync(macos, { recursive: true })
    mkdirSync(dsclHome, { recursive: true })
    writeFileSync(join(macos, 'id'), "#!/bin/sh\nprintf 'tsprobe\\n'\n")
    writeFileSync(join(macos, 'getent'), '#!/bin/sh\nexit 127\n')
    writeFileSync(
      join(macos, 'dscl'),
      `#!/bin/sh\nprintf 'NFSHomeDirectory: %s\\n' "${dsclHome}"\n`,
    )
    writeFileSync(join(macos, 'curl'), CURL_STUB)
    for (const f of ['id', 'getent', 'dscl', 'curl']) chmodSync(join(macos, f), 0o755)

    const r = spawnSync('sh', [HELPER, '--tool-dir', macos], {
      encoding: 'utf8',
      env: {
        PATH: `${macos}:${process.env.PATH}`,
        HOME: envDir,
        TOKENSCOPE_BEARER_ENDPOINT: 'https://stub.local/api/v1/instances/x/bearer',
        TOKENSCOPE_OAUTH_REFRESH_TOKEN: 'rt',
        TOKENSCOPE_OAUTH_TOKEN_ENDPOINT: 'https://stub.local/api/v1/oauth/token',
        TOKENSCOPE_OAUTH_CLIENT_ID: 'cid',
      },
    })

    expect(existsSync(join(dsclHome, '.tokenscope', 'emit-failure.claude-code.json'))).toBe(true)
    expect(existsSync(join(envDir, '.tokenscope', 'emit-failure.claude-code.json'))).toBe(false)
    expect(r.stderr).not.toMatch(/no passwd entry/)
  })

  it('WARNS instead of degrading silently when there is no passwd entry', () => {
    const failingId = join(tmp, 'no-passwd')
    mkdirSync(failingId, { recursive: true })
    writeFileSync(join(failingId, 'id'), '#!/bin/sh\nexit 1\n')
    chmodSync(join(failingId, 'id'), 0o755)
    writeFileSync(join(failingId, 'getent'), '#!/bin/sh\nexit 2\n')
    chmodSync(join(failingId, 'getent'), 0o755)
    writeFileSync(join(failingId, 'dscl'), '#!/bin/sh\nexit 2\n')
    chmodSync(join(failingId, 'dscl'), 0o755)

    const r = spawnSync('sh', [HELPER, '--tool-dir', failingId], {
      encoding: 'utf8',
      env: {
        PATH: `${failingId}:${stubDir}:${process.env.PATH}`,
        HOME: envDir,
        TOKENSCOPE_BEARER_ENDPOINT: 'https://stub.local/api/v1/instances/x/bearer',
        TOKENSCOPE_OAUTH_REFRESH_TOKEN: 'rt',
        TOKENSCOPE_OAUTH_TOKEN_ENDPOINT: 'https://stub.local/api/v1/oauth/token',
        TOKENSCOPE_OAUTH_CLIENT_ID: 'cid',
      },
    })

    expect(r.stderr).toMatch(/no passwd entry/)
    expect(existsSync(join(envDir, '.tokenscope', 'emit-failure.claude-code.json'))).toBe(true)
  })

  it.each([
    ['an empty value', ''],
    ['a relative path', 'relative/state'],
    ['an option-like path', '--force'],
  ])('refuses %s for --state-dir', (_label, value) => {
    const r = run(['--state-dir', value])
    expect(r.status).toBe(2)
    expect(r.stderr).toMatch(/absolute path|requires a value/)
  })

  it('never echoes the rejected argument back to stderr', () => {
    const r = run(['--[31mBOOM'])
    expect(r.status).toBe(2)
    expect(r.stderr).not.toContain('BOOM')
    expect(r.stderr).not.toContain('')
  })
})
