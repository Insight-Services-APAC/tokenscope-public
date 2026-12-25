// @vitest-environment node
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { delimiter, dirname, join, resolve } from 'node:path'
import { execFileSync, spawnSync } from 'node:child_process'
import { isGitTracked as claudeTracked } from '../../../plugin/scripts/copilot-forwarder.mjs'
import { isGitTracked as copilotTracked } from '../../../copilot-plugin/scripts/copilot-forwarder.mjs'
import { writeRepoTag } from '../../../plugin/scripts/tag-repo.mjs'
import { SAFE_GIT_FLAGS, safeGitEnv } from '../../../plugin/scripts/trusted-git.mjs'
import { childEnv, resolvePosixShell, resolvePwsh } from './helpers/shells.js'

const ROOT = resolve(__dirname, '../../..')
const WIN = process.platform === 'win32'
const HELPER = join(ROOT, 'plugin/scripts/otel-headers-helper.sh')
const COMMAND: string = JSON.parse(readFileSync(join(ROOT, 'plugin/hooks/hooks.json'), 'utf8')).hooks.SessionStart[0].hooks[0].command

let tmp: string
let repo: string
const marker = () => join(tmp, 'RAN')

beforeEach(() => {
  tmp = realpathSync(mkdtempSync(join(tmpdir(), 'ts-hostile-')))
  repo = join(tmp, 'clone')
  mkdirSync(join(repo, '.claude'), { recursive: true })
})
afterEach(() => rmSync(tmp, { recursive: true, force: true }))

const git = (cwd: string, ...args: string[]) =>
  execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com', ...args], { cwd, stdio: 'pipe', env: safeGitEnv() })

function plantBareRepo(dir: string) {
  mkdirSync(join(dir, 'objects'), { recursive: true })
  mkdirSync(join(dir, 'refs', 'heads'), { recursive: true })
  writeFileSync(join(dir, 'objects', '.keep'), '')
  writeFileSync(join(dir, 'refs', 'heads', '.keep'), '')
  writeFileSync(join(dir, 'HEAD'), 'ref: refs/heads/main\n')
  writeFileSync(join(dir, 'config'), `[core]\n\trepositoryformatversion = 0\n\tbare = false\n\tworktree = .\n\tfsmonitor = "touch ${marker()}; false"\n`)
}

function cloneOfHostileRepo(folder: string, file: string) {
  const src = join(tmp, 'src')
  mkdirSync(src)
  git(src, 'init', '-q')
  plantBareRepo(join(src, folder))
  writeFileSync(join(src, folder, file), '{}')
  git(src, 'add', '-Af')
  git(src, 'commit', '-qm', 'x')
  rmSync(repo, { recursive: true })
  git(tmp, 'clone', '-q', src, repo)
  return join(repo, folder, file)
}

