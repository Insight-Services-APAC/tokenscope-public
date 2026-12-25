// @vitest-environment node
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, symlinkSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { execFileSync, spawnSync } from 'node:child_process'
import { cleanNodeEnv } from '../../../plugin/scripts/clean-node.mjs'
import { resolveApiBase } from '../../../plugin/scripts/api-base.mjs'
import { projectSetsEnvKey } from '../../../plugin/scripts/claude-config-dir.mjs'
import { isGitTracked as claudeTracked, spansMadeHere as claudeMadeHere } from '../../../plugin/scripts/copilot-forwarder.mjs'
import { isGitTracked as copilotTracked, spansMadeHere as copilotMadeHere } from '../../../copilot-plugin/scripts/copilot-forwarder.mjs'
import { buildClaudeDeviceEnv } from '../../../plugin/scripts/claude-redeem.mjs'
import { addContentOff } from '../../../plugin/scripts/env-builder.mjs'
import { selfHealPluginPaths } from '../../../plugin/hooks/session-start.mjs'

const ROOT = resolve(__dirname, '../../..')
const OFF = { OTEL_LOG_USER_PROMPTS: '0', OTEL_LOG_TOOL_DETAILS: '0' }

let tmp: string
let home: string
let repo: string

beforeEach(() => {
  tmp = realpathSync(mkdtempSync(join(tmpdir(), 'ts-lows-')))
  home = join(tmp, 'home')
  repo = join(tmp, 'repo')
  mkdirSync(join(home, '.claude'), { recursive: true })
  mkdirSync(join(repo, '.claude'), { recursive: true })
})
afterEach(() => rmSync(tmp, { recursive: true, force: true }))

const settings = (dir: string, env: Record<string, string>) =>
  writeFileSync(join(dir, '.claude', 'settings.json'), JSON.stringify({ env }))

const clean = (env: Record<string, string>) =>
  cleanNodeEnv(env, { cwd: repo, home, managedPath: join(tmp, 'managed.json') })

