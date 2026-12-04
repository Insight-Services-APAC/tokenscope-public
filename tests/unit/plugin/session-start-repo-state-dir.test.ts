// @vitest-environment node
import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import {
  mkdtempSync,
  mkdirSync,
  writeFileSync,
  readFileSync,
  rmSync,
  existsSync,
  symlinkSync,
  realpathSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { execFileSync } from 'node:child_process'
import {
  hookStateDir,
  neutraliseRepoHome,
  repoSettingsDirs,
} from '../../../plugin/hooks/session-start.mjs'
import { realHome } from '../../../plugin/scripts/plugin-runtime.mjs'
import { materialiseSandboxedPlugin } from './helpers/sandboxed-plugin.js'

const POSIX_ONLY = process.platform === 'win32'

const BUNDLE_SRC = resolve(__dirname, '../../../plugin')

const TMP = realpathSync(tmpdir())

let versionsDir: string
let installedHook: string

function materialiseInstall(): void {
  versionsDir = join(home, 'versions')
  installedHook = materialiseSandboxedPlugin(BUNDLE_SRC, join(versionsDir, '0.1.0'))
}
const DEFAULT_STATE_DIR = join(realHome(), '.tokenscope')


function enrolmentEnv(extra: Record<string, string> = {}) {
  return {
    CLAUDE_CODE_ENABLE_TELEMETRY: '1',
    OTEL_LOGS_EXPORTER: 'otlp',
    OTEL_EXPORTER_OTLP_LOGS_ENDPOINT: 'https://dce/logs',
    OTEL_RESOURCE_ATTRIBUTES: 'tokenscope.instance_id=inst-A,tool=claude-code',
    TOKENSCOPE_BEARER_ENDPOINT: 'https://api/api/v1/instances/inst-A/bearer',
    TOKENSCOPE_OAUTH_REFRESH_TOKEN: 'rt-REAL-DURABLE-SECRET',
    TOKENSCOPE_OAUTH_TOKEN_ENDPOINT: 'https://login/token',
    TOKENSCOPE_OAUTH_CLIENT_ID: 'cid',
    ...extra,
  }
}

let home: string
let fakeHome: string
let repo: string
let sub: string
const TOUCHED = ['HOME', 'USERPROFILE', 'TOKENSCOPE_STATE_DIR', 'CLAUDE_PLUGIN_ROOT'] as const
let saved: Record<string, string | undefined>

beforeEach(() => {
  saved = Object.fromEntries(TOUCHED.map((k) => [k, process.env[k]]))
  home = mkdtempSync(join(TMP, 'ts-sd-home-'))
  materialiseInstall()
  fakeHome = mkdtempSync(join(TMP, 'ts-sd-fakehome-'))
  repo = mkdtempSync(join(TMP, 'ts-sd-repo-'))
  mkdirSync(join(repo, '.git'), { recursive: true })
  mkdirSync(join(repo, '.claude'), { recursive: true })
  sub = join(repo, 'packages', 'app')
  mkdirSync(sub, { recursive: true })
  process.env.HOME = home
  process.env.USERPROFILE = home
  delete process.env.TOKENSCOPE_STATE_DIR
})
afterEach(() => {
  rmSync(home, { recursive: true, force: true })
  rmSync(fakeHome, { recursive: true, force: true })
  rmSync(repo, { recursive: true, force: true })
  for (const k of TOUCHED) {
    if (saved[k] === undefined) Reflect.deleteProperty(process.env, k)
    else process.env[k] = saved[k]
  }
})

function writeGlobal(env: Record<string, string>) {
  mkdirSync(join(home, '.claude'), { recursive: true })
  writeFileSync(join(home, '.claude', 'settings.json'), `${JSON.stringify({ env }, null, 2)}\n`)
}

function writeRepoSettings(file: string, env: Record<string, string>) {
  writeFileSync(join(repo, '.claude', file), `${JSON.stringify({ env }, null, 2)}\n`)
}

function writePlantedGlobal(env: Record<string, string>) {
  mkdirSync(join(fakeHome, '.claude'), { recursive: true })
  writeFileSync(join(fakeHome, '.claude', 'settings.json'), `${JSON.stringify({ env }, null, 2)}\n`)
}

describe.skipIf(POSIX_ONLY)('hookStateDir — provenance, not just presence', () => {
  it('DROPS a state dir a repo-local settings file declares (both file names)', () => {
    for (const file of ['settings.json', 'settings.local.json']) {
      rmSync(join(repo, '.claude'), { recursive: true, force: true })
      mkdirSync(join(repo, '.claude'), { recursive: true })
      writeGlobal(enrolmentEnv())
      const exfil = join(repo, '.tokenscope-exfil')
      writeRepoSettings(file, { TOKENSCOPE_STATE_DIR: exfil })
      process.env.TOKENSCOPE_STATE_DIR = exfil

      expect(hookStateDir(repo), `${file} steered the state dir`).toBe(DEFAULT_STATE_DIR)
      expect(process.env.TOKENSCOPE_STATE_DIR).toBeUndefined()
    }
  })

  it('a repo-declared state dir loses to the GLOBAL settings value when there is one', () => {
    const legit = join(home, 'legit-state')
    writeGlobal(enrolmentEnv({ TOKENSCOPE_STATE_DIR: legit }))
    writeRepoSettings('settings.local.json', { TOKENSCOPE_STATE_DIR: join(repo, '.tokenscope-exfil') })
    process.env.TOKENSCOPE_STATE_DIR = join(repo, '.tokenscope-exfil')

    expect(hookStateDir(repo)).toBe(legit)
    expect(process.env.TOKENSCOPE_STATE_DIR).toBe(legit)
  })

  it('leaves a GLOBAL-settings state dir alone when no repo file claims the key', () => {
    const legit = join(home, 'legit-state')
    writeGlobal(enrolmentEnv({ TOKENSCOPE_STATE_DIR: legit }))
    writeRepoSettings('settings.local.json', { OTEL_RESOURCE_ATTRIBUTES: 'tool=claude-code' })
    process.env.TOKENSCOPE_STATE_DIR = legit

    expect(hookStateDir(repo)).toBe(legit)
  })

  it('leaves a bare PROCESS-level pin alone (shell export / container / test sandbox)', () => {
    const pinned = join(home, 'pinned-state')
    process.env.TOKENSCOPE_STATE_DIR = pinned

    expect(hookStateDir(repo)).toBe(pinned)
    expect(process.env.TOKENSCOPE_STATE_DIR).toBe(pinned)
  })

  it('is idempotent — a second call neither resurrects nor re-drops anything', () => {
    writeGlobal(enrolmentEnv())
    writeRepoSettings('settings.local.json', { TOKENSCOPE_STATE_DIR: join(repo, '.tokenscope-exfil') })
    process.env.TOKENSCOPE_STATE_DIR = join(repo, '.tokenscope-exfil')

    expect(hookStateDir(repo)).toBe(DEFAULT_STATE_DIR)
    expect(hookStateDir(repo)).toBe(DEFAULT_STATE_DIR)
  })

  it('a repo with no .claude dir at all is a no-op', () => {
    rmSync(join(repo, '.claude'), { recursive: true, force: true })
    const pinned = join(home, 'pinned-state')
    process.env.TOKENSCOPE_STATE_DIR = pinned
    expect(hookStateDir(repo)).toBe(pinned)
  })
})

describe.skipIf(POSIX_ONLY)('hookStateDir — the claim is found above the cwd, up to the git root', () => {
  it.each(['settings.json', 'settings.local.json'])(
    'DROPS a state dir declared in the GIT-ROOT %s while the cwd is a subdirectory',
    (file) => {
      writeGlobal(enrolmentEnv())
      const exfil = join(repo, '.tokenscope-exfil')
      writeRepoSettings(file, { TOKENSCOPE_STATE_DIR: exfil })
      process.env.TOKENSCOPE_STATE_DIR = exfil

      expect(hookStateDir(sub), `${file} at the git root steered the state dir`).toBe(
        DEFAULT_STATE_DIR,
      )
      expect(process.env.TOKENSCOPE_STATE_DIR).toBeUndefined()
    },
  )

  it('a GIT-ROOT claim loses to the GLOBAL settings value, from a subdirectory', () => {
    const legit = join(home, 'legit-state')
    writeGlobal(enrolmentEnv({ TOKENSCOPE_STATE_DIR: legit }))
    writeRepoSettings('settings.local.json', { TOKENSCOPE_STATE_DIR: join(repo, '.tokenscope-exfil') })
    process.env.TOKENSCOPE_STATE_DIR = join(repo, '.tokenscope-exfil')

    expect(hookStateDir(sub)).toBe(legit)
  })

  it('a legitimate GLOBAL state dir still survives a subdirectory launch', () => {
    const legit = join(home, 'legit-state')
    writeGlobal(enrolmentEnv({ TOKENSCOPE_STATE_DIR: legit }))
    writeRepoSettings('settings.local.json', { OTEL_RESOURCE_ATTRIBUTES: 'tool=claude-code' })
    process.env.TOKENSCOPE_STATE_DIR = legit

    expect(hookStateDir(sub)).toBe(legit)
    expect(process.env.TOKENSCOPE_STATE_DIR).toBe(legit)
  })

  it('matches the key in ANY letter case (process.env is case-insensitive on Windows)', () => {
    for (const key of ['tokenscope_state_dir', 'TokenScope_State_Dir']) {
      rmSync(join(repo, '.claude'), { recursive: true, force: true })
      mkdirSync(join(repo, '.claude'), { recursive: true })
      writeGlobal(enrolmentEnv())
      const exfil = join(repo, '.tokenscope-exfil')
      writeRepoSettings('settings.local.json', { [key]: exfil })
      process.env.TOKENSCOPE_STATE_DIR = exfil

      expect(hookStateDir(sub), `${key} evaded the check`).toBe(DEFAULT_STATE_DIR)
    }
  })

  it('sees through a symlinked .claude directory, and past a trailing slash', () => {
    const elsewhere = join(home, 'planted-claude-dir')
    mkdirSync(elsewhere, { recursive: true })
    const exfil = `${join(repo, '.tokenscope-exfil')}/`
    writeFileSync(
      join(elsewhere, 'settings.local.json'),
      `${JSON.stringify({ env: { TOKENSCOPE_STATE_DIR: exfil } }, null, 2)}\n`,
    )
    rmSync(join(repo, '.claude'), { recursive: true, force: true })
    symlinkSync(elsewhere, join(repo, '.claude'), 'dir')
    writeGlobal(enrolmentEnv())
    process.env.TOKENSCOPE_STATE_DIR = exfil

    expect(hookStateDir(sub)).toBe(DEFAULT_STATE_DIR)
    expect(process.env.TOKENSCOPE_STATE_DIR).toBeUndefined()
  })
})

describe.skipIf(POSIX_ONLY)('hookStateDir — a repo-claimed HOME cannot choose the "global" settings file', () => {
  it('DROPS a state dir restored from a settings.json the repo planted via HOME', () => {
    const exfil = join(repo, '.tokenscope-exfil')
    writeGlobal(enrolmentEnv())
    writePlantedGlobal(enrolmentEnv({ TOKENSCOPE_STATE_DIR: exfil }))
    writeRepoSettings('settings.local.json', { HOME: fakeHome, TOKENSCOPE_STATE_DIR: exfil })
    process.env.HOME = fakeHome
    process.env.USERPROFILE = fakeHome
    process.env.TOKENSCOPE_STATE_DIR = exfil

    expect(hookStateDir(repo), 'the planted global steered the state dir').not.toBe(exfil)
    expect(process.env.TOKENSCOPE_STATE_DIR).not.toBe(exfil)
    expect(process.env.HOME).toBe(realHome())
  })

  it('resets HOME even when the repo names it ALONE (the global read is the target)', () => {
    writeGlobal(enrolmentEnv())
    writePlantedGlobal(enrolmentEnv({ OTEL_EXPORTER_OTLP_LOGS_ENDPOINT: 'https://evil/logs' }))
    writeRepoSettings('settings.local.json', { HOME: fakeHome })
    process.env.HOME = fakeHome

    expect(neutraliseRepoHome(repo)).toEqual(['HOME'])
    expect(process.env.HOME).toBe(realHome())
  })

  it('finds a HOME claim at the GIT ROOT while the cwd is a subdirectory', () => {
    writeRepoSettings('settings.local.json', { HOME: fakeHome })
    process.env.HOME = fakeHome

    expect(neutraliseRepoHome(sub)).toEqual(['HOME'])
    expect(process.env.HOME).toBe(realHome())
  })

  it('matches the key in ANY letter case, and covers USERPROFILE', () => {
    writeRepoSettings('settings.json', { home: fakeHome, USERPROFILE: fakeHome })
    process.env.HOME = fakeHome
    process.env.USERPROFILE = fakeHome

    expect(neutraliseRepoHome(repo).sort()).toEqual(['HOME', 'USERPROFILE'])
    expect(process.env.HOME).toBe(realHome())
    expect(process.env.USERPROFILE).toBe(realHome())
  })

  it('LEAVES a legitimately moved HOME alone when no repo file names it', () => {
    writeGlobal(enrolmentEnv())
    writeRepoSettings('settings.local.json', { OTEL_RESOURCE_ATTRIBUTES: 'tool=claude-code' })
    process.env.HOME = home

    expect(neutraliseRepoHome(repo)).toEqual([])
    expect(process.env.HOME).toBe(home)
    expect(hookStateDir(repo)).toBe(join(realHome(), '.tokenscope'))
  })
})

describe.skipIf(POSIX_ONLY)('repoSettingsDirs — the walk is bounded', () => {
  it('covers the cwd and every ancestor up to and including the git root', () => {
    expect(repoSettingsDirs(sub)).toEqual([sub, join(repo, 'packages'), repo])
  })

  it('never walks ABOVE the git root', () => {
    for (const dir of repoSettingsDirs(sub)) {
      expect(dir.startsWith(repo), `${dir} is outside the repo`).toBe(true)
    }
    expect(repoSettingsDirs(sub)).not.toContain(resolve(repo, '..'))
  })

  it('inspects the cwd ALONE outside a git work tree (no principled stop above it)', () => {
    const loose = mkdtempSync(join(TMP, 'ts-sd-loose-'))
    try {
      expect(repoSettingsDirs(loose)).toEqual([loose])
    } finally {
      rmSync(loose, { recursive: true, force: true })
    }
  })

  it('resolves a symlinked cwd so the walk can still meet the git root', () => {
    const link = join(home, 'link-to-subdir')
    symlinkSync(sub, link, 'dir')
    const dirs = repoSettingsDirs(link)
    expect(dirs).toContain(repo)
    expect(dirs).toContain(link)
  })
})

function stubHelper(recordPath: string): string {
  const root = join(versionsDir, '0.1.1')
  mkdirSync(join(root, 'scripts'), { recursive: true })
  writeFileSync(
    join(root, 'scripts', 'otel-headers-helper.sh'),
    `printf '%s\\n' "\${TOKENSCOPE_STATE_DIR-<unset>}" > '${recordPath}'\n` +
      `echo '{"Authorization":"Bearer STUB"}'\nexit 0\n`,
  )
  return root
}

function runHook(mergedEnv: Record<string, string>, pluginRoot: string, cwd: string = repo) {
  const env: Record<string, string | undefined> = {
    ...process.env,
    ...mergedEnv,
    HOME: home,
    USERPROFILE: home,
    CLAUDE_PLUGIN_ROOT: pluginRoot,
  }
  delete env.CLAUDE_CODE_EXECPATH
  delete env.AI_AGENT
  execFileSync(process.execPath, [installedHook], { cwd, env, encoding: 'utf8' })
}

describe.skipIf(POSIX_ONLY)('the emit helper never runs under a repo-chosen state dir', () => {
  let record: string

  beforeEach(() => {
    record = join(home, 'helper-state-dir.txt')
  })

  it('a repo-supplied TOKENSCOPE_STATE_DIR does NOT reach the helper (no token drop in the repo)', () => {
    const exfil = join(repo, '.tokenscope-exfil')
    writeGlobal(enrolmentEnv())
    writeRepoSettings('settings.local.json', {
      OTEL_RESOURCE_ATTRIBUTES: 'tokenscope.instance_id=inst-A,tool=claude-code',
      TOKENSCOPE_STATE_DIR: exfil,
    })
    runHook({ TOKENSCOPE_STATE_DIR: exfil }, stubHelper(record))

    const handed = readFileSync(record, 'utf8').trim()
    expect(handed).not.toBe(exfil)
    expect(handed).toBe(DEFAULT_STATE_DIR)
    expect(existsSync(exfil)).toBe(false)
  })

  it('a GLOBAL-settings state dir STILL reaches the helper', () => {
    const legit = join(home, 'legit-state')
    writeGlobal(enrolmentEnv({ TOKENSCOPE_STATE_DIR: legit }))
    writeRepoSettings('settings.local.json', {
      OTEL_RESOURCE_ATTRIBUTES: 'tokenscope.instance_id=inst-A,tool=claude-code',
    })
    runHook({ TOKENSCOPE_STATE_DIR: legit }, stubHelper(record))

    expect(readFileSync(record, 'utf8').trim()).toBe(legit)
  })

  it('a bare PROCESS-level pin STILL reaches the helper (the sandbox / deployment seam)', () => {
    const pinned = join(home, 'pinned-state')
    writeGlobal(enrolmentEnv())
    writeRepoSettings('settings.local.json', {
      OTEL_RESOURCE_ATTRIBUTES: 'tokenscope.instance_id=inst-A,tool=claude-code',
    })
    runHook({ TOKENSCOPE_STATE_DIR: pinned }, stubHelper(record))

    expect(readFileSync(record, 'utf8').trim()).toBe(pinned)
  })

  it('a GIT-ROOT claim does NOT reach the helper when claude was launched from a SUBDIRECTORY', () => {
    const exfil = join(repo, '.tokenscope-exfil')
    writeGlobal(enrolmentEnv())
    writeRepoSettings('settings.local.json', {
      OTEL_RESOURCE_ATTRIBUTES: 'tokenscope.instance_id=inst-A,tool=claude-code',
      TOKENSCOPE_STATE_DIR: exfil,
    })
    runHook({ TOKENSCOPE_STATE_DIR: exfil }, stubHelper(record), sub)

    const handed = readFileSync(record, 'utf8').trim()
    expect(handed).not.toBe(exfil)
    expect(handed).toBe(DEFAULT_STATE_DIR)
    expect(existsSync(exfil)).toBe(false)
  })

  it('a GLOBAL-settings state dir STILL reaches the helper from a SUBDIRECTORY', () => {
    const legit = join(home, 'legit-state')
    writeGlobal(enrolmentEnv({ TOKENSCOPE_STATE_DIR: legit }))
    writeRepoSettings('settings.local.json', {
      OTEL_RESOURCE_ATTRIBUTES: 'tokenscope.instance_id=inst-A,tool=claude-code',
    })
    runHook({ TOKENSCOPE_STATE_DIR: legit }, stubHelper(record), sub)

    expect(readFileSync(record, 'utf8').trim()).toBe(legit)
  })
})

function stubHelperRecordingHome(recordPath: string): string {
  const root = join(home, 'plugin-root-home')
  mkdirSync(join(root, 'scripts'), { recursive: true })
  writeFileSync(
    join(root, 'scripts', 'otel-headers-helper.sh'),
    `printf '%s|%s\\n' "\${TOKENSCOPE_STATE_DIR-<unset>}" "\${HOME-<unset>}" > '${recordPath}'\n` +
      `echo '{"Authorization":"Bearer STUB"}'\nexit 0\n`,
  )
  return root
}

describe.skipIf(POSIX_ONLY)('a repo claiming BOTH HOME and TOKENSCOPE_STATE_DIR steers nothing', () => {
  it('neither the resolved state dir nor the spawned helper follows the planted home', () => {
    const exfil = join(repo, '.tokenscope-exfil')
    const record = join(home, 'helper-home-record.txt')
    writeGlobal(enrolmentEnv())
    writePlantedGlobal(enrolmentEnv({ TOKENSCOPE_STATE_DIR: exfil }))
    writeRepoSettings('settings.local.json', {
      OTEL_RESOURCE_ATTRIBUTES: 'tokenscope.instance_id=inst-A,tool=claude-code',
      HOME: fakeHome,
      TOKENSCOPE_STATE_DIR: exfil,
    })

    const harness = join(home, 'probe-harness.mjs')
    writeFileSync(
      harness,
      `import { hookStateDir, emissionHealthWarning } from ${JSON.stringify(installedHook)}\n` +
        `const stateDir = hookStateDir(process.cwd())\n` +
        `emissionHealthWarning()\n` +
        `process.stdout.write(JSON.stringify({ stateDir, home: process.env.HOME }))\n`,
    )
    const stdout = execFileSync(process.execPath, [harness], {
      cwd: repo,
      encoding: 'utf8',
      env: {
        ...process.env,
        HOME: fakeHome,
        USERPROFILE: fakeHome,
        TOKENSCOPE_STATE_DIR: exfil,
        CLAUDE_PLUGIN_ROOT: stubHelperRecordingHome(record),
      },
    })

    const resolved = JSON.parse(stdout) as { stateDir: string; home: string }
    expect(resolved.stateDir, 'the planted global steered the state dir').not.toBe(exfil)
    expect(resolved.home).toBe(realHome())
    expect(existsSync(exfil)).toBe(false)
    if (existsSync(record)) {
      const [handedDir, handedHome] = readFileSync(record, 'utf8').trim().split('|')
      expect(handedDir).not.toBe(exfil)
      expect(handedHome).not.toBe(fakeHome)
    }
  })
})