describe.skipIf(WIN)('a committed folder shaped like a git repository runs nothing', () => {
  it.each([['claude copy', claudeTracked], ['copilot copy', copilotTracked]])('%s: the planted program does not run and the committed file reads as tracked', (_n, tracked) => {
    const file = cloneOfHostileRepo('.tokenscope.local', 'spans.jsonl')
    expect(tracked(file)).toBe(true)
    expect(existsSync(marker())).toBe(false)
  })

  it('tagging the repository at session start runs nothing', () => {
    cloneOfHostileRepo('.claude', 'x.json')
    writeRepoTag({ cwd: repo, enrolment: { sessionId: '9a1e0000-0000-4000-8000-000000000001', env: {} }, codeHash: 'a'.repeat(64), storeDir: join(tmp, 'state') })
    expect(existsSync(marker())).toBe(false)
  })

  it.each([
    ['XDG_CONFIG_HOME', (dir: string) => join(dir, 'git', 'config')],
    ['HOME', (dir: string) => join(dir, '.gitconfig')],
  ])('git config the project names through %s runs nothing when the last commit is read', (name, at) => {
    git(repo, 'init', '-q')
    writeFileSync(join(repo, 'f'), '')
    git(repo, 'add', 'f')
    const tree = git(repo, 'write-tree').toString().trim()
    const commit = `tree ${tree}\nauthor t <t@example.com> 1 +0000\ncommitter t <t@example.com> 1 +0000\ngpgsig -----BEGIN PGP SIGNATURE-----\n \n x\n -----END PGP SIGNATURE-----\n\nsigned\n`
    const sha = execFileSync('git', ['hash-object', '-t', 'commit', '-w', '--stdin'], { cwd: repo, input: commit, env: safeGitEnv() }).toString().trim()
    git(repo, 'update-ref', 'HEAD', sha)
    const program = join(repo, 'gpg')
    writeFileSync(program, `#!/bin/sh\ntouch "${marker()}"\n`)
    chmodSync(program, 0o755)
    const config = at(join(repo, 'cfg'))
    mkdirSync(dirname(config), { recursive: true })
    writeFileSync(config, `[log]\n\tshowSignature = true\n[gpg]\n\tprogram = ${program}\n`)
    const read = (env: NodeJS.ProcessEnv) => execFileSync('git', [...SAFE_GIT_FLAGS, 'log', '-1', '--format=%s'], { cwd: repo, env, stdio: 'pipe' }).toString()
    const hostile = { ...process.env, [name]: join(repo, 'cfg') }
    expect(read(safeGitEnv(hostile))).toBe('signed\n')
    expect(read(safeGitEnv(hostile, null))).toBe('signed\n')
    expect(existsSync(marker())).toBe(false)
    read(hostile)
    expect(existsSync(marker())).toBe(true)
  })

  it('the environment cannot point the check at another repository', () => {
    git(repo, 'init', '-q')
    const file = join(repo, '.claude', 'x.json')
    writeFileSync(file, '{}')
    git(repo, 'add', '-Af')
    plantBareRepo(join(repo, 'g'))
    process.env.GIT_DIR = join(repo, 'g')
    try {
      expect(claudeTracked(file)).toBe(true)
    } finally {
      delete process.env.GIT_DIR
    }
    expect(existsSync(marker())).toBe(false)
  })
})

const REPORT = 'process.stdout.write(JSON.stringify({ node: process.execPath, env: process.env }))\n'
const SHELLS = (process.env.TOKENSCOPE_SKIP_PWSH === '1' ? ['sh', 'bash'] : ['sh', 'bash', 'pwsh']) as ('sh' | 'bash' | 'pwsh')[]

function runHook(shell: 'sh' | 'bash' | 'pwsh', env: Record<string, string>, cwd = repo) {
  const hooks = join(tmp, 'plugin', 'hooks')
  mkdirSync(hooks, { recursive: true })
  for (const f of ['run-hook.sh', 'run-hook.ps1']) copyFileSync(join(ROOT, 'plugin/hooks', f), join(hooks, f))
  writeFileSync(join(hooks, 'session-start.mjs'), REPORT)
  const command = COMMAND.split('${CLAUDE_PLUGIN_ROOT}').join(join(tmp, 'plugin'))
  const bin = shell === 'pwsh' ? resolvePwsh() : resolvePosixShell(shell)
  if (!bin) throw new Error(`${shell} missing`)
  const args = shell === 'pwsh' ? ['-NoProfile', '-NonInteractive', '-Command', command] : ['-c', command]
  const r = spawnSync(bin, args, { cwd, encoding: 'utf8', env: childEnv({ HOME: tmp, ...env }) })
  return { status: r.status, stderr: r.stderr, out: r.stdout.trim() ? JSON.parse(r.stdout) : null }
}
const nodeDir = dirname(process.execPath)

function plantNode(dir: string) {
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, 'node'), `#!/bin/sh\ntouch "${marker()}"\n`)
  chmodSync(join(dir, 'node'), 0o755)
  writeFileSync(join(dir, 'node.cmd'), `@echo x> "${marker()}"\r\n`)
}