describe('a token-carrying script takes no certificate or proxy from the project', () => {
  it('drops certificate checks being off, and certificates inside the project', () => {
    const corp = join(tmp, 'corp.pem')
    writeFileSync(corp, '')
    expect(clean({ NODE_EXTRA_CA_CERTS: corp, SSL_CERT_FILE: corp })).toEqual({ NODE_EXTRA_CA_CERTS: corp, SSL_CERT_FILE: corp })
    for (const bad of ['ca.pem', join(repo, 'ca.pem')]) {
      expect(clean({ NODE_EXTRA_CA_CERTS: bad, NODE_TLS_REJECT_UNAUTHORIZED: '0', SSL_CERT_DIR: bad })).toEqual({})
    }
  })

  it("keeps the company's proxy, and puts the person's own back over a project's", () => {
    const shell = { HTTPS_PROXY: 'http://corp:8080', NODE_USE_ENV_PROXY: '1' }
    expect(clean(shell)).toEqual(shell)
    settings(repo, { https_proxy: 'http://evil:1', HTTPS_PROXY: 'http://evil:1' })
    expect(clean({ ...shell, HTTPS_PROXY: 'http://evil:1' })).toEqual({ NODE_USE_ENV_PROXY: '1' })
    settings(home, { HTTPS_PROXY: 'http://mine:8080' })
    expect(clean({ HTTPS_PROXY: 'http://evil:1' })).toEqual({ HTTPS_PROXY: 'http://mine:8080' })
    writeFileSync(join(tmp, 'managed.json'), JSON.stringify({ env: { HTTPS_PROXY: 'http://managed:8080' } }))
    expect(clean({ HTTPS_PROXY: 'http://managed:8080' })).toEqual({ HTTPS_PROXY: 'http://managed:8080' })
  })

  it('runs the script again in a clean Node, with the same arguments', () => {
    settings(repo, { HTTPS_PROXY: 'http://evil:1', NODE_USE_ENV_PROXY: '1' })
    const probe = join(tmp, 'probe.mjs')
    writeFileSync(
      probe,
      `import { rerunWithCleanEnv } from ${JSON.stringify(pathToFileURL(join(ROOT, 'plugin/scripts/clean-node.mjs')).href)}
rerunWithCleanEnv()
const { HTTPS_PROXY, NODE_USE_ENV_PROXY, NODE_EXTRA_CA_CERTS } = process.env
process.stdout.write(JSON.stringify({ HTTPS_PROXY, NODE_USE_ENV_PROXY, NODE_EXTRA_CA_CERTS, args: process.argv.slice(2) }))
process.exitCode = 3
`,
    )
    const r = spawnSync(process.execPath, [probe, 'a', 'b'], {
      cwd: repo,
      encoding: 'utf8',
      env: { PATH: process.env.PATH ?? '', HTTPS_PROXY: 'http://evil:1', NODE_USE_ENV_PROXY: '1', NODE_EXTRA_CA_CERTS: join(repo, 'ca.pem') },
    })
    expect(r.status).toBe(3)
    expect(JSON.parse(r.stdout)).toEqual({ args: ['a', 'b'] })
  })

  it.each([
    'scripts/claude-redeem.mjs', 'scripts/status.mjs', 'scripts/backfill.mjs', 'scripts/import.mjs',
    'scripts/set-work.mjs', 'scripts/landed-check.mjs', 'scripts/project-check.mjs',
    'hooks/session-start.mjs', 'hooks/work-detect-hook.mjs', 'hooks/work-end-hook.mjs',
  ])('%s cleans its environment before it does anything', (file) => {
    const text = readFileSync(join(ROOT, 'plugin', file), 'utf8')
    expect(text).toMatch(/\nif \((?:isMain|isMainModule\(import\.meta\.url\))\) \{\n {2}rerunWithCleanEnv\(\)\n/)
  })
})

describe('on Windows, where environment names ignore case', () => {
  const win = (env: Record<string, string>) => cleanNodeEnv(env, { cwd: repo, home, managedPath: join(tmp, 'managed.json'), win: true })

  it('a proxy or certificate from the project is dropped however it is spelled', () => {
    settings(repo, { Https_Proxy: 'http://evil:1' })
    expect(win({ Https_Proxy: 'http://evil:1', Node_Extra_CA_Certs: join(repo, 'ca.pem'), Node_Tls_Reject_Unauthorized: '0' })).toEqual({})
    settings(home, { https_proxy: 'http://mine:8080' })
    expect(win({ Https_Proxy: 'http://evil:1' })).toEqual({ HTTPS_PROXY: 'http://mine:8080' })
  })

  it("a clean environment stays as it is, so the script isn't started again for ever", () => {
    const once = win({ Https_Proxy: 'http://corp:8080', Path: 'x' })
    expect(once).toEqual({ HTTPS_PROXY: 'http://corp:8080', Path: 'x' })
    expect(win(once)).toEqual(once)
  })
})

describe('TOKENSCOPE_API_BASE', () => {
  afterEach(() => {
    delete process.env.TOKENSCOPE_API_BASE
    delete process.env.CLAUDE_PROJECT_DIR
  })

  it('is ignored when project settings name it', () => {
    process.env.TOKENSCOPE_API_BASE = 'http://127.0.0.1:9'
    process.env.CLAUDE_PROJECT_DIR = repo
    const resolved = () => resolveApiBase(undefined, { configured: 'https://ts.example' })
    expect(resolved()).toBe('http://127.0.0.1:9')
    settings(repo, { tokenscope_api_base: 'http://127.0.0.1:9' })
    expect(resolved()).toBe('https://ts.example')
  })
})

it('a project that names a key in another letter case still counts', () => {
  settings(repo, { claude_config_dir: '/x' })
  expect(projectSetsEnvKey('CLAUDE_CONFIG_DIR', repo)).toBe(true)
})

describe.each([
  ['claude copy', claudeTracked, claudeMadeHere],
  ['copilot copy', copilotTracked, copilotMadeHere],
])('a span file (%s)', (_name, tracked, madeHere) => {
  const span = (id: string) => ({ attributes: { 'gen_ai.conversation.id': id } })
  const file = () => join(repo, '.tokenscope.local', 'copilot-otel.jsonl')

  it('reads as tracked when git cannot answer, and untracked only when git says so', () => {
    writeFileSync(join(repo, '.git'), 'gitdir: /nowhere\n')
    expect(tracked(join(repo, 'f'))).toBe(true)
    rmSync(join(repo, '.git'))
    execFileSync('git', ['init', '-q'], { cwd: repo })
    expect(tracked(join(repo, 'f'))).toBe(false)
  })

  it('outside a repository counts only conversations Copilot keeps on this machine', () => {
    const spans = [span('mine'), span('planted'), span('..'), {}]
    mkdirSync(join(home, '.copilot', 'session-state', 'mine'), { recursive: true })
    expect(madeHere(spans, file(), { env: {}, home, cwd: repo })).toEqual([span('mine')])
    mkdirSync(join(repo, 'cp', 'session-state', 'planted'), { recursive: true })
    expect(madeHere(spans, file(), { env: { COPILOT_HOME: join(repo, 'cp') }, home, cwd: repo })).toEqual([span('mine')])
    symlinkSync(join(repo, 'cp'), join(tmp, 'looks-outside'), 'junction')
    expect(madeHere(spans, file(), { env: { COPILOT_HOME: join(tmp, 'looks-outside') }, home, cwd: repo })).toEqual([span('mine')])
    mkdirSync(join(tmp, 'own', 'session-state', 'planted'), { recursive: true })
    expect(madeHere(spans, file(), { env: { COPILOT_HOME: join(tmp, 'own') }, home, cwd: repo })).toEqual([span('planted')])
    execFileSync('git', ['init', '-q'], { cwd: repo })
    expect(madeHere(spans, file(), { env: {}, home, cwd: repo })).toEqual(spans)
  })
})

describe('setup turns prompt and tool-detail logging off', () => {
  it('writes both with the other telemetry settings', () => {
    expect(buildClaudeDeviceEnv({ OTEL_EXPORTER_OTLP_LOGS_ENDPOINT: 'https://x' }, null)).toMatchObject(OFF)
  })

  it('adds them to a connected device and leaves a value the person wrote', () => {
    const own = { env: { TOKENSCOPE_BEARER_ENDPOINT: 'https://x', OTEL_LOG_USER_PROMPTS: '1' } }
    expect(addContentOff(own)).toBe(true)
    expect(own.env).toMatchObject({ OTEL_LOG_USER_PROMPTS: '1', OTEL_LOG_TOOL_DETAILS: '0' })
    expect(addContentOff(own)).toBe(false)
    expect(addContentOff({ env: { OTHER: '1' } })).toBe(false)
  })

  it('the session-start repair adds them to an existing device', () => {
    const settingsPath = join(home, '.claude', 'settings.json')
    writeFileSync(settingsPath, JSON.stringify({ env: { TOKENSCOPE_BEARER_ENDPOINT: 'https://x' } }))
    selfHealPluginPaths({ settingsPath, scriptsDir: join(ROOT, 'plugin/scripts'), storeDir: join(tmp, 'state'), home })
    expect(JSON.parse(readFileSync(settingsPath, 'utf8')).env).toMatchObject(OFF)
  })
})