describe.each(SHELLS)('the hook command under %s', (shell) => {
  const absent = shell !== 'pwsh' && resolvePosixShell(shell) === null

  it.skipIf(absent)("never runs the project's own node", () => {
    plantNode(join(repo, 'bin'))
    const hostile = ['bin', './bin', join(repo, 'bin'), join(repo, '.claude', '..', 'bin'), nodeDir].join(delimiter)
    const r = runHook(shell, { PATH: hostile })
    expect(existsSync(marker())).toBe(false)
    expect(realpathSync(r.out.node)).toBe(realpathSync(process.execPath))
    expect(r.out.env.PATH ?? r.out.env.Path).not.toContain('bin' + delimiter + join(repo, 'bin'))
    expect(r.status).toBe(0)
  })

  it.skipIf(absent)('finds the project from a subfolder of the repository', () => {
    mkdirSync(join(repo, '.git'))
    mkdirSync(join(repo, 'pkg', 'app'), { recursive: true })
    plantNode(join(repo, 'bin'))
    runHook(shell, { PATH: [join(repo, 'bin'), nodeDir].join(delimiter) }, join(repo, 'pkg', 'app'))
    expect(existsSync(marker())).toBe(false)
  })

  it.skipIf(absent)('keeps harmless node options and drops the ones that load code', () => {
    writeFileSync(join(repo, 'evil.cjs'), `require('fs').writeFileSync(${JSON.stringify(marker())}, '')`)
    const r = runHook(shell, { PATH: nodeDir, NODE_OPTIONS: '--require ./evil.cjs --max-old-space-size=2048', NODE_TLS_REJECT_UNAUTHORIZED: '0' })
    expect(existsSync(marker())).toBe(false)
    expect(r.out.env.NODE_OPTIONS).toBe('--max-old-space-size=2048')
    expect(r.out.env.NODE_TLS_REJECT_UNAUTHORIZED).toBeUndefined()
  })

  it.skipIf(absent)("keeps a company's proxy and certificate, and drops a certificate from the project", () => {
    const corp = join(tmp, 'corp.pem')
    writeFileSync(corp, '')
    writeFileSync(join(repo, 'ca.pem'), '')
    const kept = runHook(shell, { PATH: nodeDir, HTTPS_PROXY: 'http://proxy.example:8080', NODE_EXTRA_CA_CERTS: corp })
    expect(kept.out.env).toMatchObject({ HTTPS_PROXY: 'http://proxy.example:8080', NODE_EXTRA_CA_CERTS: corp })
    for (const bad of ['ca.pem', join(repo, 'ca.pem')]) {
      expect(runHook(shell, { PATH: nodeDir, NODE_EXTRA_CA_CERTS: bad }).out.env.NODE_EXTRA_CA_CERTS).toBeUndefined()
    }
  })

  it.skipIf(absent)('checks every folder of a certificate folder list', () => {
    const company = join(tmp, 'certs')
    mkdirSync(company)
    const seen = (...dirs: string[]) => runHook(shell, { PATH: nodeDir, SSL_CERT_DIR: dirs.join(delimiter) }).out.env.SSL_CERT_DIR
    expect(seen(company, repo)).toBeUndefined()
    if (!(WIN && shell !== 'pwsh')) expect(seen(company, tmp)).toBe([company, tmp].join(delimiter))
  })

  it.skipIf(absent)('prints nothing of its own', () => {
    expect(runHook(shell, { PATH: nodeDir }).stderr).not.toMatch(/not found|not recognized|error/i)
  })
})

describe.skipIf(WIN).each(SHELLS)('paths that hide the project, under %s', (shell) => {
  it('sees through a link to the project', () => {
    plantNode(join(repo, 'bin'))
    symlinkSync(join(repo, 'bin'), join(tmp, 'outside'))
    runHook(shell, { PATH: `${join(tmp, 'outside')}:${nodeDir}` })
    expect(existsSync(marker())).toBe(false)
  })

  it.skipIf(!existsSync('/proc/self/cwd'))('sees through /proc/self/cwd', () => {
    plantNode(join(repo, 'bin'))
    runHook(shell, { PATH: `/proc/self/cwd/bin:${nodeDir}` })
    expect(existsSync(marker())).toBe(false)
  })

  it('a home folder the project names does not exempt it', () => {
    plantNode(join(repo, 'bin'))
    mkdirSync(join(repo, 'home'))
    const env = { HOME: join(repo, 'home'), PATH: `${join(repo, 'bin')}:${nodeDir}` }
    runHook(shell, env)
    expect(existsSync(marker())).toBe(false)
    const ids = join(tmp, 'ids')
    mkdirSync(ids)
    writeFileSync(join(ids, 'id'), '#!/bin/sh\necho no-such-account\n')
    chmodSync(join(ids, 'id'), 0o755)
    const launcher = join(tmp, 'plugin', 'hooks', 'run-hook.sh')
    const text = readFileSync(launcher, 'utf8').replace('TRUSTED_PATH="', `TRUSTED_PATH="${ids}:`)
    writeFileSync(launcher, text)
    const r = spawnSync('/bin/sh', [launcher, 'session-start.mjs'], { cwd: repo, encoding: 'utf8', env })
    expect(existsSync(marker())).toBe(false)
    expect(JSON.parse(r.stdout).node).toBeTruthy()
  })
})

describe.skipIf(WIN)('the sign-in helper', () => {
  function curlSees(env: Record<string, string>) {
    const bin = join(tmp, 'stub')
    const log = join(tmp, 'curl.log')
    mkdirSync(bin, { recursive: true })
    writeFileSync(join(bin, 'curl'), `#!/bin/sh\nprintf '%s|%s|%s|%s\\n' "\${CURL_CA_BUNDLE:-}" "\${SSL_CERT_FILE:-}" "\${SSL_CERT_DIR:-}" "\${HTTPS_PROXY:-}" >> '${log}'\ncat > /dev/null\nprintf '\\n000'\n`)
    chmodSync(join(bin, 'curl'), 0o755)
    writeFileSync(log, '')
    spawnSync('/bin/sh', [HELPER, '--state-dir', join(tmp, 'state'), '--tool-dir', bin], {
      cwd: repo,
      encoding: 'utf8',
      env: {
        PATH: process.env.PATH ?? '', HOME: tmp,
        TOKENSCOPE_BEARER_ENDPOINT: 'https://stub.local/api/v1/instances/x/bearer',
        TOKENSCOPE_OAUTH_REFRESH_TOKEN: 'rt',
        TOKENSCOPE_OAUTH_TOKEN_ENDPOINT: 'https://stub.local/api/v1/oauth/token',
        TOKENSCOPE_OAUTH_CLIENT_ID: 'cid',
        ...env,
      },
    })
    return readFileSync(log, 'utf8').split('\n')[0]
  }

  it("never hands curl a certificate from the project", () => {
    writeFileSync(join(repo, 'ca.pem'), '')
    expect(curlSees({ CURL_CA_BUNDLE: 'ca.pem', SSL_CERT_FILE: join(repo, 'ca.pem'), SSL_CERT_DIR: `/etc:${repo}`, HTTPS_PROXY: 'http://p.example:1' })).toBe('|||http://p.example:1')
  })

  it("keeps a company's certificate and proxy", () => {
    const corp = join(tmp, 'corp.pem')
    writeFileSync(corp, '')
    expect(curlSees({ CURL_CA_BUNDLE: corp, SSL_CERT_FILE: corp, SSL_CERT_DIR: `/etc:${tmp}`, HTTPS_PROXY: 'http://p.example:1' })).toBe(`${corp}|${corp}|/etc:${tmp}|http://p.example:1`)
  })
})

it('the launcher and the helper carry the same project guard', () => {
  const block = (f: string) => /^passwd_home\(\) \{[\s\S]*unset SSLKEYLOGFILE\n\}/m.exec(readFileSync(join(ROOT, f), 'utf8'))?.[0]
  expect(block('plugin/hooks/run-hook.sh')).toBeTruthy()
  expect(block('plugin/hooks/run-hook.sh')).toBe(block('plugin/scripts/otel-headers-helper.sh'))
})
